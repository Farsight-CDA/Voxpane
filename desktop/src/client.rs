use crate::{
    cache,
    conversation::{Loads, Missed},
    outbox::{online, refused, Host, Outbox, Recording, Stalled},
    response,
    transfer::{self, Content},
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
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tauri::Url;
use zeroize::Zeroizing;

pub mod startup;

#[derive(Clone)]
pub struct Upload {
    pub local_id: u64,
    name: String,
    region: bool,
    pub content: Arc<Content>,
}

pub fn uploads(value: Value) -> Result<Vec<Upload>> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Selected {
        #[serde(default)]
        local_id: u64,
        name: String,
        data: String,
        #[serde(default)]
        region: bool,
    }
    let files: Vec<Selected> = serde_json::from_value(value)?;
    ensure!(files.len() <= 16, "Select up to 16 files");
    let mut total = 0;
    files
        .into_iter()
        .map(|file| {
            ensure!(!file.name.is_empty(), "Missing file name");
            let bytes = STANDARD.decode(file.data).context("Invalid file data")?;
            total += bytes.len();
            ensure!(total <= 64 * 1024 * 1024, "Attachments exceed 64 MiB");
            Ok(Upload {
                local_id: file.local_id,
                name: file.name,
                region: file.region,
                content: Arc::new(bytes.into()),
            })
        })
        .collect()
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
// Repeating a part is cheap. Replace a dead connection soon.
const PART_STALL: Duration = Duration::from_secs(30);

#[derive(Clone)]
pub struct Client {
    http: reqwest::Client,
    server: String,
    pub cache: Option<cache::Cache>,
    // Bytes per second of the latest upload.
    speed: Arc<AtomicUsize>,
    // The server folder for parts of an upload. Older plugins only take whole messages.
    uploads: Arc<Mutex<Option<String>>>,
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
    pub audio: bool,
}

#[derive(Clone, Default, Deserialize)]
pub struct Catalog {
    pub models: Vec<Model>,
    // Latest first, each with its reasoning level.
    pub recent: Vec<String>,
    #[serde(default)]
    uploads: Option<String>,
}

impl Catalog {
    // Without a choice, the audio model used last listens. Low reasoning keeps the transcription fast.
    pub fn listener(&self, saved: &str) -> String {
        if !saved.is_empty() {
            return saved.to_owned();
        }
        let audio = |choice: &String| self.models.iter().find(|m| m.audio && m.supports(choice));
        let last = self.recent.iter().find_map(audio);
        let Some(model) = last.or_else(|| self.models.iter().find(|m| m.audio)) else {
            return String::new();
        };
        let low = format!("{}#low", model.id);
        if model.supports(&low) {
            low
        } else {
            model.id.clone()
        }
    }

    // Check before the user speaks. The plugin decides whether a recording needs the listening model.
    pub fn check(&self, choice: &str, saved: &str) -> Result<()> {
        let model = self.models.iter().find(|m| m.supports(choice));
        if model.context("Select an available model")?.audio {
            return Ok(());
        }
        let listener = self.listener(saved);
        ensure!(
            self.models.iter().any(|m| m.audio && m.supports(&listener)),
            "Choose an available listening model in the model picker"
        );
        Ok(())
    }
}

#[test]
fn listener_selection() {
    let model = |id: &str, audio| Model {
        id: id.into(),
        name: id.into(),
        audio,
        variants: vec!["low".into()],
    };
    let mut catalog = Catalog {
        models: vec![
            model("text", false),
            model("voice", true),
            model("last", true),
        ],
        recent: vec![],
        uploads: None,
    };
    assert!(catalog.check("voice", "missing").is_ok());
    assert_eq!(catalog.listener(""), "voice#low");
    catalog.recent = ["text", "last", "voice"].map(String::from).into();
    assert_eq!(catalog.listener(""), "last#low");
    catalog.models[2].variants.clear();
    assert_eq!(catalog.listener(""), "last");
    assert_eq!(catalog.listener("voice#low"), "voice#low");
    for (saved, usable) in [
        ("", true),
        ("voice#low", true),
        ("missing", false),
        ("voice#bad", false),
        ("text", false),
    ] {
        assert_eq!(catalog.check("text", saved).is_ok(), usable, "{saved}");
    }
    catalog.models.truncate(1);
    assert!(catalog.check("text", "").is_err());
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
    // Names cached resources on Android.
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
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
    #[serde(rename = "progressText")]
    pub progress_text: Option<String>,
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
    // Failed turns have no page when the conversation is opened again.
    assert!(load(&[""]).is_empty());
    assert_eq!(load(&[view, ""]).len(), 1);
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
            uploads: Default::default(),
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
            uploads: Default::default(),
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
    async fn rpc(&self, name: &str, input: impl Serialize) -> Result<Value> {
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
                "{}/api/event?types=session.renamed&types=session.model.selected&types=session.status&types=session.idle&types=session.step.streamed&types=experimental.job.updated&types=session.execution.succeeded&types=session.execution.failed&types=session.execution.interrupted&types=form.created&types=form.replied&types=form.cancelled",
                self.server
            ))
            .send()
            .await?
            .error_for_status()?)
    }
    pub async fn models(&self) -> Result<Catalog> {
        let mut catalog: Catalog = serde_json::from_value(self.rpc("models", json!({})).await?)?;
        ensure!(
            catalog.models.iter().any(|m| m.audio),
            "No audio models available"
        );
        *self.uploads.lock().unwrap() = catalog.uploads.take();
        catalog.models.sort_by(|a, b| {
            (!a.audio, a.id.split('/').next(), &a.name).cmp(&(
                !b.audio,
                b.id.split('/').next(),
                &b.name,
            ))
        });
        Ok(catalog)
    }
    // Other clients may have used different models since connecting.
    pub async fn recent_models(&self) -> Result<Value> {
        let mut recent = self.models().await?.recent;
        recent.truncate(4);
        Ok(json!(recent))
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
    pub async fn interrupt(&self, session: &str) -> Result<bool> {
        #[derive(Deserialize)]
        struct Reply {
            interrupted: bool,
        }
        let reply = self
            .post(&format!("/api/session/{session}/interrupt?resume=false"))
            .send()
            .await?
            .error_for_status()?
            .json::<Reply>()
            .await?;
        Ok(reply.interrupted)
    }
    // Recordings have no length limit. Give up only when nothing moves anymore.
    async fn upload(
        &self,
        request: RequestBuilder,
        body: Arc<[u8]>,
        patience: Duration,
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
        let request = request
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
                    progress(arrived / total as f64);
                    let patience = if seen == total { patience } else { patience.min(STALL) };
                    if moved.elapsed() >= patience {
                        return Err(Stalled.into());
                    }
                }
            }
        };
        if response.status().is_success() && total >= transfer::SMALLEST {
            let speed = total as f64 / start.elapsed().as_secs_f64();
            self.speed.store(speed as usize, Ordering::Relaxed);
        }
        Ok(response)
    }

    // Upload what the server does not have yet. Every confirmed part survives a lost connection.
    async fn upload_parts(
        &self,
        folder: &str,
        contents: &[&Content],
        progress: &(dyn Fn(f64) + Sync),
    ) -> Result<()> {
        let total: usize = contents.iter().map(|c| c.bytes.len()).sum();
        let mut done: usize = contents.iter().map(|c| c.uploaded()).sum();
        let mut size = transfer::Size::default();
        for content in contents {
            while let Some(part) = content.next(size.get()) {
                let request = self
                    .http
                    .post(format!("{}/api/experimental/fs/write", self.server))
                    .query(&[("path", format!("{folder}/{}", part.hash))])
                    .header(header::CONTENT_TYPE, "application/octet-stream");
                let body = content.bytes[part.range.clone()].into();
                let length = part.range.len();
                let start = Instant::now();
                let response = self
                    .upload(request, body, PART_STALL, &|p| {
                        progress((done as f64 + p * length as f64) / total as f64);
                    })
                    .await?
                    .error_for_status()?;
                ensure!(response.status().is_success(), "Unexpected upload response");
                size.measured(length, start.elapsed());
                content.arrived(&part);
                done += length;
            }
        }
        Ok(())
    }

    pub async fn send(
        &self,
        session: &str,
        recording: &Recording,
        question: Option<&str>,
        progress: &(dyn Fn(f64) + Sync),
    ) -> Result<()> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct VoiceSend<'a> {
            session_id: &'a str,
            id: &'a str,
            ogg: Data,
            listener: &'a str,
            #[serde(skip_serializing_if = "Option::is_none")]
            question: Option<&'a str>,
            files: Vec<VoiceFile<'a>>,
        }
        #[derive(Serialize)]
        struct VoiceFile<'a> {
            name: &'a str,
            data: Data,
            #[serde(skip_serializing_if = "std::ops::Not::not")]
            region: bool,
        }
        #[derive(Serialize)]
        #[serde(untagged)]
        enum Data {
            Base64(String),
            Parts(Vec<String>),
        }
        let files = &recording.files;
        let contents: Vec<_> = recording.contents().collect();
        // The server still has to store it.
        let progress = |p: f64| progress(p * 0.98);
        let mut folder = self.uploads.lock().unwrap().clone();
        let mut rounds = 0;
        let result = loop {
            if let Some(path) = &folder {
                match self.upload_parts(path, &contents, &progress).await {
                    Err(e) if refused(&e) => {
                        // The file API is experimental. Send everything along until reconnecting.
                        *self.uploads.lock().unwrap() = None;
                        folder = None;
                    }
                    result => result?,
                }
            }
            let data = |content: &Content| match folder {
                Some(_) => Data::Parts(content.hashes()),
                None => Data::Base64(STANDARD.encode(&content.bytes)),
            };
            let input = VoiceSend {
                session_id: session,
                id: &recording.id,
                ogg: data(&recording.ogg),
                listener: &recording.listener,
                question,
                files: files
                    .iter()
                    .map(|file| VoiceFile {
                        name: &file.name,
                        data: data(&file.content),
                        region: file.region,
                    })
                    .collect(),
            };
            let body: Arc<[u8]> = serde_json::to_vec(&Request { input })?.into();
            let response = if folder.is_some() {
                self.voice_send(body, STALL, &|_| {}).await?
            } else {
                self.voice_send(body, 3 * STALL, &progress).await?
            };
            let result = match tokio::time::timeout(STALL, response.json::<Value>()).await {
                Ok(Ok(result)) => result,
                // Without parts, the status alone confirms the delivery.
                _ if folder.is_none() => return Ok(()),
                Ok(Err(e)) => return Err(e.into()),
                Err(_) => return Err(Stalled.into()),
            };
            let missing = &result["output"]["missing"];
            if missing.is_null() {
                break result;
            }
            // The server removes old parts, for example of a recording that waited for a day.
            let missing: Vec<String> = serde_json::from_value(missing.clone())?;
            for content in &contents {
                content.missing(&missing);
            }
            rounds += 1;
            if rounds == 2 {
                folder = None;
            }
            ensure!(rounds < 3, "Unexpected upload response");
        };
        // The recording is never cached. Only read the upload metadata for attachments.
        let Some(cache) = self.cache.clone().filter(|_| !files.is_empty()) else {
            return Ok(());
        };
        let files = files.clone();
        let _ = tokio::task::spawn_blocking(move || {
            if let Some(entries) = result["output"]["attachments"].as_array() {
                for (file, entry) in files.iter().zip(entries) {
                    if let Some(hash) = entry["hash"].as_str() {
                        let _ = cache.upload(hash, &file.content.bytes);
                    }
                }
            }
        })
        .await;
        Ok(())
    }

    // A newly loaded location can accept requests before its RPCs are registered.
    // Replay the exact same message ID, even if the previous admission succeeded.
    async fn voice_send(
        &self,
        body: Arc<[u8]>,
        patience: Duration,
        progress: &(dyn Fn(f64) + Sync),
    ) -> Result<reqwest::Response> {
        let mut attempt = 0;
        loop {
            let request = self
                .http
                .post(format!("{}/api/rpc/voxpane/voice_send", self.server))
                .header(header::CONTENT_TYPE, "application/json");
            let response = self
                .upload(request, body.clone(), patience, progress)
                .await?;
            let Err(error) = response.error_for_status_ref() else {
                ensure!(response.status().is_success(), "Unexpected upload response");
                return Ok(response);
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
        }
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
    // The first update holds the whole conversation. None means that it was deleted.
    pub async fn load(&self, session: &str, others: Vec<Value>) -> Result<Option<Loaded>> {
        let missed = self.loads.begin(session);
        let mut requests = vec![json!({"id":session,"after":""})];
        requests.extend(others);
        let mut others = self.voice_updates(&requests).await?;
        let item = others.remove(0);
        if item["deleted"] == true {
            return Ok(None);
        }
        if let Some(error) = item["error"].as_str() {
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
    pub async fn file(&self, snapshot: &Snapshot, path: &str) -> Result<Vec<u8>> {
        const INLINE_LIMIT: u64 = 16 * 1024 * 1024;
        let download = self.download(snapshot, path)?;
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

    // Check metadata before opening the picker. No file bytes are requested
    // until the user has selected a destination.
    pub fn download(&self, snapshot: &Snapshot, path: &str) -> Result<Download> {
        ensure!(response::path(path), "Invalid artifact path");
        let manifest = snapshot.manifest.as_ref().context("Answer has no files")?;
        let Artifact { hash, size, .. } = manifest
            .files
            .iter()
            .find(|f| f.path == path)
            .context("File not in snapshot")?;
        let (directory, size) = (&manifest.directory, *size);
        ensure!(manifest.encoding == "zstd", "Expected Zstd artifact");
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
            cache: self
                .cache
                .clone()
                .filter(|_| !matches!(path, "question.wav" | "question.ogg")),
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_selected_regions_carry_the_marker() {
        let files = json!([
            {"name":"region-1.png","data":"YQ=="},
            {"name":"region-2.png","data":"Yg==","region":true}
        ]);
        let parsed = uploads(files).unwrap();
        let regions: Vec<_> = parsed.iter().map(|f| f.region).collect();
        assert_eq!(regions, [false, true]);
        assert_eq!(parsed[1].content.bytes, b"b");
        assert!(uploads(json!([{"name":"a","data":"YQ="}])).is_err());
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
        let recording = || Recording::new(b"OggS".to_vec(), String::new(), Default::default());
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
    async fn stop_does_not_resume_pending_input_and_reports_an_idle_session() -> Result<()> {
        use std::io::{BufRead, BufReader};
        let server = std::net::TcpListener::bind("127.0.0.1:0")?;
        let api = Client::authenticated(format!("http://{}", server.local_addr()?), "test", true)?;
        let worker = std::thread::spawn(move || -> Result<()> {
            for interrupted in [true, false] {
                let (mut socket, _) = server.accept()?;
                let mut lines = BufReader::new(&socket).lines();
                assert_eq!(
                    lines.next().unwrap()?,
                    "POST /api/session/ses_a/interrupt?resume=false HTTP/1.1"
                );
                for line in lines {
                    if line?.is_empty() {
                        break;
                    }
                }
                let body = json!({ "interrupted": interrupted }).to_string();
                write!(
                    socket,
                    "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                )?;
            }
            Ok(())
        });
        assert!(api.interrupt("ses_a").await?);
        assert!(!api.interrupt("ses_a").await?);
        worker.join().unwrap()
    }

    #[tokio::test]
    async fn only_the_plugin_reports_a_conversation_as_deleted() -> Result<()> {
        use std::io::{BufRead, BufReader, Read, Write};
        let server = std::net::TcpListener::bind("127.0.0.1:0")?;
        let api = Client::authenticated(format!("http://{}", server.local_addr()?), "test", true)?;
        let worker = std::thread::spawn(move || {
            for item in [
                json!({"id":"ses_a","error":"Session not found: ses_a","deleted":true}),
                json!({"id":"ses_a","error":"Session unavailable."}),
            ] {
                let (mut socket, _) = server.accept().unwrap();
                let mut reader = BufReader::new(&socket);
                let mut length = 0;
                for line in reader.by_ref().lines() {
                    let line = line.unwrap().to_ascii_lowercase();
                    if line.is_empty() {
                        break;
                    }
                    if let Some(value) = line.strip_prefix("content-length: ") {
                        length = value.parse().unwrap();
                    }
                }
                reader.read_exact(&mut vec![0; length]).unwrap();
                let body = json!({"output":{"sessions":[item]}}).to_string();
                write!(
                    socket,
                    "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
            }
        });
        assert!(api.load("ses_a", vec![]).await?.is_none());
        let error = api.load("ses_a", vec![]).await.err().unwrap();
        assert_eq!(error.to_string(), "Session unavailable.");
        worker.join().unwrap();
        Ok(())
    }

    #[tokio::test]
    async fn download_streams_verified_objects_only_after_picking() -> Result<()> {
        use std::io::{BufRead, BufReader};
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
        let digest = hash.clone();
        let server = std::thread::spawn(move || -> Result<()> {
            enum Reply {
                Original,
                Short,
                Corrupt,
                TruncatedFrame,
            }
            use Reply::*;
            for reply in [Original, Short, Corrupt, TruncatedFrame, Original] {
                let (mut socket, _) = listener.accept()?;
                let mut lines = BufReader::new(&socket).lines();
                assert_eq!(
                    lines.next().unwrap()?,
                    format!(
                        "GET /api/fs/read/{}/{digest}?location%5Bdirectory%5D=%2Fobjects+dir HTTP/1.1",
                        &digest[..2]
                    )
                );
                let mut authenticated = false;
                for line in lines {
                    let header = line?.to_ascii_lowercase();
                    if header.is_empty() {
                        break;
                    }
                    authenticated |= header.starts_with("authorization: basic ");
                }
                assert!(authenticated);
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
            }
            Ok(())
        });
        let snapshot = |size: usize, encoding: &str| Snapshot {
            message: "msg_a".into(),
            manifest: Some(Arc::new(Manifest {
                directory: "/objects dir".into(),
                encoding: encoding.into(),
                files: vec![Artifact {
                    path: "large.bin".into(),
                    hash: hash.clone(),
                    size: size as u64,
                }],
            })),
        };
        let size = expected.len();
        let download = |size| api.download(&snapshot(size, "zstd"), "large.bin");
        // Nothing is requested until the user has picked a destination.
        let limit = 512 * 1024 * 1024;
        drop(download(limit)?);
        assert!(download(limit + 1).is_err());
        for (snapshot, path) in [
            (snapshot(size, "gzip"), "large.bin"),
            (snapshot(size, "zstd"), "missing.bin"),
            (snapshot(size, "zstd"), "../large.bin"),
            (Snapshot::default(), "large.bin"),
        ] {
            assert!(api.download(&snapshot, path).is_err());
        }
        let mut out = Vec::new();
        download(size)?.save(&mut out).await?;
        assert_eq!(out, expected);
        for (size, error) in [
            (size, "Incomplete download"),
            (size, "Download checksum mismatch"),
            (size, "Incomplete Zstd frame"),
            (size - 1, "Oversized download"),
        ] {
            let mut out = Vec::new();
            let result = download(size)?.save(&mut out).await;
            assert_eq!(result.unwrap_err().to_string(), error);
            assert!(out.len() <= size);
        }
        server.join().unwrap()
    }
}
