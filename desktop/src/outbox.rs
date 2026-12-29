//! Recordings on their way to OpenCode. Desktop and Android share this queue.
//! A recording leaves it only when it was delivered or the user discards it.
use crate::client::{Client, Upload, VoiceReply};
use crate::conversation::reconnect_delay;
use crate::transfer::Content;
use anyhow::{Context, Result};
use serde::Serialize;
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex, MutexGuard},
};

pub struct Recording {
    // OpenCode accepts each message ID once, so sending again cannot duplicate a prompt.
    pub id: String,
    pub ogg: Content,
    // Transcribes the recording for models without audio input.
    pub listener: String,
    pub files: Arc<Vec<Upload>>,
    // A model to select before delivery.
    pub model: Option<String>,
    // The single question this recording answers, fixed across retries.
    pub reply: Option<VoiceReply>,
}

impl Recording {
    pub fn new(ogg: Vec<u8>, listener: String, files: Arc<Vec<Upload>>) -> Self {
        Self {
            id: format!("msg_{}", uuid::Uuid::new_v4()),
            ogg: ogg.into(),
            listener,
            files,
            model: None,
            reply: None,
        }
    }

    pub fn contents(&self) -> impl Iterator<Item = &Content> {
        std::iter::once(&self.ogg).chain(self.files.iter().map(|file| &*file.content))
    }

    fn uploaded(&self) -> usize {
        self.contents().map(Content::uploaded).sum()
    }
}

pub enum Event {
    Attachments(u64),
    // The upload moved, stopped or finished.
    Changed,
    Created,
    Delivered(Option<String>),
    Failed,
}

pub trait Host: Send + Sync + 'static {
    fn client(&self) -> Option<Client>;
    // Never called while the outbox is locked.
    fn event(&self, event: Event);
}

#[derive(Debug)]
struct Offline;
impl std::fmt::Display for Offline {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("No connection")
    }
}
impl std::error::Error for Offline {}

#[derive(Debug)]
pub struct Stalled;
impl std::fmt::Display for Stalled {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("The connection stalled")
    }
}
impl std::error::Error for Stalled {}

pub fn online(host: &dyn Host) -> Result<Client> {
    host.client().context(Offline)
}

#[derive(Serialize)]
pub struct Status {
    // From 0 to 1, which means that OpenCode has the recording.
    pub progress: f64,
    pub waiting: usize,
    pub error: Option<String>,
}

struct Pending {
    recording: Arc<Recording>,
    // Only an explicit retry can release this recording, even if it is behind another.
    error: Option<String>,
}

#[derive(Default)]
struct Queue {
    session: Option<String>,
    // For creating the session with its first recording.
    model: String,
    items: VecDeque<Pending>,
    progress: f64,
    // Part of an answer to a question. The question itself keeps the recording.
    answer: Option<Arc<Recording>>,
    task: Option<tauri::async_runtime::JoinHandle<()>>,
    // Changes made by a task that was stopped are ignored.
    run: u64,
    delivered: u64,
}

impl Queue {
    fn error(&self) -> Option<&String> {
        self.items.front()?.error.as_ref()
    }
}

#[derive(Clone, Default)]
pub struct Outbox(Arc<Mutex<Queue>>);

impl Outbox {
    pub fn new(session: Option<String>, model: String) -> Self {
        Self(Arc::new(Mutex::new(Queue {
            session,
            model,
            ..Default::default()
        })))
    }

    fn lock(&self) -> MutexGuard<'_, Queue> {
        self.0.lock().unwrap()
    }

    pub fn session(&self) -> Option<String> {
        self.lock().session.clone()
    }

    pub fn set_model(&self, model: &str) {
        self.lock().model = model.into();
    }

    pub fn is_empty(&self) -> bool {
        let q = self.lock();
        q.items.is_empty() && q.answer.is_none()
    }

    #[cfg(any(test, not(target_os = "android")))]
    pub fn failed(&self) -> bool {
        self.lock().error().is_some()
    }

    #[cfg(not(target_os = "android"))]
    pub fn sending(&self) -> bool {
        self.lock().task.is_some()
    }

    // A conversation read before the latest delivery does not know about it yet.
    pub fn delivered(&self) -> u64 {
        self.lock().delivered
    }

    pub fn status(&self) -> Option<Status> {
        let q = self.lock();
        if q.answer.is_none() && q.items.is_empty() {
            return None;
        }
        Some(Status {
            progress: q.progress,
            waiting: q.items.len().saturating_sub(1),
            error: q.error().cloned(),
        })
    }

    pub fn push(&self, recording: Recording, host: Arc<dyn Host>) {
        self.lock().items.push_back(Pending {
            recording: Arc::new(recording),
            error: None,
        });
        self.start(host.clone());
        host.event(Event::Changed);
    }

    // Keep a recording until the user decides whether to send it.
    pub fn hold(&self, recording: impl Into<Arc<Recording>>, reason: &str) {
        self.lock().items.push_back(Pending {
            recording: recording.into(),
            error: Some(reason.into()),
        });
    }

    pub fn retry(&self, host: Arc<dyn Host>) {
        if let Some(item) = self.lock().items.front_mut() {
            item.error = None;
        }
        self.start(host.clone());
        host.event(Event::Changed);
    }

    pub fn discard(&self, host: Arc<dyn Host>) {
        {
            let mut q = self.lock();
            if q.error().is_none() {
                return;
            }
            q.items.pop_front();
            q.progress = 0.;
        }
        self.start(host.clone());
        host.event(Event::Changed);
    }

    pub fn stop(&self) {
        let mut q = self.lock();
        if let Some(task) = q.task.take() {
            task.abort();
            q.run += 1;
            if let Some(item) = q.items.front_mut() {
                item.error.get_or_insert_with(|| "Stopped".into());
            }
        }
    }

    pub fn clear(&self) {
        self.stop();
        self.lock().items.clear();
    }

    fn start(&self, host: Arc<dyn Host>) {
        let mut q = self.lock();
        if q.task.is_some() || q.items.is_empty() || q.error().is_some() {
            return;
        }
        q.run += 1;
        q.task = Some(tauri::async_runtime::spawn(
            self.clone().send_all(q.run, host),
        ));
    }

    async fn send_all(self, run: u64, host: Arc<dyn Host>) {
        loop {
            let item = {
                let mut q = self.lock();
                if q.run != run {
                    return;
                }
                q.progress = 0.;
                let Some(item) = q.items.front() else {
                    q.task = None;
                    return;
                };
                if item.error.is_some() {
                    q.task = None;
                    drop(q);
                    host.event(Event::Failed);
                    return;
                }
                item.recording.clone()
            };
            let mut attempt = 0;
            let mut uploaded = item.uploaded();
            let result = loop {
                let result = self.deliver(&*host, &item).await;
                // On a poor connection, every part that arrived is worth another try.
                if item.uploaded() > uploaded {
                    attempt = 0;
                }
                uploaded = item.uploaded();
                match result {
                    Err(e) if attempt < 3 && unreachable(&e) => {
                        tokio::time::sleep(reconnect_delay(attempt)).await;
                        attempt += 1;
                    }
                    result => break result,
                }
            };
            if result.is_ok() {
                self.progress(&*host)(1.);
            }
            let event = {
                let mut q = self.lock();
                if q.run != run {
                    return;
                }
                if let Err(e) = result {
                    q.items.front_mut().unwrap().error = Some(describe(&e));
                    q.task = None;
                    Event::Failed
                } else {
                    q.items.pop_front();
                    q.progress = 0.;
                    q.delivered += 1;
                    Event::Delivered(item.reply.as_ref().map(|reply| reply.id.clone()))
                }
            };
            let failed = matches!(event, Event::Failed);
            host.event(event);
            if failed {
                return;
            }
        }
    }

    async fn deliver(&self, host: &dyn Host, item: &Recording) -> Result<()> {
        let api = online(host)?;
        let (session, model) = {
            let q = self.lock();
            (q.session.clone(), q.model.clone())
        };
        let session = match session {
            Some(id) => id,
            None => {
                let id = api.create(&model).await?;
                self.lock().session = Some(id.clone());
                host.event(Event::Created);
                id
            }
        };
        if let Some(model) = &item.model {
            api.set_model(&session, model).await?;
        }
        api.send(&session, item, None, &self.progress(host)).await?;
        if let Some(reply) = &item.reply {
            api.reply(&session, &reply.id, &reply.answer).await?;
        }
        Ok(())
    }

    fn progress<'a>(&'a self, host: &'a dyn Host) -> impl Fn(f64) + Sync + 'a {
        move |progress| {
            self.lock().progress = progress;
            host.event(Event::Changed);
        }
    }

    // Show a recording that answers one part of a question while it is sent.
    pub async fn answer(
        &self,
        host: &dyn Host,
        session: &str,
        item: &Arc<Recording>,
        question: Option<&str>,
    ) -> Result<()> {
        struct Shown<'a>(&'a Outbox);
        impl Drop for Shown<'_> {
            fn drop(&mut self) {
                self.0.lock().answer = None;
            }
        }
        let api = online(host)?;
        {
            let mut q = self.lock();
            q.answer = Some(item.clone());
            q.progress = 0.;
        }
        let shown = Shown(self);
        let progress = self.progress(host);
        let result = api.send(session, item, question, &progress).await;
        if result.is_ok() {
            progress(1.);
        }
        drop(shown);
        host.event(Event::Changed);
        result
    }
}

fn http(error: &anyhow::Error) -> Option<&reqwest::Error> {
    error.chain().find_map(|e| e.downcast_ref())
}

fn unreachable(error: &anyhow::Error) -> bool {
    match http(error) {
        Some(e) => e.status().is_none_or(|s| matches!(s.as_u16(), 502..=504)),
        None => error.is::<Offline>() || error.is::<Stalled>(),
    }
}

// The server answered, but does not take the request.
pub fn refused(error: &anyhow::Error) -> bool {
    let status = http(error).and_then(reqwest::Error::status);
    status.is_some_and(|s| !matches!(s.as_u16(), 401 | 403 | 502..=504))
}

// HTTP errors name the full URL, which says nothing to the user.
pub fn describe(error: &anyhow::Error) -> String {
    match http(error) {
        Some(e) => match e.status() {
            Some(status) => format!("OpenCode error {}", status.as_u16()),
            None => Offline.to_string(),
        },
        None => format!("{error:#}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::recording::{encode, Quality};
    use serde_json::{json, Value};
    use std::{
        io::{BufRead, BufReader, Read, Write},
        net::{TcpListener, TcpStream},
        sync::mpsc,
        time::Duration,
    };

    struct Screen {
        api: Client,
        outbox: Outbox,
        events: Mutex<mpsc::Sender<&'static str>>,
        progress: Mutex<Vec<f64>>,
    }

    impl Host for Screen {
        fn client(&self) -> Option<Client> {
            Some(self.api.clone())
        }
        fn event(&self, event: Event) {
            let name = match event {
                Event::Attachments(_) => "attachments",
                Event::Changed => {
                    let progress = self.outbox.status().map_or(0., |s| s.progress);
                    return self.progress.lock().unwrap().push(progress);
                }
                Event::Created => "created",
                Event::Delivered(None) => "delivered",
                Event::Delivered(Some(_)) => "answered",
                Event::Failed => "failed",
            };
            self.events.lock().unwrap().send(name).unwrap();
        }
    }

    fn request(socket: &TcpStream) -> (String, Value) {
        let (path, body) = raw_request(socket);
        (path, serde_json::from_slice(&body).unwrap_or_default())
    }

    fn raw_request(socket: &TcpStream) -> (String, Vec<u8>) {
        let mut reader = BufReader::new(socket);
        let mut lines = reader.by_ref().lines().map(Result::unwrap);
        let path = lines.next().unwrap();
        let length = lines
            .by_ref()
            .take_while(|line| !line.is_empty())
            .filter_map(|line| {
                line.to_lowercase()
                    .strip_prefix("content-length: ")?
                    .parse()
                    .ok()
            })
            .last();
        let mut body = vec![0; length.unwrap_or(0)];
        reader.read_exact(&mut body).unwrap();
        (path, body)
    }

    fn respond(mut socket: TcpStream, status: u16, body: &str) {
        let length = body.len();
        write!(
            socket,
            "HTTP/1.1 {status} X\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n{body}"
        )
        .unwrap();
    }

    fn recording_id(socket: &TcpStream) -> Value {
        let (path, body) = request(socket);
        assert_eq!(path, "POST /api/rpc/voxpane/voice_send HTTP/1.1");
        let input = &body["input"];
        assert_eq!(input["sessionId"], "ses_a");
        assert_eq!(input["files"], json!([]));
        assert!(input.get("wav").is_none());
        assert!(input["ogg"].as_str().unwrap().starts_with("T2dnUw"));
        input["id"].clone()
    }

    #[tokio::test]
    async fn only_an_unavailable_rpc_retries_the_same_upload() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let server = format!("http://{}", listener.local_addr().unwrap());
        let api = Client::authenticated(server, "test", true).unwrap();
        let take = Recording::new(b"OggS".to_vec(), "test/audio".into(), Default::default());
        let expected = json!({"input": {
            "sessionId": "ses_a", "id": take.id, "ogg": "T2dnUw==", "files": [],
            "listener": "test/audio", "question": "Continue?"
        }});
        let worker = std::thread::spawn(move || {
            for kind in [Some("rpc.unavailable"), None, Some("rpc.invalid_input")] {
                let (socket, _) = listener.accept().unwrap();
                let (path, body) = request(&socket);
                assert_eq!(path, "POST /api/rpc/voxpane/voice_send HTTP/1.1");
                assert_eq!(body, expected);
                if let Some(kind) = kind {
                    let error = json!({"_tag":"RpcError","type":kind});
                    respond(socket, 400, &error.to_string());
                } else {
                    respond(socket, 200, "{}");
                }
            }
        });
        let send = || api.send("ses_a", &take, Some("Continue?"), &|_| {});
        send().await.unwrap();
        let error = send().await.unwrap_err();
        assert_eq!(describe(&error), "OpenCode error 400");
        worker.join().unwrap();
    }

    async fn part_client(listener: &TcpListener) -> Client {
        let server = format!("http://{}", listener.local_addr().unwrap());
        let api = Client::authenticated(server, "test", true).unwrap();
        let listener = listener.try_clone().unwrap();
        let worker = std::thread::spawn(move || {
            let models = json!({"output":{"recent":[],"uploads":"/up load","models":[
                {"id":"test/audio","name":"Test","variants":[],"audio":true}
            ]}});
            let (socket, _) = listener.accept().unwrap();
            request(&socket);
            respond(socket, 200, &models.to_string());
        });
        api.models().await.unwrap();
        worker.join().unwrap();
        api
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_lost_connection_only_repeats_the_part_on_its_way() {
        use crate::cache::hex;
        use ring::digest::{digest, SHA256};
        use std::collections::HashMap;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let api = part_client(&listener).await;
        // Different bytes everywhere, so that every part has its own hash.
        let ogg: Vec<u8> = (0..30_000u32).flat_map(u32::to_le_bytes).collect();
        let mut recording = Recording::new(ogg.clone(), String::new(), Default::default());
        let files = json!([{"name":"a","data":"YWJj"},{"name":"empty","data":""}]);
        recording.files = crate::client::uploads(files).unwrap().into();
        let worker = std::thread::spawn(move || {
            let (mut parts, mut repeated) = (HashMap::new(), 0);
            let (mut writes, mut sends) = (0, 0);
            loop {
                let (socket, _) = listener.accept().unwrap();
                let (path, body) = raw_request(&socket);
                if path.starts_with("POST /api/experimental/fs/write") {
                    let hash = hex(digest(&SHA256, &body));
                    assert!(
                        path.contains(&format!("?path=%2Fup+load%2F{hash} ")),
                        "{path}"
                    );
                    writes += 1;
                    // Lose far more connections than an upload without progress may.
                    if writes % 2 == 0 && writes < 12 {
                        continue;
                    }
                    repeated += usize::from(parts.insert(hash, body).is_some());
                    respond(socket, 200, "{}");
                    continue;
                }
                assert!(path.starts_with("POST /api/rpc/voxpane/voice_send"));
                assert!(body.len() < 2000);
                let body: Value = serde_json::from_slice(&body).unwrap();
                let input = &body["input"];
                let hashes =
                    |data: &Value| -> Vec<String> { serde_json::from_value(data.clone()).unwrap() };
                let first = hashes(&input["ogg"]).remove(0);
                sends += 1;
                if sends == 1 {
                    // The server has removed a part meanwhile.
                    parts.remove(&first).unwrap();
                    let missing = json!({"output":{"missing":[first]}});
                    respond(socket, 200, &missing.to_string());
                    continue;
                }
                let join = |data| -> Vec<u8> {
                    hashes(data).iter().flat_map(|h| parts[h].clone()).collect()
                };
                let files = &input["files"];
                let result = (join(&input["ogg"]), join(&files[0]["data"]));
                assert_eq!(files[1]["data"], json!([]));
                respond(
                    socket,
                    200,
                    r#"{"output":{"messageId":"m","attachments":[]}}"#,
                );
                return (result, repeated);
            }
        });
        let (events, seen) = mpsc::channel();
        let outbox = Outbox::new(Some("ses_a".into()), String::new());
        let host = Arc::new(Screen {
            api,
            outbox: outbox.clone(),
            events: Mutex::new(events),
            progress: Default::default(),
        });
        outbox.push(recording, host.clone());
        let event = seen.recv_timeout(Duration::from_secs(20)).unwrap();
        assert_eq!(event, "delivered");
        let ((audio, file), repeated) = worker.join().unwrap();
        assert!(audio == ogg && file == b"abc");
        assert_eq!(repeated, 0);
        let progress = host.progress.lock().unwrap();
        assert!(progress.iter().all(|p| (0. ..=1.).contains(p)));
    }

    #[tokio::test]
    async fn a_server_that_refuses_parts_gets_the_whole_message() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let api = part_client(&listener).await;
        let worker = std::thread::spawn(move || {
            let (socket, _) = listener.accept().unwrap();
            assert!(request(&socket).0.contains("/fs/write?"));
            respond(socket, 404, "");
            // Do not try again for every recording.
            for _ in 0..2 {
                let (socket, _) = listener.accept().unwrap();
                assert_eq!(request(&socket).1["input"]["ogg"], "T2dnUw==");
                respond(socket, 200, "{}");
            }
        });
        for _ in 0..2 {
            let recording = Recording::new(b"OggS".to_vec(), String::new(), Default::default());
            api.send("ses_a", &recording, None, &|_| {}).await.unwrap();
        }
        worker.join().unwrap();
    }

    #[test]
    fn interrupted_recordings_need_individual_decisions_behind_an_upload() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let server = format!("http://{}", listener.local_addr().unwrap());
        let (prompts, received) = mpsc::channel();
        let worker = std::thread::spawn(move || {
            // Normal messages never query or answer a form.
            for _ in 0..3 {
                let (socket, _) = listener.accept().unwrap();
                let id = recording_id(&socket);
                prompts.send((socket, id)).unwrap();
            }
        });
        let (events, seen) = mpsc::channel();
        let outbox = Outbox::new(Some("ses_a".into()), String::new());
        let host = Arc::new(Screen {
            api: Client::authenticated(server, "test", true).unwrap(),
            outbox: outbox.clone(),
            events: Mutex::new(events),
            progress: Default::default(),
        });
        let recording = || Recording::new(b"OggS".to_vec(), String::new(), Default::default());
        let next = || seen.recv_timeout(Duration::from_secs(5)).unwrap();
        let prompt = || received.recv_timeout(Duration::from_secs(5)).unwrap();

        outbox.push(recording(), host.clone());
        let (first, _) = prompt();
        // The server is still processing the first recording.
        outbox.hold(recording(), "Interrupted");
        let kept = recording();
        let expected = json!(kept.id);
        outbox.hold(kept, "Question closed");
        let last = recording();
        let tail = json!(last.id);
        outbox.push(last, host.clone());
        assert_eq!(outbox.status().unwrap().waiting, 3);
        assert!(!outbox.failed());
        respond(first, 200, "{}");
        assert_eq!((next(), next()), ("delivered", "failed"));
        let status = outbox.status().unwrap();
        assert_eq!(status.error.as_deref(), Some("Interrupted"));
        assert_eq!(status.waiting, 2);
        assert_eq!(status.progress, 0.);
        outbox.discard(host.clone());
        let status = outbox.status().unwrap();
        assert_eq!(status.error.as_deref(), Some("Question closed"));
        assert_eq!(status.waiting, 1);
        assert!(received.try_recv().is_err());
        outbox.retry(host);
        for id in [expected, tail] {
            let (socket, actual) = prompt();
            assert_eq!(actual, id);
            respond(socket, 200, "{}");
            assert_eq!(next(), "delivered");
        }
        worker.join().unwrap();
        assert!(outbox.is_empty());
    }

    #[tokio::test]
    async fn retrying_a_form_does_not_consume_new_files() {
        use crate::client::{uploads, Question, Takes};
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let server = format!("http://{}", listener.local_addr().unwrap());
        let worker = std::thread::spawn(move || {
            let (socket, _) = listener.accept().unwrap();
            let (_, body) = request(&socket);
            assert_eq!(body["input"]["files"], json!([{"name":"a","data":"YQ=="}]));
            respond(socket, 200, "{}");
            for status in [500, 200] {
                let (socket, _) = listener.accept().unwrap();
                assert!(request(&socket).0.contains("/form/frm_a/reply"));
                respond(socket, status, "{}");
            }
        });
        let (events, seen) = mpsc::channel();
        let host = Screen {
            api: Client::authenticated(server, "test", true).unwrap(),
            outbox: Outbox::default(),
            events: Mutex::new(events),
            progress: Default::default(),
        };
        let question: Question = serde_json::from_value(json!({
            "id":"frm_a","fields":[{"key":"a"},{"key":"b"}]
        }))
        .unwrap();
        let mut takes = Takes::default();
        takes.hold(
            "frm_a",
            "a",
            Recording::new(b"OggS".to_vec(), String::new(), Default::default()),
        );
        for id in [1, 2] {
            let files = uploads(json!([{"localId":id,"name":"a","data":"YQ=="}])).unwrap();
            let reply = json!({"voice":["a"]});
            let result = takes
                .submit(
                    &host,
                    &host.outbox,
                    "ses_a",
                    &question,
                    &reply,
                    &Arc::new(files),
                )
                .await;
            assert_eq!(result.is_ok(), id == 2);
            assert_eq!(seen.try_recv().ok(), (id == 1).then_some("attachments"));
        }
        worker.join().unwrap();
    }

    #[test]
    fn retry_only_answers_the_original_question() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let server = format!("http://{}", listener.local_addr().unwrap());
        let mut item = Recording::new(b"OggS".to_vec(), String::new(), Default::default());
        item.reply = Some(VoiceReply {
            id: "frm_original".into(),
            answer: json!({"q0":"Spoken"}),
        });
        let id = item.id.clone();
        let worker = std::thread::spawn(move || {
            for status in [502, 409] {
                let (socket, _) = listener.accept().unwrap();
                assert_eq!(recording_id(&socket), id);
                respond(socket, 200, "{}");
                let (socket, _) = listener.accept().unwrap();
                let (path, body) = request(&socket);
                assert!(path.starts_with("POST /api/session/ses_a/form/frm_original/reply"));
                assert_eq!(body, json!({"answer":{"q0":"Spoken"}}));
                // The first acknowledgement is lost. The original form has since closed.
                respond(socket, status, "{}");
            }
        });
        let (events, seen) = mpsc::channel();
        let outbox = Outbox::new(Some("ses_a".into()), String::new());
        let host = Arc::new(Screen {
            api: Client::authenticated(server, "test", true).unwrap(),
            outbox: outbox.clone(),
            events: Mutex::new(events),
            progress: Default::default(),
        });
        outbox.push(item, host);
        assert_eq!(
            seen.recv_timeout(Duration::from_secs(8)).unwrap(),
            "answered"
        );
        worker.join().unwrap();
        assert!(outbox.is_empty());
    }

    #[test]
    fn recordings_arrive_once_and_in_order_or_stay_with_the_user() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let server = format!("http://{}", listener.local_addr().unwrap());
        let (prompts, received) = mpsc::channel();
        std::thread::spawn(move || {
            for (n, socket) in listener.incoming().enumerate() {
                let socket = socket.unwrap();
                prompts.send(recording_id(&socket)).unwrap();
                match n {
                    // The server has the recording, but its response is lost.
                    0 => drop(socket),
                    2 => respond(socket, 500, "{}"),
                    _ => respond(socket, 200, "{}"),
                }
            }
        });
        let (events, seen) = mpsc::channel();
        let outbox = Outbox::new(Some("ses_a".into()), String::new());
        let host = Arc::new(Screen {
            api: Client::authenticated(server, "test", true).unwrap(),
            outbox: outbox.clone(),
            events: Mutex::new(events),
            progress: Default::default(),
        });
        let recording = |seconds: usize| {
            let take = encode(&vec![500; 16000 * seconds], 16000, Quality::Medium)
                .unwrap()
                .unwrap();
            Recording::new(take, String::new(), Default::default())
        };
        let next = || seen.recv_timeout(Duration::from_secs(20)).unwrap();
        let id = || received.recv_timeout(Duration::from_secs(20)).unwrap();

        // Twenty minutes, far beyond the previous limits.
        let first = recording(1200);
        let expected = json!(first.id);
        outbox.push(first, host.clone());
        assert_eq!(next(), "delivered");
        assert_eq!((id(), id()), (expected.clone(), expected));
        let progress = std::mem::take(&mut *host.progress.lock().unwrap());
        assert_eq!(progress.last(), Some(&1.));
        assert!(progress.iter().all(|p| (0. ..=1.).contains(p)));
        assert!(outbox.is_empty() && outbox.status().is_none());

        // A failure keeps this recording and everything behind it.
        let (second, third) = (recording(1), recording(1));
        let ids = (json!(second.id), json!(third.id));
        outbox.push(second, host.clone());
        assert_eq!(next(), "failed");
        outbox.push(third, host.clone());
        let status = outbox.status().unwrap();
        assert_eq!(status.waiting, 1);
        assert!(status.error.unwrap().contains("500"));
        assert_eq!(id(), ids.0);
        outbox.retry(host.clone());
        assert_eq!((next(), next()), ("delivered", "delivered"));
        assert_eq!((id(), id()), ids);

        // Discarding is up to the user and affects one recording.
        outbox.hold(recording(1), "Interrupted");
        let last = recording(1);
        let expected = json!(last.id);
        outbox.push(last, host.clone());
        assert!(outbox.failed() && received.try_recv().is_err());
        outbox.discard(host);
        assert_eq!(next(), "delivered");
        assert_eq!(id(), expected);
        assert_eq!(outbox.delivered(), 4);
    }
}
