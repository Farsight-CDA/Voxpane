use crate::{
    cache,
    conversation::{Loads, Missed},
    outbox::{online, Host, Outbox, Recording},
    response,
};
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{header, Body, RequestBuilder};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    io::Write,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
use tauri::Url;
use zeroize::Zeroizing;

pub mod startup;

#[derive(Clone, Deserialize, Serialize)]
pub struct Upload {
    #[serde(default, rename = "localId", skip_serializing)]
    pub local_id: u64,
    name: String,
    data: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    region: bool,
}

pub fn uploads(value: Value) -> Result<Vec<Upload>> {
    let files: Vec<Upload> = serde_json::from_value(value)?;
    ensure!(files.len() <= 16, "Select up to 16 files");
    let mut total = 0;
    for file in &files {
        ensure!(!file.name.is_empty(), "Missing file name");
        ensure!(file.data.len().is_multiple_of(4), "Invalid file data");
        total += file.data.trim_end_matches('=').len() * 3 / 4;
        ensure!(total <= 64 * 1024 * 1024, "Attachments exceed 64 MiB");
    }
    Ok(files)
}

pub fn pairing_url(text: &str) -> Result<Url> {
    let url = Url::parse(text.trim()).context("Paste an OpenCode pairing link")?;
    ensure!(
        url.scheme() == "https"
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
            && url
                .path()
                .strip_prefix("/auth/connect/")
                .is_some_and(|code| !code.is_empty()
                    && code
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))),
        "Expected an HTTPS OpenCode pairing link"
    );
    Ok(url)
}

pub async fn redeem(link: &str) -> Result<(String, Zeroizing<String>)> {
    let url = pairing_url(link)?;
    let server = url.origin().ascii_serialization();
    let client = reqwest::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(20))
        .build()?;
    // Drop HTTP errors containing the one-time URL before reporting to the UI.
    let response = client
        .get(url)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|_| anyhow::anyhow!("Could not reach the pairing server"))?;
    ensure!(
        response.status().is_success(),
        "Pairing failed. Generate a fresh link."
    );
    #[derive(serde::Deserialize)]
    struct Pair {
        token: String,
    }
    let pair = response
        .json::<Pair>()
        .await
        .map_err(|_| anyhow::anyhow!("Invalid pairing response"))?;
    ensure!(!pair.token.is_empty(), "Missing session token");
    Ok((server, Zeroizing::new(pair.token)))
}

#[derive(Serialize)]
struct Request<T> {
    input: T,
}

const STALL: Duration = Duration::from_secs(60);

#[derive(Debug)]
pub struct PresenceConflict;
impl std::fmt::Display for PresenceConflict {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Another Voxpane client is connected. Exit it first.")
    }
}
impl std::error::Error for PresenceConflict {}

#[derive(Clone)]
pub struct Client {
    http: reqwest::Client,
    server: String,
    pub cache: Option<cache::Cache>,
    // Bytes per second of the latest upload.
    speed: Arc<AtomicUsize>,
    pub loads: Loads,
}

// Network buffers accept data long before it arrives, and they grow meanwhile. So data is handed
// over up to three times as fast as it arrives. Within that range, trust the latest upload.
struct Pace {
    latest: f64,
    speed: f64,
    full: Option<(f64, usize)>,
    sent: usize,
    arrived: f64,
}

impl Pace {
    fn new(latest: usize) -> Self {
        Self {
            latest: latest as f64,
            speed: latest as f64,
            full: None,
            sent: 0,
            arrived: 0.,
        }
    }

    fn arrived(&mut self, time: f64, sent: usize, total: usize) -> f64 {
        // Buffers take data in bursts. Measure only from one to the next.
        if sent != self.sent && sent < total && time > 0.5 {
            let (since, before) = *self.full.get_or_insert((time, sent));
            if time - since > 1. {
                let drained = (sent - before) as f64 / (time - since);
                self.speed = self.latest.clamp(drained / 3., drained);
            }
        }
        self.sent = sent;
        // Never run backwards or ahead of what was handed over.
        self.arrived = (self.speed * time).min(sent as f64).max(self.arrived);
        self.arrived
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Model {
    pub id: String,
    pub name: String,
    pub variants: Vec<String>,
    #[serde(skip_deserializing)]
    pub audio: bool,
    #[serde(skip)]
    pub last_used: bool,
    #[serde(skip)]
    live_switch: bool,
}
// Without a choice, the audio model used last listens. Low reasoning keeps the transcription fast.
pub fn listening_choice(models: &[Model], saved: &str) -> String {
    let mut audio = models.iter().filter(|m| m.audio);
    let last = audio.clone().find(|m| m.last_used).or_else(|| audio.next());
    match last {
        Some(model) if saved.is_empty() => {
            let low = format!("{}#low", model.id);
            if model.supports(&low) {
                low
            } else {
                model.id.clone()
            }
        }
        _ => saved.to_owned(),
    }
}

pub fn listener_for(models: &[Model], choice: &str, saved: &str) -> Result<Option<String>> {
    let model = models
        .iter()
        .find(|m| m.supports(choice))
        .context("Select an available model")?;
    if model.audio {
        return Ok(None);
    }
    let listener = listening_choice(models, saved);
    ensure!(
        models.iter().any(|m| m.audio && m.supports(&listener)),
        "Choose an available listening model in the model picker"
    );
    Ok(Some(listener))
}

// Older plugins reject unrecognized voice_send fields. Native recordings
// still work with them, even if a saved listening model is no longer available.
pub fn fallback_listener(models: &[Model], saved: &str) -> Option<String> {
    let choice = listening_choice(models, saved);
    models
        .iter()
        .any(|m| m.live_switch && m.audio && m.supports(&choice))
        .then_some(choice)
}

#[test]
fn listener_selection() {
    let model = |id: &str, audio| Model {
        id: id.into(),
        name: id.into(),
        audio,
        variants: vec!["low".into()],
        last_used: false,
        live_switch: false,
    };
    let mut models = [
        model("text", false),
        model("voice", true),
        model("last", true),
    ];
    assert_eq!(listener_for(&models, "voice", "missing").unwrap(), None);
    let automatic = |models: &[Model]| listener_for(models, "text", "").unwrap().unwrap();
    assert_eq!(automatic(&models), "voice#low");
    assert_eq!(fallback_listener(&models, ""), None);
    models[1].live_switch = true;
    assert_eq!(fallback_listener(&models, "").as_deref(), Some("voice#low"));
    assert_eq!(fallback_listener(&models, "missing"), None);
    models[2].last_used = true;
    assert_eq!(automatic(&models), "last#low");
    models[2].variants.clear();
    assert_eq!(automatic(&models), "last");
    assert_eq!(
        listener_for(&models, "text", "voice#low")
            .unwrap()
            .as_deref(),
        Some("voice#low")
    );
    assert!(listener_for(&models[..1], "text", "").is_err());
    for bad in ["missing", "voice#bad", "text"] {
        assert!(listener_for(&models, "text", bad).is_err());
    }
}

impl Model {
    pub fn supports(&self, choice: &str) -> bool {
        let (id, variant) = choice
            .split_once('#')
            .map_or((choice, None), |(a, b)| (a, Some(b)));
        self.id == id && variant.is_none_or(|v| self.variants.iter().any(|s| s == v))
    }
}

#[derive(Default, Serialize, Clone)]
pub struct Page {
    pub seconds: f64,
    pub model: String,
    pub html: String,
    #[serde(skip)]
    pub size: response::ViewSize,
    pub title: Option<String>,
    #[serde(skip)]
    pub snapshot: Snapshot,
    // Conversations that the button on this page opens.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub resume: Vec<String>,
    // The conversation has only opened others. Nothing is lost when it closes.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub blank: bool,
}

// Kept with the page, never sent to the WebView. Requests share the immutable
// manifest even when the user has already moved on to another answer.
#[derive(Clone, Default)]
pub struct Snapshot {
    pub message: String,
    manifest: Option<Arc<Manifest>>,
}

#[derive(Deserialize)]
struct Manifest {
    directory: String,
    encoding: String,
    files: Vec<Artifact>,
}

#[derive(Deserialize)]
struct Artifact {
    path: String,
    hash: String,
    size: u64,
}

// Shown over the current answer. The fields pass through to the shared frontend.
#[derive(Deserialize, Serialize, Clone)]
pub struct Question {
    pub id: String,
    fields: Vec<Value>,
}

pub struct VoiceReply {
    pub id: String,
    pub answer: Value,
}

// A whole conversation, with the current state of others requested alongside.
pub struct Loaded {
    pub pages: Vec<Page>,
    pub update: VoiceUpdate,
    #[cfg(target_os = "android")]
    pub others: Vec<Value>,
    pub missed: Missed,
}

pub enum VoiceTarget<'a> {
    Message,
    Part(&'a str, &'a str),
    Reply(VoiceReply),
    Closed,
}

impl Question {
    fn field(&self, key: &str) -> Option<&Value> {
        self.fields.iter().find(|f| f["key"] == key)
    }
    fn text(&self, key: &str) -> Option<&str> {
        self.field(key)?["text"].as_str().filter(|s| !s.is_empty())
    }
    fn spoken(&self, key: &str) -> Value {
        spoken(self.field(key).is_some_and(|f| f["multiple"] == true))
    }
    // Only the dialog microphone supplies a draft. Never retarget it on release.
    pub fn target<'a>(open: Option<&'a Self>, draft: &'a Value) -> VoiceTarget<'a> {
        if draft.is_null() {
            return VoiceTarget::Message;
        }
        let Some(q) = open.filter(|q| draft["id"] == q.id) else {
            return VoiceTarget::Closed;
        };
        let Some(key) = draft["key"].as_str().filter(|key| q.field(key).is_some()) else {
            return VoiceTarget::Closed;
        };
        if q.fields.len() > 1 {
            return VoiceTarget::Part(&q.id, key);
        }
        VoiceTarget::Reply(VoiceReply {
            id: q.id.clone(),
            answer: json!({ (key): q.spoken(key) }),
        })
    }
}

// Recordings held until every part of a question is ready. None was already sent.
#[derive(Default)]
pub struct Takes(BTreeMap<(String, String), Option<Arc<Recording>>>);
impl Takes {
    pub fn hold(&mut self, question: &str, key: &str, recording: Recording) {
        self.0.retain(|(id, _), _| id == question);
        self.0
            .insert((question.into(), key.into()), Some(Arc::new(recording)));
    }

    pub fn discard(&mut self, draft: &Value) -> Result<()> {
        let id = draft["id"].as_str().context("Missing question")?;
        let key = draft["key"].as_str().context("Missing question part")?;
        self.0.remove(&(id.into(), key.into()));
        Ok(())
    }

    // A question can close before all of its parts were sent. Let the user decide about these recordings.
    pub fn rescue(&mut self, outbox: &Outbox, open: Option<&Question>) {
        self.0.retain(|(id, _), take| {
            let keep = open.is_some_and(|q| q.id == *id);
            if !keep {
                if let Some(recording) = take.take() {
                    outbox.hold(recording, "Question closed");
                }
            }
            keep
        });
    }

    #[cfg(target_os = "android")]
    pub fn is_empty(&self) -> bool {
        self.0.values().all(Option::is_none)
    }

    // Queue the recordings first. Settling the question delivers them to the agent.
    pub async fn submit(
        &mut self,
        host: &dyn Host,
        outbox: &Outbox,
        session: &str,
        question: &Question,
        reply: &Value,
        files: &Arc<Vec<Upload>>,
    ) -> Result<()> {
        let mut answer = reply["answer"].as_object().cloned().unwrap_or_default();
        for (i, key) in reply["voice"].as_array().into_iter().flatten().enumerate() {
            let key = key.as_str().context("Missing question")?;
            let take = self.0.get_mut(&(question.id.clone(), key.into()));
            let take = take.context("Recording missing. Record it again.")?;
            // Keep the entry so that a retry does not upload a delivered recording again.
            if let Some(recording) = take {
                if let Some(first) = Arc::get_mut(recording).filter(|_| i == 0) {
                    first.files = files.clone();
                }
                outbox
                    .answer(host, session, recording, question.text(key))
                    .await?;
                // Later recordings or the form reply can still fail.
                if let Some(last) = recording.files.last() {
                    host.event(crate::outbox::Event::Attachments(last.local_id));
                }
                *take = None;
            }
            answer.insert(key.into(), question.spoken(key));
        }
        online(host)?
            .reply(session, &question.id, &Value::Object(answer))
            .await
    }
}

#[derive(Deserialize, Default)]
pub struct VoiceUpdate {
    #[serde(default)]
    pub question: Option<Question>,
    pub title: String,
    pub model: String,
    #[cfg(target_os = "android")]
    #[serde(rename = "lastAnswerId")]
    pub last_answer_id: String,
    pub after: String,
    pub busy: bool,
    pub owners: Vec<String>,
    pub answers: Vec<Completed>,
}

#[derive(Deserialize)]
pub struct Completed {
    pub id: String,
    pub text: String,
    pub model: String,
    pub seconds: f64,
    manifest: Option<Manifest>,
}

impl Completed {
    pub fn page(self, answer: response::Answer) -> Option<Page> {
        Some(Page {
            size: answer.size.unwrap_or_default(),
            snapshot: Snapshot {
                message: self.id,
                manifest: self.manifest.map(Arc::new),
            },
            html: answer.html?,
            title: answer.title,
            seconds: self.seconds,
            model: self.model,
            ..Default::default()
        })
    }
}

// Commands run only when their answer arrives live. Loading a conversation offers the latest ones
// as a button, because they may have been missed.
fn history_pages(answers: Vec<Completed>) -> Vec<Page> {
    let mut pages: Vec<Page> = Vec::new();
    let mut resume = Vec::new();
    let mut message = String::new();
    for item in answers {
        let Ok(mut answer) = response::parse(&item.text) else {
            continue;
        };
        if answer.html.is_some() {
            resume.clear();
        }
        for id in std::mem::take(&mut answer.resume) {
            if !resume.contains(&id) {
                resume.push(id);
            }
        }
        message.clone_from(&item.id);
        pages.extend(item.page(answer));
    }
    if !resume.is_empty() {
        if pages.is_empty() {
            pages.push(Page {
                snapshot: Snapshot {
                    message,
                    manifest: None,
                },
                title: Some("Open session".into()),
                blank: true,
                ..Default::default()
            });
        }
        pages.last_mut().unwrap().resume = resume;
    }
    pages
}

fn resume_button(titles: &[String], count: usize) -> String {
    let titles = titles
        .iter()
        .map(|t| t.replace('&', "&amp;").replace('<', "&lt;"))
        .collect::<Vec<_>>()
        .join("<br>");
    let label = if count == 1 {
        "Open session".into()
    } else {
        format!("Open {count} sessions")
    };
    format!(
        "<div class=\"my-4\"><p>{titles}</p><a href=\"resume:\" class=\"inline-block rounded-lg \
         bg-cyan-200 px-4 py-2 font-semibold text-slate-900 no-underline\">{label}</a></div>"
    )
}

#[test]
fn loading_offers_commands_that_may_have_been_missed() {
    let load = |texts: &[&str]| {
        let answers = texts.iter().enumerate().map(|(i, text)| Completed {
            id: format!("msg_{i}"),
            text: (*text).into(),
            model: String::new(),
            seconds: 1.0,
            manifest: None,
        });
        history_pages(answers.collect())
    };
    let (a, b) = (
        "<resume sessionId='ses_a'/>",
        "<resume sessionId='ses_b'/><resume sessionId='ses_a'/>",
    );
    let view = "<view title='Text'>Text</view>";
    let pages = load(&[a, b]);
    assert_eq!(pages.len(), 1);
    assert!(pages[0].blank);
    assert_eq!(pages[0].snapshot.message, "msg_1");
    assert_eq!(pages[0].resume, ["ses_a", "ses_b"]);
    // A conversation with content keeps showing it.
    for texts in [vec![view, a], vec![view, &format!("{a}{view}")]] {
        let pages = load(&texts);
        let last = pages.last().unwrap();
        assert_eq!((last.blank, last.html.as_str()), (false, "Text"));
        assert_eq!(last.resume, ["ses_a"]);
    }
    let pages = load(&[a, view]);
    assert_eq!(pages.len(), 1);
    assert!(pages[0].resume.is_empty() && !pages[0].blank);
    assert!(load(&[]).is_empty());
    let button = resume_button(&["A <b> & B".into()], 2);
    assert!(button.contains("A &lt;b> &amp; B") && button.contains("Open 2 sessions"));
}

fn field<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    v[key]
        .as_str()
        .filter(|s| !s.is_empty())
        .with_context(|| format!("Missing {key}"))
}

impl Client {
    #[cfg(feature = "integration-test")]
    pub fn mock(port: u16) -> Result<Self> {
        Ok(Self {
            http: reqwest::Client::builder().no_proxy().build()?,
            server: format!("http://127.0.0.1:{port}"),
            cache: None,
            speed: Arc::new(AtomicUsize::new(100_000)),
            loads: Default::default(),
        })
    }

    pub fn authenticated(server: String, password: &str, local: bool) -> Result<Self> {
        let mut value = header::HeaderValue::from_str(&format!(
            "Basic {}",
            STANDARD.encode(format!("opencode:{password}"))
        ))?;
        value.set_sensitive(true);
        let mut headers = header::HeaderMap::new();
        headers.insert(header::AUTHORIZATION, value);
        let builder = reqwest::Client::builder();
        let http = if local {
            builder.no_proxy()
        } else {
            builder.https_only(true)
        }
        .redirect(reqwest::redirect::Policy::none())
        .default_headers(headers)
        .connect_timeout(Duration::from_secs(10))
        .build()?;
        Ok(Self {
            http,
            server,
            cache: None,
            speed: Arc::new(AtomicUsize::new(100_000)),
            loads: Default::default(),
        })
    }
    pub async fn verify_service(&self, pid: u32, version: &str) -> Result<()> {
        let info = self
            .http
            .get(format!("{}/api/info", self.server))
            .timeout(Duration::from_secs(3))
            .send()
            .await
            .context("Local OpenCode unavailable")?
            .error_for_status()?
            .json::<Value>()
            .await?;
        ensure!(
            info["pid"] == pid && info["version"] == version,
            "Local OpenCode registration is stale. Connect again after OpenCode starts."
        );
        Ok(())
    }
    fn post(&self, path: &str) -> RequestBuilder {
        self.http
            .post(format!("{}{path}", self.server))
            .timeout(Duration::from_secs(30))
    }
    pub async fn rpc(&self, name: &str, input: impl Serialize) -> Result<Value> {
        let mut result = self
            .post(&format!("/api/rpc/voxpane/{name}"))
            .json(&Request { input })
            .send()
            .await?
            .error_for_status()?
            .json::<Value>()
            .await?;
        result
            .get_mut("output")
            .map(Value::take)
            .context("Missing RPC output")
    }
    pub async fn events(&self) -> Result<reqwest::Response> {
        Ok(self
            .http
            .get(format!(
                "{}/api/event?types=rpc.voxpane.card&types=rpc.voxpane.pulse&types=session.renamed&types=session.model.selected&types=session.status&types=session.idle&types=experimental.job.updated&types=session.execution.succeeded&types=session.execution.failed&types=session.execution.interrupted&types=form.created&types=form.replied&types=form.cancelled",
                self.server
            ))
            // Avoid compression buffering live events and heartbeats.
            .header(header::ACCEPT_ENCODING, "identity")
            .send()
            .await?
            .error_for_status()?)
    }
    pub async fn presence(&self, client: &str, online: bool) -> Result<()> {
        let capabilities = if online { vec!["show_card"] } else { vec![] };
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            self.rpc(
                "presence",
                json!({"client":client,"capabilities":capabilities}),
            ),
        )
        .await??;
        ensure!(result["ok"] == true, PresenceConflict);
        Ok(())
    }
    pub async fn models(&self) -> Result<Vec<Model>> {
        let mut result = self.rpc("list_models", json!({})).await?;
        let mut models: Vec<Model> = serde_json::from_value(result["models"].take())?;
        ensure!(!models.is_empty(), "No audio models available");
        for model in &mut models {
            model.audio = true;
            model.last_used = result["lastAudioModel"] == model.id.as_str();
            model.live_switch = result["liveModelSwitch"] == true;
        }
        if let Some(external) = result.get_mut("externalModels") {
            models.extend(serde_json::from_value::<Vec<Model>>(external.take())?);
        }
        models.sort_by(|a, b| {
            (!a.audio, a.id.split('/').next(), &a.name).cmp(&(
                !b.audio,
                b.id.split('/').next(),
                &b.name,
            ))
        });
        Ok(models)
    }
    #[cfg(target_os = "android")]
    pub async fn recent_models(&self) -> Result<Value> {
        let mut result = self.rpc("recent_models", json!({})).await?;
        Ok(result["models"].take())
    }
    pub async fn create(&self, model: &str) -> Result<String> {
        let location = self
            .post("/api/experimental/location/scratch")
            .send()
            .await?
            .error_for_status()?
            .json::<Value>()
            .await?;
        let out = self
            .rpc("create_session", json!({"location":location,"model":model}))
            .await?;
        let session = field(&out, "sessionId")?;
        ensure!(response::id(session, "ses_"), "Invalid session ID");
        Ok(session.into())
    }
    pub async fn set_model(&self, session: &str, choice: &str) -> Result<()> {
        let (provider, name) = choice.split_once('/').context("Invalid model")?;
        let mut model = json!({"providerID":provider,"id":name});
        if let Some((id, v)) = name.split_once('#') {
            model["id"] = json!(id);
            model["variant"] = json!(v)
        }
        self.post(&format!("/api/session/{session}/model"))
            .json(&json!({"model":model}))
            .send()
            .await?
            .error_for_status()?;
        Ok(())
    }
    pub async fn interrupt(&self, session: &str) -> Result<()> {
        self.post(&format!("/api/session/{session}/interrupt"))
            .json(&json!({"resume":false}))
            .send()
            .await?
            .error_for_status()?;
        Ok(())
    }
    // Recordings have no length limit. Give up only when nothing moves anymore.
    async fn upload(
        &self,
        body: Arc<[u8]>,
        progress: &(dyn Fn(f64) + Sync),
    ) -> Result<reqwest::Response> {
        const CHUNK: usize = 64 * 1024;
        let total = body.len();
        let sent = Arc::new(AtomicUsize::new(0));
        let count = sent.clone();
        let chunks = futures_util::stream::unfold(0, move |start| {
            let end = (start + CHUNK).min(total);
            // Nobody asks for more after the last chunk.
            count.store(end, Ordering::Relaxed);
            let chunk =
                (start < end).then(|| (Ok::<_, std::io::Error>(body[start..end].to_vec()), end));
            std::future::ready(chunk)
        });
        let request = self
            .http
            .post(format!("{}/api/rpc/voxpane/voice_send", self.server))
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::CONTENT_LENGTH, total)
            .body(Body::wrap_stream(chunks))
            .send();
        tokio::pin!(request);
        let mut tick = tokio::time::interval(Duration::from_millis(100));
        let start = Instant::now();
        let (mut seen, mut moved) = (0, start);
        let mut pace = Pace::new(self.speed.load(Ordering::Relaxed));
        let response = loop {
            tokio::select! {
                response = &mut request => break response?,
                _ = tick.tick() => {
                    let now = sent.load(Ordering::Relaxed);
                    if now != seen {
                        (seen, moved) = (now, Instant::now());
                    }
                    let arrived = pace.arrived(start.elapsed().as_secs_f64(), now, total);
                    // The server still has to store it.
                    progress(arrived / total as f64 * 0.98);
                    let patience = if seen == total { 3 * STALL } else { STALL };
                    ensure!(moved.elapsed() < patience, "The connection stalled");
                }
            }
        };
        if response.status().is_success() {
            let speed = total as f64 / start.elapsed().as_secs_f64();
            self.speed.store(speed as usize, Ordering::Relaxed);
        }
        Ok(response)
    }

    pub async fn send(
        &self,
        session: &str,
        recording: &Recording,
        question: Option<&str>,
        progress: &(dyn Fn(f64) + Sync),
    ) -> Result<()> {
        let Recording {
            id,
            wav,
            listener,
            files,
            ..
        } = recording;
        // Serialize borrowed attachments directly into the request body.
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct VoiceSend<'a> {
            session_id: &'a str,
            id: &'a str,
            wav: String,
            listener: &'a str,
            #[serde(skip_serializing_if = "Option::is_none")]
            fallback_listener: Option<&'a str>,
            questions: bool,
            #[serde(skip_serializing_if = "Option::is_none")]
            question: Option<&'a str>,
            files: &'a [Upload],
        }
        let input = VoiceSend {
            session_id: session,
            id,
            wav: STANDARD.encode(wav),
            listener: listener.as_deref().unwrap_or_default(),
            fallback_listener: recording.fallback_listener.as_deref(),
            questions: true,
            question,
            files,
        };
        // A newly loaded location can accept requests before its RPCs are registered.
        // Replay the exact same message ID, even if the previous admission succeeded.
        let body: Arc<[u8]> = serde_json::to_vec(&Request { input })?.into();
        let mut attempt = 0;
        let response = loop {
            let response = self.upload(body.clone(), progress).await?;
            let Err(error) = response.error_for_status_ref() else {
                ensure!(response.status().is_success(), "Unexpected upload response");
                break response;
            };
            if attempt >= 3 || response.status() != reqwest::StatusCode::BAD_REQUEST {
                return Err(error.into());
            }
            let result = tokio::time::timeout(STALL, response.json::<Value>()).await;
            if !matches!(result, Ok(Ok(e)) if e["type"] == "rpc.unavailable") {
                return Err(error.into());
            }
            tokio::time::sleep(crate::conversation::reconnect_delay(attempt)).await;
            attempt += 1;
        };
        drop(body);
        // The recording is never cached. Only read the upload metadata for attachments.
        let Some(cache) = self.cache.clone().filter(|_| !files.is_empty()) else {
            return Ok(());
        };
        let Ok(Ok(result)) = tokio::time::timeout(STALL, response.json::<Value>()).await else {
            return Ok(());
        };
        let files = files.clone();
        let _ = tokio::task::spawn_blocking(move || {
            if let Some(entries) = result["output"]["attachments"].as_array() {
                for (file, entry) in files.iter().zip(entries) {
                    if let (Some(hash), Some(size)) =
                        (entry["hash"].as_str(), entry["size"].as_u64())
                    {
                        let _ = cache.upload(hash, size, &file.data);
                    }
                }
            }
        })
        .await;
        Ok(())
    }

    pub async fn reply(&self, session: &str, question: &str, answer: &Value) -> Result<()> {
        let request = self
            .post(&format!("{}/reply", form(session, question)?))
            .json(&json!({"answer":answer}));
        settle(request).await
    }

    // OpenCode ends the turn, unless a message tells the agent how to continue.
    pub async fn dismiss(
        &self,
        session: &str,
        question: &str,
        message: Option<&str>,
    ) -> Result<()> {
        let path = form(session, question)?;
        let mut request = self
            .http
            .delete(format!("{}{path}", self.server))
            .timeout(Duration::from_secs(30));
        if let Some(message) = message {
            request = request.query(&[("message", message)]);
        }
        settle(request).await
    }

    pub async fn voice_updates(&self, sessions: &[Value]) -> Result<Vec<Value>> {
        ensure!((1..=64).contains(&sessions.len()), "Invalid batch size");
        let mut output = self
            .rpc("voice_update", json!({"sessions":sessions}))
            .await?;
        let items = output["sessions"]
            .as_array_mut()
            .context("Missing voice updates")?;
        ensure!(
            items.len() == sessions.len()
                && items
                    .iter()
                    .zip(sessions)
                    .all(|(item, request)| item["id"] == request["id"]),
            "Unexpected voice update"
        );
        Ok(std::mem::take(items))
    }

    pub async fn voice_update(&self, session: &str, after: &str) -> Result<VoiceUpdate> {
        let item = self
            .voice_updates(&[json!({"id":session,"after":after})])
            .await?
            .remove(0);
        if let Some(error) = item["error"].as_str() {
            anyhow::bail!("{error}");
        }
        Ok(serde_json::from_value(item)?)
    }
    pub async fn exists(&self, session: &str) -> Result<bool> {
        ensure!(response::id(session, "ses_"), "Invalid session ID");
        let response = self
            .http
            .get(format!("{}/api/session/{session}", self.server))
            .timeout(Duration::from_secs(10))
            .send()
            .await?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(false);
        }
        let info = response.error_for_status()?.json::<Value>().await?["data"].take();
        ensure!(is_voice(&info, session), "Not a voice conversation");
        Ok(true)
    }

    // The first update holds the whole conversation. None means that it was deleted.
    pub async fn load(&self, session: &str, others: Vec<Value>) -> Result<Option<Loaded>> {
        let missed = self.loads.begin(session);
        let mut requests = vec![json!({"id":session,"after":""})];
        requests.extend(others);
        let mut others = self.voice_updates(&requests).await?;
        let item = others.remove(0);
        if let Some(error) = item["error"].as_str() {
            if matches!(self.exists(session).await, Ok(false)) {
                return Ok(None);
            }
            anyhow::bail!("{error}");
        }
        let mut update = serde_json::from_value(item)?;
        let pages = self.history_pages(&mut update).await?;
        Ok(Some(Loaded {
            pages,
            update,
            #[cfg(target_os = "android")]
            others,
            missed,
        }))
    }

    async fn history_pages(&self, update: &mut VoiceUpdate) -> Result<Vec<Page>> {
        let mut pages = history_pages(std::mem::take(&mut update.answers));
        if let Some(page) = pages.last_mut().filter(|p| !p.resume.is_empty()) {
            let requests: Vec<_> = page.resume.iter().map(|id| json!({"id":id})).collect();
            // The button works without titles too.
            let titles: Vec<_> = self
                .voice_updates(&requests)
                .await
                .unwrap_or_default()
                .iter()
                .filter_map(|s| s["title"].as_str())
                .filter(|t| !t.is_empty() && *t != "Voxpane voice question")
                .map(String::from)
                .collect();
            page.html += &resume_button(&titles, page.resume.len());
        }
        ensure!(
            update.busy || !pages.is_empty(),
            "No completed voice answers"
        );
        Ok(pages)
    }
    pub async fn file(&self, session: &str, snapshot: &Snapshot, path: &str) -> Result<Vec<u8>> {
        const INLINE_LIMIT: u64 = 16 * 1024 * 1024;
        let download = self.download(session, snapshot, path).await?;
        ensure!(
            download.size <= INLINE_LIMIT,
            "Resource exceeds 16 MiB. Use a download link."
        );
        let mut data = Vec::with_capacity(download.size as usize);
        download
            .save(&mut data)
            .await
            .with_context(|| format!("Could not load {path}"))?;
        Ok(data)
    }

    // Resolve metadata before opening the picker. No file bytes are requested
    // until the user has selected a destination.
    pub async fn download(
        &self,
        session: &str,
        snapshot: &Snapshot,
        path: &str,
    ) -> Result<Download> {
        ensure!(response::path(path), "Invalid artifact path");
        if let Some(manifest) = &snapshot.manifest {
            // A published manifest is authoritative, including for absent paths.
            let file = manifest
                .files
                .iter()
                .find(|f| f.path == path)
                .context("File not in snapshot")?;
            ensure!(manifest.encoding == "zstd", "Expected Zstd artifact");
            return self.object(path, &manifest.directory, &file.hash, file.size);
        }
        // Older plugins, or an answer that became visible before publication.
        let meta = self
            .rpc(
                "artifact_download",
                json!({
                    "sessionId":session,"messageId":snapshot.message,"path":path
                }),
            )
            .await
            .with_context(|| format!("Could not download {path}"))?;
        let size = meta["size"].as_u64().context("Missing download size")?;
        ensure!(meta["encoding"] == "zstd", "Expected Zstd artifact");
        let directory = meta["directory"]
            .as_str()
            .context("Missing object directory")?;
        let hash = meta["hash"].as_str().context("Missing object hash")?;
        self.object(path, directory, hash, size)
    }

    fn object(&self, path: &str, directory: &str, hash: &str, size: u64) -> Result<Download> {
        ensure!(
            size <= 512 * 1024 * 1024
                && !directory.is_empty()
                && hash.len() == 64
                && hash.bytes().all(|b| b.is_ascii_hexdigit()),
            "Invalid download metadata"
        );
        // Never send credentials to a URL supplied by the plugin.
        let request = self
            .http
            .get(format!("{}/api/fs/read/{}/{hash}", self.server, &hash[..2]))
            .header(header::ACCEPT_ENCODING, "identity")
            .query(&[("location[directory]", directory)]);
        Ok(Download {
            request,
            hash: hash.to_owned(),
            size,
            cache: self.cache.clone().filter(|_| path != "question.wav"),
        })
    }
}

pub struct Download {
    request: RequestBuilder,
    hash: String,
    size: u64,
    cache: Option<cache::Cache>,
}

impl Download {
    pub async fn save(self, file: &mut (impl Write + Send)) -> Result<()> {
        use ring::digest::{Context as Digest, SHA256};
        use zstd::stream::raw::{DParameter, Decoder, Operation};
        let Self {
            request,
            hash,
            size,
            cache,
        } = self;
        let entry = match cache {
            Some(cache) => cache.download(hash.clone(), size).await,
            None => None,
        };
        let mut pending = match entry {
            Some(cache::Entry::Hit(mut source)) => {
                ensure!(
                    std::io::copy(&mut source, file)? == size,
                    "Incomplete cached file"
                );
                file.flush()?;
                return Ok(());
            }
            Some(cache::Entry::Miss(pending)) => Some(pending),
            None => None,
        };
        let idle = Duration::from_secs(60);
        let mut response = tokio::time::timeout(idle, request.send())
            .await??
            .error_for_status()?;
        ensure!(
            response.status() == reqwest::StatusCode::OK,
            "Expected complete file"
        );
        let mut remaining = size;
        let mut digest = Digest::new(&SHA256);
        let mut decoder = Decoder::new()?;
        decoder.set_parameter(DParameter::WindowLogMax(23))?; // 8 MiB
        let mut buffer = vec![0; 128 * 1024];
        let mut complete = false;
        // Bound input even for empty or skippable frames.
        let mut budget = size + size / 64 + 1024 * 1024;
        while let Some(bytes) = tokio::time::timeout(idle, response.chunk()).await?? {
            budget = budget
                .checked_sub(bytes.len() as u64)
                .context("Oversized compressed download")?;
            let mut input = &bytes[..];
            while !input.is_empty() {
                let step = decoder.run_on_buffers(input, &mut buffer)?;
                ensure!(step.bytes_read + step.bytes_written > 0, "Stalled decoder");
                input = &input[step.bytes_read..];
                complete = step.remaining == 0;
                let output = &buffer[..step.bytes_written];
                remaining = remaining
                    .checked_sub(output.len() as u64)
                    .context("Oversized download")?;
                digest.update(output);
                file.write_all(output)?;
                if pending.as_mut().is_some_and(|p| p.write(output).is_err()) {
                    pending = None;
                }
            }
        }
        ensure!(complete, "Incomplete Zstd frame");
        ensure!(remaining == 0, "Incomplete download");
        let actual = cache::hex(digest.finish());
        ensure!(actual == hash, "Download checksum mismatch");
        file.flush()?;
        if let Some(pending) = pending {
            pending.commit();
        }
        Ok(())
    }
}

fn form(session: &str, question: &str) -> Result<String> {
    ensure!(response::id(question, "frm_"), "Invalid question ID");
    Ok(format!("/api/session/{session}/form/{question}"))
}

// Another client may have answered, or the turn may have ended.
async fn settle(request: RequestBuilder) -> Result<()> {
    let response = request.send().await?;
    if !matches!(response.status().as_u16(), 404 | 409) {
        response.error_for_status()?;
    }
    Ok(())
}

fn spoken(multiple: bool) -> Value {
    const NOTE: &str = "The user answered by voice. See their next messages.";
    if multiple {
        json!([NOTE])
    } else {
        json!(NOTE)
    }
}

fn is_voice(info: &Value, session: &str) -> bool {
    info["projectID"]
        .as_str()
        .is_some_and(|id| id.starts_with("scratch-"))
        && info["metadata"]["voxpane"]["voiceSessionID"] == session
        && info["parentID"].is_null()
        && info["fork"].is_null()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_selected_regions_carry_the_marker() {
        let files = json!([
            {"name":"region-1.png","data":"YQ=="},
            {"name":"region-2.png","data":"Yg==","region":true}
        ]);
        let parsed = uploads(files.clone()).unwrap();
        assert_eq!(json!(parsed), files);
    }

    #[test]
    fn progress_follows_the_network_instead_of_its_buffers() {
        // 1 MB at 100 kB/s, while the buffers grow.
        for latest in [100_000, 90_000, 2_000_000] {
            let mut pace = Pace::new(latest);
            let mut last = 0.;
            for tick in 1..=100 {
                let time = f64::from(tick) / 10.;
                let sent = (50_000. + 300_000. * time).min(1_000_000.);
                let arrived = pace.arrived(time, sent as usize, 1_000_000);
                assert!(arrived >= last && arrived <= sent);
                if latest <= 100_000 {
                    assert!(
                        (arrived - 100_000. * time).abs() <= 100_001.,
                        "{time} {arrived}"
                    );
                }
                last = arrived;
            }
        }
        // The connection is down. Wait at what was handed over.
        let mut pace = Pace::new(10_000);
        assert_eq!(pace.arrived(1., 400_000, 1_000_000), 10_000.);
        assert_eq!(pace.arrived(60., 400_000, 1_000_000), 400_000.);
    }

    #[test]
    fn discarded_question_parts_are_not_rescued() {
        let mut takes = Takes::default();
        let outbox = Outbox::default();
        let recording = || Recording::new(vec![1; 512], None, Default::default());
        takes.hold("frm_a", "q0", recording());
        takes.hold("frm_a", "q1", recording());
        takes.discard(&json!({"id":"frm_b","key":"q1"})).unwrap();
        takes.discard(&json!({"id":"frm_a","key":"q0"})).unwrap();
        takes.rescue(&outbox, None);
        let status = outbox.status().unwrap();
        assert_eq!(status.error.as_deref(), Some("Question closed"));
        assert_eq!(status.waiting, 0);

        let outbox = Outbox::default();
        takes.hold("frm_b", "q0", recording());
        takes.discard(&json!({"id":"frm_b","key":"q0"})).unwrap();
        takes.rescue(&outbox, None);
        assert!(outbox.is_empty());
    }

    #[test]
    fn recordings_wait_only_for_questions_with_several_parts() {
        let question = |keys: &[&str]| Question {
            id: "frm_a".into(),
            fields: keys
                .iter()
                .map(|key| json!({"key":key,"text":format!("Ask {key}"),"multiple":*key == "q1"}))
                .collect(),
        };
        let draft = json!({"id":"frm_a","key":"q1"});
        let several = question(&["q0", "q1"]);
        assert!(matches!(
            Question::target(Some(&several), &draft),
            VoiceTarget::Part("frm_a", "q1")
        ));
        assert_eq!(several.text("q1"), Some("Ask q1"));
        assert!(several.spoken("q1").is_array() && several.spoken("q0").is_string());
        let single = question(&["q1"]);
        let VoiceTarget::Reply(reply) = Question::target(Some(&single), &draft) else {
            panic!("Expected an immediate voice reply");
        };
        assert_eq!(reply.id, "frm_a");
        assert_eq!(reply.answer, json!({"q1": spoken(true)}));
        // A new question cannot claim a normal message or an earlier question's reply.
        for open in [None, Some(&single), Some(&several)] {
            assert!(matches!(
                Question::target(open, &Value::Null),
                VoiceTarget::Message
            ));
            for other in [
                json!({"id":"frm_b","key":"q1"}),
                json!({"id":"frm_a","key":"q9"}),
            ] {
                assert!(matches!(
                    Question::target(open, &other),
                    VoiceTarget::Closed
                ));
            }
        }
        assert!(matches!(
            Question::target(None, &draft),
            VoiceTarget::Closed
        ));
    }

    #[tokio::test]
    async fn only_missing_session_metadata_means_deleted() -> Result<()> {
        use std::io::{BufRead, BufReader, Write};
        let server = std::net::TcpListener::bind("127.0.0.1:0")?;
        let api = Client::authenticated(format!("http://{}", server.local_addr()?), "test", true)?;
        let worker = std::thread::spawn(move || {
            for status in [
                "404 Not Found",
                "503 Unavailable",
                "403 Forbidden",
                "200 OK",
            ] {
                let (mut socket, _) = server.accept().unwrap();
                for line in BufReader::new(&socket).lines() {
                    if line.unwrap().is_empty() {
                        break;
                    }
                }
                write!(
                    socket,
                    "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: 2\r\n\r\n{{}}"
                )
                .unwrap();
            }
        });
        assert!(!api.exists("ses_a").await?);
        for _ in 0..3 {
            assert!(api.exists("ses_a").await.is_err());
        }
        worker.join().unwrap();
        Ok(())
    }

    #[tokio::test]
    async fn download_streams_verified_objects_only_after_picking() -> Result<()> {
        use std::io::{BufRead, BufReader, Read};
        let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
        let api =
            Client::authenticated(format!("http://{}", listener.local_addr()?), "test", true)?;
        let data = vec![0xab; 2 * 1024 * 1024 + 1];
        let expected = data.clone();
        let hash = ring::digest::digest(&ring::digest::SHA256, &data)
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        let server = std::thread::spawn(move || -> Result<()> {
            enum Reply {
                Metadata(usize),
                MissingEncoding,
                Original,
                Short,
                Corrupt,
                TruncatedFrame,
            }
            use Reply::*;
            let limit = 512 * 1024 * 1024;
            let size = data.len();
            let replies = [
                Metadata(limit), // picker cancelled
                Metadata(size),
                Original,
                Metadata(size),
                Short,
                Metadata(size),
                Corrupt,
                Metadata(limit + 1),
                Metadata(size),
                TruncatedFrame,
                Metadata(size - 1),
                Original,
                MissingEncoding,
            ];
            for reply in replies {
                let (mut socket, _) = listener.accept()?;
                let mut reader = BufReader::new(&socket);
                let mut lines = reader.by_ref().lines();
                let request = lines.next().unwrap()?;
                let mut len = 0;
                let mut authenticated = false;
                for line in lines {
                    let header = line?.to_ascii_lowercase();
                    if header.is_empty() {
                        break;
                    }
                    if let Some(value) = header.strip_prefix("content-length: ") {
                        len = value.parse()?
                    }
                    authenticated |= header.starts_with("authorization: basic ");
                }
                assert!(authenticated);
                if !matches!(reply, Metadata(_) | MissingEncoding) {
                    assert_eq!(
                        request,
                        format!(
                            "GET /api/fs/read/{}/{hash}?location%5Bdirectory%5D=%2Fobjects+dir HTTP/1.1",
                            &hash[..2]
                        )
                    );
                    let mut payload = data.clone();
                    if matches!(reply, Short) {
                        payload.pop();
                    }
                    if matches!(reply, Corrupt) {
                        payload[0] = 0;
                    }
                    let mut frames = zstd::bulk::compress(&payload[..1_000_000], 3)?;
                    frames.extend(zstd::bulk::compress(&payload[1_000_000..], 3)?);
                    if matches!(reply, TruncatedFrame) {
                        // An unfinished frame after all expected bytes is still invalid.
                        frames.extend_from_slice(&[0x28, 0xb5]);
                    }
                    write!(
                        socket,
                        "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n",
                        frames.len()
                    )?;
                    socket.write_all(&frames)?;
                    continue;
                }
                assert_eq!(request, "POST /api/rpc/voxpane/artifact_download HTTP/1.1");
                let mut body = vec![0; len];
                reader.read_exact(&mut body)?;
                let request: Value = serde_json::from_slice(&body)?;
                assert_eq!(request["input"]["path"], "large.bin");
                let mut meta = json!({"size":size,"hash":hash,"directory":"/objects dir"});
                if let Metadata(n) = reply {
                    meta["size"] = json!(n);
                    meta["encoding"] = json!("zstd");
                }
                let body = json!({"output":meta}).to_string();
                write!(
                    socket,
                    "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}",
                    body.len(),
                    body
                )?;
            }
            Ok(())
        });
        let snapshot = Snapshot {
            message: "msg_a".into(),
            manifest: None,
        };
        let download = || api.download("ses_a", &snapshot, "large.bin");
        drop(download().await?);
        let mut out = Vec::new();
        download().await?.save(&mut out).await?;
        assert_eq!(out, expected);
        for error in ["Incomplete download", "Download checksum mismatch"] {
            assert_eq!(
                download()
                    .await?
                    .save(&mut std::io::sink())
                    .await
                    .unwrap_err()
                    .to_string(),
                error
            );
        }
        assert!(download().await.is_err());
        for error in ["Incomplete Zstd frame", "Oversized download"] {
            let mut out = Vec::new();
            let err = download().await?.save(&mut out).await.unwrap_err();
            assert_eq!(err.to_string(), error);
            if error == "Oversized download" {
                assert!(out.len() < expected.len());
            }
        }
        assert!(download().await.is_err());
        server.join().unwrap()
    }
    #[test]
    fn history_ownership() {
        let mut info =
            json!({"projectID":"scratch-1","metadata":{"voxpane":{"voiceSessionID":"ses_a"}}});
        assert!(is_voice(&info, "ses_a"));
        assert!(!is_voice(&info, "ses_b"));
        info["parentID"] = Value::Null;
        info["fork"] = Value::Null;
        assert!(is_voice(&info, "ses_a"));
        info["fork"] = json!({});
        assert!(!is_voice(&info, "ses_a"));
    }
}
