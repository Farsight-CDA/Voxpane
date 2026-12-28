#![cfg(target_os = "android")]

mod cache;
mod client;
mod conversation;
mod outbox;
mod recording;
mod resources;
mod response;
mod sessions;

use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use client::{Client, Model, Question, VoiceTarget};
use conversation::Signal;
use futures_util::StreamExt;
use outbox::{Outbox, Recording};
use serde_json::{json, Value};
use std::{collections::HashSet, sync::Arc, time::Duration};
use tauri::{
    ipc::{Channel, InvokeResponseBody},
    plugin::PluginHandle,
    Manager, State, Wry,
};
use tokio::sync::Mutex;

#[derive(Default)]
struct Connection {
    sessions: sessions::Sessions,
    api: Option<Client>,
    profile: String,
    server: String,
    models: Vec<Model>,
    listening_model: String,
    // The open conversation, and others whose recordings are not delivered yet.
    outbox: Outbox,
    parked: Vec<Outbox>,
    // Namespace for this opening of a conversation, including its WebView cache.
    shown: uuid::Uuid,
    answering: bool,
    voice: client::VoiceUpdate,
    // Conversations that were busy when last read, including closed ones.
    working: HashSet<String>,
    takes: client::Takes,
    feed: Option<Feed>,
    failures: u32,
    selected: String,
    snapshots: Vec<client::Snapshot>,
    document: Option<(String, usize, Option<String>)>,
}

async fn resource(
    app: tauri::AppHandle,
    label: String,
    path: String,
) -> Result<tauri::http::Response<Vec<u8>>> {
    ensure!(label == "main", "Unknown view");
    let (api, session, snapshot, id, pdf) = {
        let state = app.state::<Mutex<Connection>>();
        let c = state.lock().await;
        let (id, index, pdf) = c.document.clone().context("No document")?;
        (
            c.api.clone().context("Disconnected")?,
            c.outbox.session().context("No session")?,
            c.snapshots.get(index).context("Unknown page")?.clone(),
            id,
            pdf,
        )
    };
    if let Some(file) = pdf {
        return resources::serve_pdf(&app, &api, &session, &snapshot, &id, &file, &path).await;
    }
    resources::serve(&api, &session, &snapshot, &id, &path).await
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

async fn observe(app: tauri::AppHandle, api: Client) {
    let mut attempt = 0;
    loop {
        match api.subscribe().await {
            Ok(mut stream) => {
                wake(&app, None);
                while let Some(Ok(signal)) = stream.next().await {
                    let event = match signal {
                        Signal::Event(event) => event,
                        Signal::Check => {
                            // A command holding the lock can take a while. Never delay events for it.
                            if let Ok(c) = app.state::<Mutex<Connection>>().try_lock() {
                                let open = c.sessions.ids.iter();
                                for id in open.filter(|id| c.working.contains(*id)) {
                                    wake(&app, Some(id));
                                }
                            }
                            continue;
                        }
                    };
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

// Audio arrives in small parts and stays in memory until the next recording starts.
struct Microphone {
    samples: Arc<std::sync::Mutex<(u32, Vec<i16>)>>,
    channel: Channel<Value>,
}

impl Microphone {
    fn new() -> Self {
        let samples = Arc::<std::sync::Mutex<(u32, Vec<i16>)>>::default();
        let target = samples.clone();
        let channel = Channel::new(move |body| {
            if let InvokeResponseBody::Json(text) = body {
                #[derive(serde::Deserialize)]
                struct Part {
                    rate: u32,
                    pcm: String,
                }
                let part: Part = serde_json::from_str(&text)?;
                if let Ok(pcm) = STANDARD.decode(part.pcm) {
                    let pcm = pcm
                        .chunks_exact(2)
                        .map(|p| i16::from_le_bytes([p[0], p[1]]));
                    let mut take = target.lock().unwrap();
                    take.0 = part.rate;
                    take.1.extend(pcm);
                }
            }
            Ok(())
        });
        Self { samples, channel }
    }

    fn take(&self) -> (u32, Vec<i16>) {
        std::mem::take(&mut *self.samples.lock().unwrap())
    }
}

struct AppHost {
    app: tauri::AppHandle,
    api: Client,
    outbox: Outbox,
}

impl outbox::Host for AppHost {
    fn client(&self) -> Option<Client> {
        Some(self.api.clone())
    }

    fn event(&self, event: outbox::Event) {
        let (kind, answered) = match event {
            outbox::Event::Attachments(id) => {
                if let Some(window) = self.app.get_webview_window("main") {
                    let _ = window.eval(format!(
                        "window.dispatchEvent(new CustomEvent('attachments-sent',{{detail:{id}}}))"
                    ));
                }
                return;
            }
            outbox::Event::Changed => ("changed", None),
            outbox::Event::Created => ("created", None),
            outbox::Event::Delivered(id) => ("delivered", id),
            outbox::Event::Failed => ("failed", None),
        };
        let detail = json!({
            "event":kind,"session":self.outbox.session(),"upload":self.outbox.status(),"answered":answered
        });
        if let Some(window) = self.app.get_webview_window("main") {
            let _ = window.eval(format!(
                "window.dispatchEvent(new CustomEvent('voice-upload',{{detail:{detail}}}))"
            ));
        }
    }
}

impl Connection {
    fn host(&self, app: &tauri::AppHandle) -> Result<Arc<AppHost>> {
        Ok(Arc::new(AppHost {
            app: app.clone(),
            api: self.api.clone().context("Connect first")?,
            outbox: self.outbox.clone(),
        }))
    }

    // Keep the other conversation's recordings while this one is open.
    fn open(&mut self, session: Option<&str>) {
        if self.outbox.session().as_deref() == session {
            return;
        }
        let known = self
            .parked
            .iter()
            .position(|o| o.session().as_deref() == session);
        let next = match known {
            Some(i) => self.parked.remove(i),
            None => Outbox::new(session.map(Into::into), String::new()),
        };
        self.shown = uuid::Uuid::new_v4();
        self.takes.rescue(&self.outbox, None);
        self.parked.push(std::mem::replace(&mut self.outbox, next));
        self.parked.retain(|o| !o.is_empty());
    }

    fn track(&mut self, id: &str, busy: bool) {
        if busy {
            self.working.insert(id.to_owned());
        } else {
            self.working.remove(id);
        }
    }

    // A conversation that could not be read keeps its last known state. The open one has its own updates.
    fn track_others(&mut self, items: &[Value]) {
        let current = self.outbox.session();
        for item in items {
            if let (Some(id), Some(busy)) = (item["id"].as_str(), item["busy"].as_bool()) {
                if current.as_deref() != Some(id) {
                    self.track(id, busy);
                }
            }
        }
    }

    // Recordings of other conversations. The new one has no ID yet.
    fn elsewhere(&self) -> Vec<(String, outbox::Status)> {
        let item = |o: &Outbox| Some((o.session().unwrap_or_default(), o.status()?));
        self.parked.iter().filter_map(item).collect()
    }

    fn all_sent(&self) -> Result<()> {
        ensure!(
            !self.answering
                && self.takes.is_empty()
                && self.outbox.is_empty()
                && self.parked.iter().all(Outbox::is_empty),
            "Send or discard recordings before switching"
        );
        Ok(())
    }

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
                if op == "forget" && id == self.profile {
                    self.all_sent()?;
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
                self.all_sent()?;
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
                let models = if self.api.is_none() {
                    match api.startup_models().await {
                        Ok(models) => models,
                        Err(failure) => {
                            return Ok(json!({
                                "failure": failure, "id": profile, "profiles": catalog["profiles"]
                            }));
                        }
                    }
                } else {
                    api.models().await?
                };
                let mut settings: Value = native
                    .run_mobile_plugin_async("loadSettings", json!({"server":profile}))
                    .await?;
                let listening_model = client::listening_choice(
                    &models,
                    settings["listeningModel"].as_str().unwrap_or_default(),
                );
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
                    shown: uuid::Uuid::new_v4(),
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
                self.open(None);
                self.voice = Default::default();
                self.failures = 0;
                self.selected.clear();
                self.snapshots.clear();
                self.document = None;
                Ok(json!({"upload":self.outbox.status(),"elsewhere":self.elsewhere()}))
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
                let snapshot = self.snapshots.get(index).context("Unknown page")?;
                let file = input["source"].as_str().unwrap_or("inline.html");
                let id = if resources::pdf(file) {
                    // The viewer's document.pdf can refer to different files in one answer.
                    uuid::Uuid::new_v4().to_string()
                } else {
                    let session = self.outbox.session().context("No conversation")?;
                    resources::answer_id(self.shown, &session, &snapshot.message)?
                };
                let url = resources::document_url(&id, file)?;
                self.document = Some((id, index, resources::pdf(file).then(|| file.to_owned())));
                Ok(json!(url.as_str()))
            }
            "page" => {
                let session = &self.outbox.session().context("No conversation")?;
                let index = input["index"].as_u64().context("Missing page")? as usize;
                let snapshot = self.snapshots.get(index).context("Unknown page")?;
                let path = input["path"].as_str().context("Missing file")?;
                ensure!(path.ends_with(".html"), "Expected an HTML page");
                let html = String::from_utf8(api.file(session, snapshot, path).await?)?;
                Ok(Value::String(html))
            }
            "download" => {
                let session = &self.outbox.session().context("No conversation")?;
                let index = input["index"].as_u64().context("Missing page")? as usize;
                let snapshot = self.snapshots.get(index).context("Unknown page")?;
                let path = input["path"].as_str().context("Missing file")?;
                use std::os::fd::FromRawFd;
                let download = api.download(session, snapshot, path).await?;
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
                client::listener_for(&self.models, model, &self.listening_model)?;
                let active = self.outbox.session().as_deref() == Some(id);
                if !active {
                    ensure!(api.exists(id).await?, "Not a voice conversation");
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
                let Some(loaded) = api.load(id, status_requests(&input)?).await? else {
                    return Ok(json!({"deleted":true}));
                };
                let client::Loaded {
                    pages,
                    update,
                    others,
                    missed,
                } = loaded;
                self.open(Some(id));
                self.track(id, update.busy);
                self.track_others(&others);
                self.voice = update;
                self.failures = 0;
                self.selected = self.voice.model.clone();
                self.document = None;
                self.snapshots = pages.iter().map(|p| p.snapshot.clone()).collect();
                Ok(json!({
                    "title":self.voice.title, "model":self.voice.model,
                    "owners":self.voice.owners, "lastAnswerId":self.voice.last_answer_id,
                    "pages":pages, "summaries":others, "question":self.voice.question,
                    "progressText":self.voice.progress_text,
                    "busy":self.voice.busy, "upload":self.outbox.status(),
                    "elsewhere":self.elsewhere(), "refresh":missed.any()
                }))
            }
            "send" => {
                let finished = native
                    .run_mobile_plugin_async::<Value>("finish", json!({}))
                    .await;
                let (rate, samples) = app.state::<Microphone>().take();
                if samples.is_empty() {
                    return Ok(Value::Null);
                }
                let Some(audio) = recording::encode(&samples, rate)? else {
                    return Ok(Value::Null);
                };
                let model = input["model"].as_str().context("Select a model")?;
                let listener = client::listener_for(&self.models, model, &self.listening_model)
                    .unwrap_or_else(|_| self.models.iter().find(|m| m.audio).map(|m| m.id.clone()));
                let mut recording = Recording::new(audio, listener, Default::default());
                if recording.listener.is_none() {
                    recording.fallback_listener =
                        client::fallback_listener(&self.models, &self.listening_model);
                }
                let mut held =
                    (input["keep"] == true || finished.is_err()).then_some("Interrupted");
                match Question::target(self.voice.question.as_ref(), &input["draft"]) {
                    VoiceTarget::Message => {}
                    VoiceTarget::Closed => held = Some("Question closed"),
                    VoiceTarget::Reply(reply) => recording.reply = Some(reply),
                    VoiceTarget::Part(id, key) => {
                        self.takes.hold(id, key, recording);
                        return Ok(input["draft"].take());
                    }
                }
                if self.outbox.session().is_none() {
                    self.outbox.set_model(model);
                } else if self.selected != model {
                    recording.model = Some(model.to_owned());
                }
                self.selected = model.to_owned();
                recording.files = client::uploads(input["files"].take())?.into();
                if let Some(reason) = held {
                    self.outbox.hold(recording, reason);
                } else {
                    self.outbox.push(recording, self.host(app)?);
                }
                Ok(json!({"upload":self.outbox.status()}))
            }
            "discardTake" => {
                self.takes.discard(&input)?;
                Ok(Value::Null)
            }
            "retryUpload" => {
                self.outbox.retry(self.host(app)?);
                Ok(Value::Null)
            }
            "discardUpload" => {
                // Closing a conversation drops everything it could not send.
                if let Some(id) = input["session"].as_str() {
                    let boxes = self.parked.iter().chain([&self.outbox]);
                    for outbox in boxes.filter(|o| o.session().as_deref() == Some(id)) {
                        outbox.clear();
                    }
                } else {
                    self.outbox.discard(self.host(app)?);
                }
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
                self.outbox.stop();
                if let Some(session) = self.outbox.session() {
                    tokio::time::timeout(Duration::from_secs(5), api.interrupt(&session)).await??;
                }
                Ok(json!(self.outbox.status()))
            }
            _ => anyhow::bail!("Unknown action"),
        }
    }
}

// Do network reads outside the command lock so they cannot delay microphone release or Stop.
async fn sync(connection: &Mutex<Connection>) -> Result<Value> {
    let (api, profile, session, after, failures, delivered) = {
        let c = connection.lock().await;
        (
            c.api.clone().context("Connect first")?,
            c.profile.clone(),
            c.outbox.session().context("No conversation")?,
            c.voice.after.clone(),
            c.failures,
            c.outbox.delivered(),
        )
    };
    let result = api.changes(&session, &after).await;
    let mut c = connection.lock().await;
    if c.profile != profile
        || c.outbox.session().as_ref() != Some(&session)
        || c.voice.after != after
    {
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
    // This read may not include a recording delivered in the meantime.
    let outdated = delivered != c.outbox.delivered();
    let refresh = outdated || update.discovered_owner(&session, &c.voice);
    let Connection { takes, outbox, .. } = &mut *c;
    takes.rescue(outbox, update.question.as_ref());
    c.track(&session, outdated || update.busy);
    c.voice = update;
    c.snapshots.extend(pages.iter().map(|p| p.snapshot.clone()));
    Ok(json!({"session":session,"resume":resume,"pages":pages,
        "title":c.voice.title,"busy":outdated || c.voice.busy,"question":c.voice.question,
        "progressText":c.voice.progress_text,
        "owners":c.voice.owners,"lastAnswerId":c.voice.last_answer_id,"model":c.voice.model,
        "refresh":refresh,"errors":errors,"upload":c.outbox.status()}))
}

// Recordings can take a while. Leave the connection free for other conversations.
async fn answer(
    app: &tauri::AppHandle,
    connection: &Mutex<Connection>,
    mut input: Value,
) -> Result<Value> {
    let files = Arc::new(client::uploads(input["files"].take())?);
    let (host, session, question, mut takes, shown) = {
        let mut c = connection.lock().await;
        ensure!(!c.answering, "Another answer is still being sent");
        let host = c.host(app)?;
        let session = c.outbox.session().context("No conversation")?;
        let question = c.voice.question.clone();
        let question = question
            .filter(|q| input["id"] == q.id)
            .context("This question is closed")?;
        c.answering = true;
        (
            host,
            session,
            question,
            std::mem::take(&mut c.takes),
            c.shown,
        )
    };
    let result = takes
        .submit(&*host, &host.outbox, &session, &question, &input, &files)
        .await;
    let mut c = connection.lock().await;
    c.answering = false;
    if let Err(e) = result {
        if c.shown == shown {
            c.takes = takes;
        } else {
            // The dialog is gone. Offer its recordings in the conversation instead.
            let boxes = c.parked.iter().chain([&c.outbox]);
            let known = boxes
                .cloned()
                .find(|o| o.session().as_ref() == Some(&session));
            let outbox = known.unwrap_or_else(|| {
                c.parked.push(host.outbox.clone());
                host.outbox.clone()
            });
            takes.rescue(&outbox, None);
            drop(c);
            let api = host.api.clone();
            let app = app.clone();
            outbox::Host::event(&AppHost { app, api, outbox }, outbox::Event::Failed);
        }
        anyhow::bail!("{}", outbox::describe(&e));
    }
    Ok(Value::Null)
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
    if op == "answer" {
        return answer(&app, &connection, input)
            .await
            .map_err(|e| e.to_string());
    }
    if op == "recentModels" {
        let api = connection.lock().await.api.clone().ok_or("Connect first")?;
        return api.recent_models().await.map_err(|e| e.to_string());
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
                    if matches!(api.exists(id).await, Ok(false)) {
                        item["deleted"] = json!(true);
                    }
                }
            }
        }
        connection.lock().await.track_others(&items);
        return Ok(Value::Array(items));
    }
    // Local gestures and system navigation must not wait on a network request.
    if matches!(op.as_str(), "start" | "cancel") {
        let mic = app.state::<Microphone>();
        if op == "start" {
            // Check before the user speaks, not afterwards.
            if let (Ok(c), Some(model)) = (connection.try_lock(), input["model"].as_str()) {
                client::listener_for(&c.models, model, &c.listening_model)
                    .map_err(|e| e.to_string())?;
            }
        }
        mic.take();
        return native
            .run_mobile_plugin_async::<Value>(op, json!({ "channel": mic.channel }))
            .await
            .map_err(|e| e.to_string());
    }
    if matches!(
        op.as_str(),
        "settingsVisible"
            | "saveDock"
            | "haptic"
            | "camera"
            | "gallery"
            | "clipboard"
            | "answerPreview"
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
        .manage(Microphone::new())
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
