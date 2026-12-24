//! Recordings on their way to OpenCode. Desktop and Android share this queue.
//! A recording leaves it only when it was delivered or the user discards it.
use crate::client::{Client, Upload};
use crate::conversation::reconnect_delay;
use anyhow::{Context, Result};
use serde::Serialize;
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex, MutexGuard},
};

pub struct Recording {
    // OpenCode accepts each message ID once, so sending again cannot duplicate a prompt.
    pub id: String,
    pub wav: Vec<u8>,
    pub listener: Option<String>,
    pub files: Arc<Vec<Upload>>,
    // A model to select before delivery.
    pub model: Option<String>,
}

impl Recording {
    pub fn new(wav: Vec<u8>, listener: Option<String>, files: Arc<Vec<Upload>>) -> Self {
        Self {
            id: format!("msg_{}", uuid::Uuid::new_v4()),
            wav,
            listener,
            files,
            model: None,
        }
    }
}

pub enum Event {
    // The upload moved, stopped or finished.
    Changed,
    Created,
    Delivered,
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

#[derive(Default)]
struct Queue {
    session: Option<String>,
    // For creating the session with its first recording.
    model: String,
    items: VecDeque<Arc<Recording>>,
    progress: f64,
    error: Option<String>,
    // Part of an answer to a question. The question itself keeps the recording.
    answer: Option<Arc<Recording>>,
    task: Option<tauri::async_runtime::JoinHandle<()>>,
    // Changes made by a task that was stopped are ignored.
    run: u64,
    delivered: u64,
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

    #[cfg(target_os = "android")]
    pub fn set_model(&self, model: &str) {
        self.lock().model = model.into();
    }

    pub fn is_empty(&self) -> bool {
        let q = self.lock();
        q.items.is_empty() && q.answer.is_none()
    }

    pub fn failed(&self) -> bool {
        self.lock().error.is_some()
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
        q.answer.as_ref().or(q.items.front())?;
        Some(Status {
            progress: q.progress,
            waiting: q.items.len().saturating_sub(1),
            error: q.error.clone(),
        })
    }

    pub fn push(&self, recording: Recording, host: Arc<dyn Host>) {
        self.lock().items.push_back(Arc::new(recording));
        // Order matters. Wait behind a recording that could not be sent.
        if !self.failed() {
            self.start(host.clone());
        }
        host.event(Event::Changed);
    }

    // Keep a recording until the user decides whether to send it.
    pub fn hold(&self, recording: impl Into<Arc<Recording>>, reason: &str) {
        let mut q = self.lock();
        q.items.push_back(recording.into());
        if q.task.is_none() {
            q.error.get_or_insert_with(|| reason.into());
        }
    }

    pub fn retry(&self, host: Arc<dyn Host>) {
        self.lock().error = None;
        self.start(host.clone());
        host.event(Event::Changed);
    }

    pub fn discard(&self, host: Arc<dyn Host>) {
        {
            let mut q = self.lock();
            if q.error.is_none() {
                return;
            }
            q.items.pop_front();
        }
        self.retry(host);
    }

    pub fn stop(&self) {
        let mut q = self.lock();
        if let Some(task) = q.task.take() {
            task.abort();
            q.run += 1;
            if !q.items.is_empty() {
                q.error = Some("Stopped".into());
            }
        }
    }

    pub fn clear(&self) {
        self.stop();
        let mut q = self.lock();
        q.items.clear();
        q.error = None;
    }

    fn start(&self, host: Arc<dyn Host>) {
        let mut q = self.lock();
        if q.task.is_some() || q.items.is_empty() {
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
                let Some(item) = q.items.front().cloned() else {
                    q.task = None;
                    return;
                };
                item
            };
            let mut attempt = 0;
            let result = loop {
                match self.deliver(&*host, &item).await {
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
                    q.error = Some(describe(&e));
                    q.task = None;
                    Event::Failed
                } else {
                    q.items.pop_front();
                    q.delivered += 1;
                    Event::Delivered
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
        api.answer_by_voice(&session).await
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
        None => error.is::<Offline>(),
    }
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
    use crate::recording::encode;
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
                Event::Changed => {
                    let progress = self.outbox.status().map_or(0., |s| s.progress);
                    return self.progress.lock().unwrap().push(progress);
                }
                Event::Created => "created",
                Event::Delivered => "delivered",
                Event::Failed => "failed",
            };
            self.events.lock().unwrap().send(name).unwrap();
        }
    }

    fn request(socket: &TcpStream) -> (String, Value) {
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
        (path, serde_json::from_slice(&body).unwrap_or_default())
    }

    fn respond(mut socket: TcpStream, status: u16, body: &str) {
        let length = body.len();
        write!(
            socket,
            "HTTP/1.1 {status} X\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n{body}"
        )
        .unwrap();
    }

    #[test]
    fn recordings_arrive_once_and_in_order_or_stay_with_the_user() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let server = format!("http://{}", listener.local_addr().unwrap());
        let (prompts, received) = mpsc::channel();
        std::thread::spawn(move || {
            for (n, socket) in listener.incoming().enumerate() {
                let socket = socket.unwrap();
                let (path, body) = request(&socket);
                if path.starts_with("GET /api/session/ses_a/form") {
                    respond(socket, 200, r#"{"data":[]}"#);
                    continue;
                }
                assert!(path.starts_with("POST /api/session/ses_a/prompt"), "{path}");
                prompts.send(body["id"].clone()).unwrap();
                match n {
                    // The server has the recording, but its response is lost.
                    0 => drop(socket),
                    3 => respond(socket, 500, "{}"),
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
            let take = encode(&vec![500; 16000 * seconds]).unwrap().unwrap();
            Recording::new(take, None, Default::default())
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
