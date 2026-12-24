#![cfg(target_os = "android")]

mod cache;
mod client;
mod conversation;
mod recording;
mod resources;
mod response;
mod sessions;

use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use client::{Client, Model};
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::time::Duration;
use tauri::{plugin::PluginHandle, Manager, State, Wry};
use tokio::sync::Mutex;

#[derive(Default)]
struct Connection {
    sessions: sessions::Sessions,
    api: Option<Client>,
    profile: String,
    server: String,
    models: Vec<Model>,
    listening_model: String,
    session: Option<String>,
    voice: client::VoiceUpdate,
    takes: client::Takes,
    feed: Option<Feed>,
    failures: u32,
    selected: String,
    messages: Vec<String>,
    document: Option<(uuid::Uuid, usize)>,
}

async fn resource(
    app: tauri::AppHandle,
    label: String,
    path: String,
) -> Result<tauri::http::Response<Vec<u8>>> {
    ensure!(label == "main", "Unknown view");
    let (api, session, message, id) = {
        let state = app.state::<Mutex<Connection>>();
        let c = state.lock().await;
        let (id, index) = c.document.context("No document")?;
        (
            c.api.clone().context("Disconnected")?,
            c.session.clone().context("No session")?,
            c.messages.get(index).context("Unknown page")?.clone(),
            id,
        )
    };
    resources::serve(&api, &session, &message, id, &path).await
}

struct Feed(tauri::async_runtime::JoinHandle<()>);
impl Drop for Feed {
    fn drop(&mut self) {
        self.0.abort();
    }
}

fn wake(app: &tauri::AppHandle, id: Option<&str>) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.eval(format!(
            "window.dispatchEvent(new CustomEvent('voice-refresh',{{detail:{}}}))",
            json!(id)
        ));
    }
}

// Mobile observes sessions without claiming the desktop's show_card registration.
async fn observe(app: tauri::AppHandle, api: Client) {
    let mut attempt = 0;
    loop {
        match api.subscribe().await {
            Ok(mut stream) => {
                wake(&app, None);
                while let Ok(Some(Ok(event))) =
                    tokio::time::timeout(Duration::from_secs(60), stream.next()).await
                {
                    attempt = 0;
                    let changed = match event["type"].as_str() {
                        Some("session.renamed" | "session.model.selected") => {
                            event["data"]["sessionID"].as_str()
                        }
                        _ => conversation::changed_session(&event),
                    };
                    if let Some(id) = changed.filter(|id| response::id(id, "ses_")) {
                        wake(&app, Some(id));
                    }
                }
            }
            Err(e) if conversation::permanent(&e) => {
                wake(&app, None);
                return;
            }
            Err(_) => {}
        }
        tokio::time::sleep(conversation::reconnect_delay(attempt)).await;
        attempt = attempt.saturating_add(1);
    }
}

fn wav(pcm: &str) -> Result<Option<Vec<u8>>> {
    let data = STANDARD.decode(pcm)?;
    ensure!(
        (6400..=3840000).contains(&data.len()) && data.len() % 2 == 0,
        "Invalid recording"
    );
    let samples: Vec<_> = data
        .chunks_exact(2)
        .map(|p| i16::from_le_bytes([p[0], p[1]]))
        .collect();
    recording::encode(&samples)
}

impl Connection {
    async fn execute(
        &mut self,
        app: &tauri::AppHandle,
        native: &PluginHandle<Wry>,
        op: &str,
        mut input: Value,
    ) -> Result<Value> {
        match op {
            "permission" | "warmup" => {
                native
                    .run_mobile_plugin_async::<Value>(op, json!({}))
                    .await?;
                return Ok(Value::Null);
            }
            "profiles" | "protect" | "forget" => {
                let action = match op {
                    "protect" => "change",
                    "forget" => "remove",
                    _ => "list",
                };
                let id = input["id"].as_str().unwrap_or_default();
                if op != "profiles" {
                    ensure!(!id.is_empty(), "Missing profile");
                }
                let result = native
                    .run_mobile_plugin_async(
                        "profile",
                        json!({
                            "action":action,"id":id,"name":input["name"],"mode":input["mode"],
                            "active":id == self.profile
                        }),
                    )
                    .await?;
                if op == "forget" || (op == "protect" && input["mode"] == "session") {
                    if id == self.profile {
                        self.sessions.disable();
                    }
                    sessions::forget(app, id)?;
                } else if op == "protect" && id == self.profile {
                    self.sessions.enable(app, id)?;
                }
                if op == "forget" {
                    cache::forget(app, id);
                    if id == self.profile {
                        *self = Self::default();
                    }
                }
                return Ok(result);
            }
            "pair" | "connect" => {
                let (profile, server, mut api, catalog, token) = if op == "pair" {
                    let (server, token) =
                        client::redeem(input["link"].as_str().unwrap_or_default()).await?;
                    let api = Client::authenticated(server.clone(), &token, false)?;
                    let id = uuid::Uuid::new_v4().to_string();
                    let catalog: Value = native
                        .run_mobile_plugin_async(
                            "profile",
                            json!({
                                "action":"pair","id":id,"server":server,"token":token.as_str(),
                                "mode":input["mode"].as_str().unwrap_or("session"),
                                "name":input["name"].as_str().unwrap_or_default()
                            }),
                        )
                        .await?;
                    (id, server, api, catalog, token)
                } else {
                    let mut catalog: Value = native
                        .run_mobile_plugin_async(
                            "profile",
                            json!({
                                "action":"open","id":input["id"].as_str().unwrap_or_default()
                            }),
                        )
                        .await?;
                    let saved = catalog["connection"].take();
                    let Some(server) = saved["server"].as_str() else {
                        return Ok(Value::Null);
                    };
                    let id = saved["id"].as_str().context("Missing connection")?;
                    let token = zeroize::Zeroizing::new(
                        saved["token"].as_str().context("Pair again")?.to_owned(),
                    );
                    let api = Client::authenticated(server.into(), &token, false)?;
                    (id.to_owned(), server.to_owned(), api, catalog, token)
                };
                // Keep the previous connection intact until the destination is usable.
                let models = api.models().await?;
                let mut settings: Value = native
                    .run_mobile_plugin_async(
                        "loadSettings",
                        json!({"server":profile,"legacyServer":server}),
                    )
                    .await?;
                let listening_model = client::listening_choice(
                    &models,
                    settings["listeningModel"].as_str().unwrap_or_default(),
                )
                .to_owned();
                settings["listeningModel"] = json!(listening_model);
                let saved = catalog["profiles"]
                    .as_array()
                    .context("Missing profiles")?
                    .iter()
                    .any(|p| {
                        p["id"] == profile
                            && matches!(p["mode"].as_str(), Some("device" | "passkey" | "yubikey"))
                    });
                let sessions = sessions::Sessions::load(app, &profile, Some(&token), saved)?;
                settings["open"] = json!(sessions.ids);
                api.cache = cache::connect(app, &profile);
                let feed = Feed(tauri::async_runtime::spawn(observe(
                    app.clone(),
                    api.clone(),
                )));
                *self = Self {
                    sessions,
                    api: Some(api),
                    server,
                    profile,
                    models,
                    listening_model,
                    feed: Some(feed),
                    ..Self::default()
                };
                return Ok(
                    json!({"server":self.server,"models":self.models,"settings":settings,
                    "id":self.profile,"profiles":catalog["profiles"],"warning":catalog["warning"]}),
                );
            }
            _ => {}
        }
        let api = self.api.as_ref().context("Connect first")?;
        match op {
            "saveSessions" => {
                ensure!(input["profile"] == self.profile, "Connection changed");
                let ids: Vec<String> = serde_json::from_value(input["ids"].take())?;
                ensure!(
                    ids.iter().all(|id| response::id(id, "ses_")),
                    "Invalid session ID"
                );
                self.sessions.ids = ids;
                self.sessions.save()?;
                Ok(Value::Null)
            }
            "saveModel" | "saveListener" => {
                let listener = op == "saveListener";
                let model = input["model"].as_str().context("Missing model")?;
                ensure!(
                    self.models
                        .iter()
                        .any(|m| (!listener || m.audio) && m.supports(model)),
                    "Invalid model"
                );
                let result = native
                    .run_mobile_plugin_async(
                        "saveModel",
                        json!({"server":self.profile,"model":model,"listener":listener}),
                    )
                    .await?;
                if listener {
                    self.listening_model = model.to_owned();
                }
                Ok(result)
            }
            "new" => {
                self.session = None;
                self.voice = Default::default();
                self.failures = 0;
                self.selected.clear();
                self.messages.clear();
                self.document = None;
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
            "document" => {
                let index = input["index"].as_u64().context("Missing page")? as usize;
                ensure!(index < self.messages.len(), "Unknown page");
                let file = input["source"].as_str().unwrap_or("inline.html");
                let id = uuid::Uuid::new_v4();
                let url = resources::document_url(id, file)?;
                self.document = Some((id, index));
                Ok(json!(url.as_str()))
            }
            "page" => {
                let session = self.session.as_deref().context("No conversation")?;
                let index = input["index"].as_u64().context("Missing page")? as usize;
                let message = self.messages.get(index).context("Unknown page")?;
                let path = input["path"].as_str().context("Missing file")?;
                ensure!(path.ends_with(".html"), "Expected an HTML page");
                let html = String::from_utf8(api.file(session, message, path).await?)?;
                Ok(Value::String(html))
            }
            "download" => {
                let session = self.session.as_deref().context("No conversation")?;
                let index = input["index"].as_u64().context("Missing page")? as usize;
                let message = self.messages.get(index).context("Unknown page")?;
                let path = input["path"].as_str().context("Missing file")?;
                use std::os::fd::FromRawFd;
                let download = api.download(session, message, path).await?;
                let picked: Value = native
                    .run_mobile_plugin_async("saveFile", json!({"name":path.rsplit('/').next()}))
                    .await?;
                if picked["saved"] == false {
                    return Ok(json!({"saved":false}));
                }
                let fd = picked["fd"]
                    .as_u64()
                    .and_then(|n| i32::try_from(n).ok())
                    .context("Missing destination descriptor")?;
                // SAFETY: the native picker transfers sole ownership with detachFd.
                let mut file = unsafe { std::fs::File::from_raw_fd(fd) };
                let result = download.save(&mut file).await;
                drop(file);
                let finished = native
                    .run_mobile_plugin_async::<Value>(
                        "finishSave",
                        json!({"success":result.is_ok()}),
                    )
                    .await;
                result?;
                Ok(finished?)
            }
            "sessionModel" => {
                let id = input["id"].as_str().context("Missing session ID")?;
                let model = input["model"].as_str().context("Missing model")?;
                ensure!(
                    self.models.iter().any(|m| m.supports(model)),
                    "Invalid voice model"
                );
                let active = self.session.as_deref() == Some(id);
                if active {
                    ensure!(!self.voice.busy, "Wait for the current response");
                } else {
                    api.session_info(id)
                        .await?
                        .context("Not a voice conversation")?;
                }
                tokio::time::timeout(Duration::from_secs(10), api.set_model(id, model)).await??;
                if active {
                    self.selected = model.to_owned();
                }
                Ok(Value::Null)
            }
            "resume" => {
                let id = input["id"].as_str().context("Missing session ID")?;
                ensure!(response::id(id, "ses_"), "Invalid session ID");
                let mut requests = vec![json!({"id":id,"after":""})];
                requests.extend(status_requests(&input)?);
                let mut summaries = api.voice_updates(&requests).await?;
                let item = summaries.remove(0);
                if let Some(error) = item["error"].as_str() {
                    if matches!(api.session_info(id).await, Ok(None)) {
                        return Ok(json!({"deleted":true}));
                    }
                    anyhow::bail!("{error}");
                }
                let mut update = serde_json::from_value(item)?;
                let pages = Client::history_pages(&mut update)?;
                self.session = Some(id.to_owned());
                self.voice = update;
                self.failures = 0;
                self.selected = self.voice.model.clone();
                self.document = None;
                self.messages = pages.iter().map(|p| p.message.clone()).collect();
                Ok(json!({
                    "title":self.voice.title, "model":self.voice.model,
                    "owners":self.voice.owners, "lastAnswerId":self.voice.last_answer_id,
                    "pages":pages, "summaries":summaries, "question":self.voice.question,
                    "busy":self.voice.busy
                }))
            }
            "send" => {
                let capture: Value = native.run_mobile_plugin_async("finish", json!({})).await?;
                let Some(audio) = wav(capture["pcm"].as_str().context("Missing recording")?)?
                else {
                    return Ok(Value::Null);
                };
                let question = self.voice.question.as_ref();
                if let Some((id, key)) =
                    question.and_then(|q| Some((&q.id, q.part(&input["draft"])?)))
                {
                    self.takes.hold(id, key, audio);
                    return Ok(input["draft"].take());
                }
                let model = input["model"].as_str().context("Select a model")?;
                let listener = client::listener_for(&self.models, model, &self.listening_model)?;
                if let Some(session) = &self.session {
                    if self.selected != model {
                        api.set_model(session, model).await?;
                    }
                } else {
                    self.session = Some(api.create(model).await?);
                }
                self.selected = model.to_owned();
                let files = std::sync::Arc::new(client::uploads(input["files"].take())?);
                api.send(
                    self.session.as_deref().unwrap(),
                    &audio,
                    listener.as_deref(),
                    &files,
                    None,
                )
                .await?;
                api.answer_by_voice(self.session.as_deref().unwrap())
                    .await?;
                Ok(json!(self.session))
            }
            "answer" => {
                let session = self.session.as_deref().context("No conversation")?;
                let question = self.voice.question.as_ref();
                let question = question
                    .filter(|q| input["id"] == q.id)
                    .context("This question is closed")?;
                let model = input["model"].as_str().context("Select a model")?;
                let listener = client::listener_for(&self.models, model, &self.listening_model)?;
                let files = std::sync::Arc::new(client::uploads(input["files"].take())?);
                api.submit(
                    session,
                    listener.as_deref(),
                    &files,
                    question,
                    &input,
                    &mut self.takes,
                )
                .await?;
                Ok(Value::Null)
            }
            "dismiss" => {
                let session = input["session"].as_str().context("No conversation")?;
                ensure!(response::id(session, "ses_"), "Invalid session ID");
                let id = input["id"].as_str().context("Missing question")?;
                api.dismiss(session, id, None).await?;
                Ok(Value::Null)
            }
            "stop" => {
                let session = self.session.as_deref().context("No conversation")?;
                tokio::time::timeout(Duration::from_secs(5), api.interrupt(session)).await??;
                Ok(Value::Null)
            }
            _ => anyhow::bail!("Unknown action"),
        }
    }
}

// Do network reads outside the command lock so they cannot delay microphone release or Stop.
async fn sync(connection: &Mutex<Connection>) -> Result<Value> {
    let (api, profile, session, after, failures) = {
        let c = connection.lock().await;
        (
            c.api.clone().context("Connect first")?,
            c.profile.clone(),
            c.session.clone().context("No conversation")?,
            c.voice.after.clone(),
            c.failures,
        )
    };
    let result = api.changes(&session, &after).await;
    let mut c = connection.lock().await;
    if c.profile != profile || c.session.as_ref() != Some(&session) || c.voice.after != after {
        return Ok(Value::Null);
    }
    let conversation::Changes {
        update,
        pages,
        resume,
        errors,
    } = match result {
        Ok(batch) => batch,
        Err(e) => {
            c.failures = failures.saturating_add(1);
            return Ok(
                json!({"error":e.to_string(), "retry":!conversation::permanent(&e),
                "delay":conversation::reconnect_delay(failures).as_millis()}),
            );
        }
    };
    c.failures = 0;
    let refresh = update.discovered_owner(&session, &c.voice);
    c.voice = update;
    c.messages.extend(pages.iter().map(|p| p.message.clone()));
    Ok(json!({"session":session,"resume":resume,"pages":pages,
        "title":c.voice.title,"busy":c.voice.busy,"question":c.voice.question,
        "owners":c.voice.owners,"lastAnswerId":c.voice.last_answer_id,"model":c.voice.model,
        "refresh":refresh,"errors":errors}))
}

fn status_requests(input: &Value) -> Result<Vec<Value>> {
    let ids = input["ids"].as_array().context("Missing session IDs")?;
    ids.iter()
        .map(|value| {
            let id = value.as_str().context("Missing session ID")?;
            ensure!(response::id(id, "ses_"), "Invalid session ID");
            Ok(json!({"id":id}))
        })
        .collect()
}

#[tauri::command]
async fn voice(
    app: tauri::AppHandle,
    native: State<'_, PluginHandle<Wry>>,
    connection: State<'_, Mutex<Connection>>,
    op: String,
    input: Value,
) -> Result<Value, String> {
    if op == "updates" {
        return sync(&connection).await.map_err(|e| e.to_string());
    }
    if op == "sessionStatuses" {
        let requests = status_requests(&input).map_err(|e| e.to_string())?;
        let api = connection.lock().await.api.clone().ok_or("Connect first")?;
        let mut items = api
            .voice_updates(&requests)
            .await
            .map_err(|e| e.to_string())?;
        for item in &mut items {
            if item["error"].is_string() {
                if let Some(id) = item["id"].as_str() {
                    if matches!(api.session_info(id).await, Ok(None)) {
                        item["deleted"] = json!(true);
                    }
                }
            }
        }
        return Ok(Value::Array(items));
    }
    // Local gestures and system navigation must not wait on a network request.
    if matches!(
        op.as_str(),
        "start" | "cancel" | "settingsVisible" | "saveDock" | "camera" | "clipboard"
    ) {
        return native
            .run_mobile_plugin_async::<Value>(op, input)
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
    resources::register(tauri::Builder::default())
        .manage(Mutex::new(Connection::default()))
        .setup(|app| {
            cache::setup(app.handle());
            Ok(())
        })
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::Suspended => cache::foreground(window.app_handle(), false),
            tauri::WindowEvent::Resumed => cache::foreground(window.app_handle(), true),
            _ => {}
        })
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
