use crate::{
    client::{Client, Page, VoiceUpdate},
    response,
};
use anyhow::{ensure, Context, Result};
use eventsource_stream::Eventsource;
use futures_util::{Stream, StreamExt};
use serde_json::Value;
use std::{
    future::Future,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, Weak,
    },
    task::Poll,
    time::Duration,
};
use tokio::time::{sleep, timeout, Instant};

pub struct Changes {
    pub update: VoiceUpdate,
    pub pages: Vec<Page>,
    pub failed_turn: Option<String>,
    pub errors: Vec<String>,
    pub resume: Vec<String>,
}

// Events trigger the reads. A regular check only makes up for lost ones.
const CHECK: Duration = Duration::from_secs(30);
// An answer can become readable shortly after the event that ends its turn.
// Check soon after it, then less and less often.
const SETTLE: Duration = Duration::from_secs(2);

pub enum Signal {
    Event(Value),
    // Time to read the working conversations again. The others only change with an event.
    Check,
}

// A conversation follows events only once it is open. Until then, remember that it changed.
#[derive(Clone, Default)]
pub struct Loads(Arc<Mutex<Vec<Load>>>);
type Load = (String, Weak<AtomicBool>);

pub struct Missed(Arc<AtomicBool>);

impl Loads {
    pub fn begin(&self, session: &str) -> Missed {
        let missed = Arc::<AtomicBool>::default();
        let mut loads = self.0.lock().unwrap();
        loads.retain(|(_, load)| load.strong_count() > 0);
        loads.push((session.to_owned(), Arc::downgrade(&missed)));
        Missed(missed)
    }

    fn mark(&self, event: &Value) {
        let Some(session) = changed_session(event) else {
            return;
        };
        for (id, load) in self.0.lock().unwrap().iter() {
            if let Some(missed) = load.upgrade().filter(|_| id == session) {
                missed.store(true, Ordering::Relaxed);
            }
        }
    }
}

impl Missed {
    // Ask only after the conversation is open, so that no event falls in between.
    pub fn any(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }
}

impl Client {
    // Keep the checkpoint with its pages: callers commit both after loading the whole batch.
    pub async fn changes(&self, session: &str, after: &str) -> Result<Changes> {
        let mut batch = Changes {
            update: self.voice_update(session, after).await?,
            pages: vec![],
            failed_turn: None,
            errors: vec![],
            resume: vec![],
        };
        for item in batch.update.answers.drain(..) {
            // An empty answer carries the ID of the failed idle event. A later
            // interruption advances the cursor without producing an answer.
            if item.text.is_empty() {
                if !batch.update.busy && item.id == batch.update.after {
                    batch.failed_turn = Some(item.id);
                }
                continue;
            }
            let mut answer = match response::parse(&item.text) {
                Ok(answer) => answer,
                Err(e) => {
                    batch.errors.push(e.to_string());
                    continue;
                }
            };
            batch.resume.append(&mut answer.resume);
            if let Some(page) = item.page(answer) {
                batch.pages.push(page);
            }
        }
        Ok(batch)
    }

    // The shared refresh of all clients: server events, and a regular check in between.
    pub async fn subscribe(&self) -> Result<impl Stream<Item = Result<Signal>> + Unpin> {
        let response = timeout(Duration::from_secs(15), self.events()).await??;
        // OpenCode sends SSE comments every 15 seconds, even when no session
        // changes. Check for stalls before the event parser drops those comments.
        let chunks = futures_util::stream::try_unfold(response, |mut response| async move {
            let chunk = timeout(Duration::from_secs(60), response.chunk()).await??;
            Ok::<_, anyhow::Error>(chunk.map(|bytes| (bytes, response)))
        });
        let mut stream = chunks
            .boxed()
            .eventsource()
            .map(|event| Ok(serde_json::from_str::<Value>(&event?.data)?));
        let first = timeout(Duration::from_secs(15), stream.next())
            .await?
            .context("No server event")??;
        ensure!(
            first["type"] == "server.connected",
            "Unexpected server event"
        );
        let loads = self.loads.clone();
        Ok(with_checks(stream.inspect(move |event| {
            if let Ok(event) = event {
                loads.mark(event);
            }
        })))
    }
}

fn with_checks(
    mut events: impl Stream<Item = Result<Value>> + Unpin,
) -> impl Stream<Item = Result<Signal>> + Unpin {
    let mut pause = CHECK;
    let mut check = Box::pin(sleep(pause));
    futures_util::stream::poll_fn(move |cx| match events.poll_next_unpin(cx) {
        Poll::Ready(event) => {
            if matches!(&event, Some(Ok(event)) if ends_turn(event)) {
                pause = SETTLE;
                check.as_mut().reset(Instant::now() + pause);
            }
            Poll::Ready(event.map(|e| e.map(Signal::Event)))
        }
        Poll::Pending => check.as_mut().poll(cx).map(|()| {
            pause = (pause * 2).min(CHECK);
            check.as_mut().reset(Instant::now() + pause);
            Some(Ok(Signal::Check))
        }),
    })
}

fn ends_turn(event: &Value) -> bool {
    matches!(
        event["type"].as_str(),
        Some(
            "session.idle"
                | "session.execution.succeeded"
                | "session.execution.failed"
                | "session.execution.interrupted"
        )
    )
}

pub fn changed_session(event: &Value) -> Option<&str> {
    match event["type"].as_str()? {
        "session.status"
        | "session.idle"
        | "session.step.streamed"
        | "experimental.job.updated"
        | "session.execution.succeeded"
        | "session.execution.failed"
        | "session.execution.interrupted"
        | "form.created"
        | "form.replied"
        | "form.cancelled" => {
            let data = &event["data"];
            data["sessionID"]
                .as_str()
                .or_else(|| data["info"]["sessionID"].as_str())
                .or_else(|| data["form"]["sessionID"].as_str())
        }
        _ => None,
    }
}

impl VoiceUpdate {
    pub fn tracks(&self, session: &str, id: &str) -> bool {
        id == session || self.owners.iter().any(|owner| owner == id)
    }
    pub fn discovered_owner(&self, session: &str, previous: &Self) -> bool {
        self.owners.iter().any(|id| !previous.tracks(session, id))
    }
}

pub fn reconnect_delay(attempt: u32) -> Duration {
    // Tests with real sockets can't pause the clock.
    let unit = Duration::from_millis(if cfg!(test) { 10 } else { 1000 });
    unit * (1 << attempt.min(5))
}

pub fn permanent(error: &anyhow::Error) -> bool {
    error
        .downcast_ref::<reqwest::Error>()
        .and_then(|e| e.status())
        .is_some_and(|s| matches!(s.as_u16(), 401 | 403))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    async fn changes_with_failures(after: &'static str, busy: bool) -> Changes {
        use std::{
            io::{Read, Write},
            net::TcpListener,
        };
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", server.local_addr().unwrap());
        let worker = std::thread::spawn(move || {
            let (mut socket, _) = server.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut request = Vec::new();
            let mut buf = [0; 1024];
            while !request.ends_with(b"}") {
                let n = socket.read(&mut buf).unwrap();
                assert!(n > 0);
                request.extend_from_slice(&buf[..n]);
            }
            let request = String::from_utf8(request).unwrap();
            let input: Value =
                serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
            assert_eq!(
                input["input"],
                json!({"sessions":[{"id":"ses_demo","after":"previous"}]})
            );
            let answers = [
                json!({"id":"msg_failed","model":"","seconds":0,"text":""}),
                json!({"id":"msg_a","model":"voice","seconds":1,"text":"<view>broken"}),
                json!({"id":"msg_b","model":"voice","seconds":2,"text":"<resume sessionId=\"ses_a\"/><view title=\"Example\"><p>OK</p></view>"}),
                json!({"id":"msg_last","model":"","seconds":0,"text":""}),
            ];
            let body = json!({"output":{"sessions":[{
                "id":"ses_demo","title":"Demo","model":"voice","lastAnswerId":"msg_b",
                "after":after,"owners":[],"busy":busy,"answers":answers
            }]}})
            .to_string();
            write!(
                socket,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            )
            .unwrap();
        });
        let api = Client::authenticated(url, "fixture", true).unwrap();
        let batch = api.changes("ses_demo", "previous").await.unwrap();
        worker.join().unwrap();
        batch
    }

    #[tokio::test]
    async fn malformed_turn_does_not_hide_following_answers() {
        let batch = changes_with_failures("next", false).await;
        assert!(batch.failed_turn.is_none());
        assert_eq!(batch.errors.len(), 1);
        assert_eq!(batch.pages.len(), 1);
        assert_eq!(batch.pages[0].snapshot.message, "msg_b");
        assert_eq!(batch.pages[0].html, "<p>OK</p>");
        assert_eq!(batch.pages[0].title.as_deref(), Some("Example"));
        assert_eq!(batch.resume, ["ses_a"]);
        assert_eq!(batch.update.after, "next");
        assert!(batch.update.answers.is_empty());
    }

    #[tokio::test]
    async fn trailing_failure_is_separate_from_pages_and_parse_errors() {
        let batch = changes_with_failures("msg_last", false).await;
        assert_eq!(batch.failed_turn.as_deref(), Some("msg_last"));
        assert_eq!(batch.errors.len(), 1);
        assert_eq!(batch.pages.len(), 1);
        assert_eq!(batch.pages[0].snapshot.message, "msg_b");
    }

    #[tokio::test]
    async fn older_failure_does_not_cover_a_new_request() {
        let batch = changes_with_failures("msg_last", true).await;
        assert!(batch.failed_turn.is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn checks_continue_between_events_until_the_stream_ends() {
        let events = futures_util::stream::unfold(0, |n| async move {
            tokio::time::sleep(Duration::from_secs(1)).await;
            (n < 40).then(|| (Ok(json!(n)), n + 1))
        });
        let mut stream = with_checks(events.boxed());
        let (mut events, mut checks) = (0, 0);
        while let Some(signal) = stream.next().await {
            match signal.unwrap() {
                Signal::Event(_) => events += 1,
                Signal::Check => checks += 1,
            }
        }
        assert_eq!((events, checks), (40, 1));
    }

    #[tokio::test(start_paused = true)]
    async fn checks_slow_down_after_a_turn_has_ended() {
        let start = Instant::now();
        let ended = json!({"type":"session.execution.succeeded"});
        let events =
            futures_util::stream::once(async { Ok(ended) }).chain(futures_util::stream::pending());
        let mut stream = with_checks(events.boxed());
        assert!(matches!(stream.next().await, Some(Ok(Signal::Event(_)))));
        let mut checks = vec![];
        for _ in 0..6 {
            assert!(matches!(stream.next().await, Some(Ok(Signal::Check))));
            checks.push(start.elapsed().as_secs());
        }
        assert_eq!(checks, [2, 6, 14, 30, 60, 90]);
    }

    #[test]
    fn events_are_remembered_only_for_loading_conversations() {
        let loads = Loads::default();
        let idle = |id: &str| json!({"type":"session.idle","data":{"sessionID":id}});
        loads.mark(&idle("ses_a"));
        let (a, b) = (loads.begin("ses_a"), loads.begin("ses_b"));
        assert!(!a.any() && !b.any());
        loads.mark(&idle("ses_a"));
        assert!(a.any() && !b.any());
        // Opening it again starts over.
        drop(a);
        assert!(!loads.begin("ses_a").any());
        assert_eq!(loads.0.lock().unwrap().len(), 2);
    }

    #[test]
    fn route_descendant_events_and_recheck_new_owners() {
        let old = VoiceUpdate::default();
        let new = VoiceUpdate {
            owners: vec!["child".into()],
            ..Default::default()
        };
        let job = json!({"type":"experimental.job.updated","data":{"info":{"sessionID":"child"}}});
        assert!(new.tracks("root", changed_session(&job).unwrap()));
        assert!(new.discovered_owner("root", &old));
        assert!(!new.discovered_owner("root", &new));
        assert!(!new.tracks("root", "unrelated"));
        assert_eq!(
            changed_session(&json!({"type":"session.idle","data":{"sessionID":"root"}})),
            Some("root")
        );
        assert_eq!(
            changed_session(&json!({"type":"session.step.streamed","data":{"sessionID":"root"}})),
            Some("root")
        );
        assert_eq!(
            changed_session(&json!({"type":"form.created","data":{"form":{"sessionID":"root"}}})),
            Some("root")
        );
        assert!(changed_session(&json!({"type":"server.connected"})).is_none());
        assert_eq!(reconnect_delay(90), 32 * reconnect_delay(0));
    }
}
