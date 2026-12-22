#![cfg(target_os = "android")]

mod client;
mod response;

use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use client::{Client, Model};
use serde_json::{json, Value};
use std::io::Cursor;
use tauri::{plugin::PluginHandle, Manager, State, Wry};
use tokio::sync::Mutex;

#[derive(Default)]
struct Connection {
    api: Option<Client>,
    server: String,
    models: Vec<Model>,
    session: Option<String>,
    after: String,
    messages: Vec<String>,
}

fn wav(pcm: &str) -> Result<Vec<u8>> {
    let data = STANDARD.decode(pcm)?;
    ensure!(
        (6400..=3840000).contains(&data.len()) && data.len() % 2 == 0,
        "Invalid recording"
    );
    let mut buffer = Cursor::new(Vec::new());
    let mut writer = hound::WavWriter::new(
        &mut buffer,
        hound::WavSpec {
            channels: 1,
            sample_rate: 16000,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        },
    )?;
    for pair in data.chunks_exact(2) {
        writer.write_sample(i16::from_le_bytes([pair[0], pair[1]]))?;
    }
    writer.finalize()?;
    Ok(buffer.into_inner())
}

impl Connection {
    async fn execute(
        &mut self,
        app: &tauri::AppHandle,
        native: &PluginHandle<Wry>,
        op: &str,
        input: Value,
    ) -> Result<Value> {
        match op {
            "permission" | "warmup" | "forget" => {
                native
                    .run_mobile_plugin_async::<Value>(op, json!({}))
                    .await?;
                if op == "forget" {
                    *self = Self::default();
                }
                return Ok(Value::Null);
            }
            "pair" => {
                let (server, token) =
                    client::redeem(input["link"].as_str().unwrap_or_default()).await?;
                let api = Client::authenticated(server.clone(), &token, false)?;
                native
                    .run_mobile_plugin_async::<Value>("forget", json!({}))
                    .await?;
                *self = Self {
                    api: Some(api),
                    server,
                    ..Self::default()
                };
                if input["remember"] == true {
                    native
                        .run_mobile_plugin_async::<Value>(
                            "store",
                            json!({"server":self.server,"token":token.as_str()}),
                        )
                        .await?;
                }
            }
            "connect" if self.api.is_none() => {
                let saved: Value = native
                    .run_mobile_plugin_async("loadConnection", json!({}))
                    .await?;
                let Some(server) = saved["server"].as_str() else {
                    return Ok(Value::Null);
                };
                self.api = Some(Client::authenticated(
                    server.into(),
                    saved["token"].as_str().context("Pair again")?,
                    false,
                )?);
                self.server = server.into();
            }
            _ => {}
        }
        let api = self.api.as_ref().context("Connect first")?;
        match op {
            "pair" | "connect" => {
                self.models = api
                    .models()
                    .await?
                    .into_iter()
                    .filter(|m| m.audio)
                    .collect();
                Ok(json!({"server":self.server,"models":self.models}))
            }
            "new" => {
                self.session = None;
                self.after.clear();
                self.messages.clear();
                Ok(Value::Null)
            }
            "link" => {
                let url = tauri::Url::parse(input["url"].as_str().context("Missing URL")?)?;
                ensure!(
                    matches!(url.scheme(), "http" | "https")
                        && url.has_host()
                        && url.username().is_empty()
                        && url.password().is_none(),
                    "Unsupported link"
                );
                Ok(native
                    .run_mobile_plugin_async("browser", json!({"url":url.as_str()}))
                    .await?)
            }
            "download" => {
                let session = self.session.as_deref().context("No conversation")?;
                let index = input["index"].as_u64().context("Missing page")? as usize;
                let message = self.messages.get(index).context("Unknown page")?;
                let path = input["path"].as_str().context("Missing file")?;
                let encoded = api
                    .file(session, message, path)
                    .await
                    .context("Download failed. File missing or over the 16 MiB limit.")?;
                let bytes = STANDARD.decode(encoded)?;
                // The connection mutex serializes downloads through the Android picker.
                let file = app.path().app_cache_dir()?.join("voxpane-download.tmp");
                std::fs::write(&file, bytes)?;
                let result = native
                    .run_mobile_plugin_async::<Value>(
                        "saveFile",
                        json!({"name":path.rsplit('/').next()}),
                    )
                    .await;
                let _ = std::fs::remove_file(file);
                Ok(result?)
            }
            "resume" => {
                let id = input["id"].as_str().context("Missing session ID")?;
                let (title, model, pages, update) = api
                    .history(id)
                    .await?
                    .context("This is not a Voxpane voice conversation")?;
                self.session = Some(id.to_owned());
                self.after = update.after;
                self.messages = pages.iter().map(|p| p.message.clone()).collect();
                Ok(json!({
                    "title":title, "model":model,
                    "pages":pages,
                    "busy":update.busy || !update.owners.is_empty()
                }))
            }
            "send" => {
                let capture: Value = native.run_mobile_plugin_async("finish", json!({})).await?;
                let audio = wav(capture["pcm"].as_str().context("Missing recording")?)?;
                let model = input["model"].as_str().context("Select a model")?;
                ensure!(
                    self.models.iter().any(|m| m.supports(model)),
                    "Invalid voice model"
                );
                if let Some(session) = &self.session {
                    api.set_model(session, model).await?;
                } else {
                    self.session = Some(api.create(model).await?);
                }
                api.send(self.session.as_deref().unwrap(), audio, None)
                    .await?;
                Ok(Value::Null)
            }
            "updates" => {
                let session = self.session.as_deref().context("No conversation")?;
                let update = api.voice_update(session, &self.after).await?;
                let mut pages = Vec::new();
                let mut resume = Vec::new();
                let mut title = None;
                for item in update.answers {
                    let mut answer = response::parse(&item.text)?;
                    resume.append(&mut answer.resume);
                    if let Some(name) = answer.rename.take() {
                        let _ = api.rename(session, &name).await;
                        title = Some(name);
                    }
                    if let Some(page) = api.page(session, &item.id, answer).await? {
                        pages.push(page);
                    }
                }
                self.after = update.after;
                self.messages
                    .extend(pages.iter().map(|p| p.message.clone()));
                Ok(
                    json!({"session":session,"resume":resume,"pages":pages,"title":title,"busy":update.busy || !update.owners.is_empty()}),
                )
            }
            _ => anyhow::bail!("Unknown action"),
        }
    }
}

#[tauri::command]
async fn voice(
    app: tauri::AppHandle,
    native: State<'_, PluginHandle<Wry>>,
    connection: State<'_, Mutex<Connection>>,
    op: String,
    input: Value,
) -> Result<Value, String> {
    // A cancelled gesture must be able to interrupt a pending first audio read.
    if matches!(op.as_str(), "start" | "cancel") {
        return native
            .run_mobile_plugin_async::<Value>(op, json!({}))
            .await
            .map_err(|e| e.to_string());
    }
    connection
        .lock()
        .await
        .execute(&app, &native, &op, input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::mobile_entry_point]
pub fn run() {
    tauri::Builder::default()
        .manage(Mutex::new(Connection::default()))
        .plugin(
            tauri::plugin::Builder::<Wry>::new("voice")
                .setup(|app, api| {
                    app.manage(
                        api.register_android_plugin("de.farsightcda.voxpane", "VoicePlugin")?,
                    );
                    Ok(())
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![voice])
        .run(tauri::generate_context!())
        .unwrap();
}
