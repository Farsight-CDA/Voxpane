use crate::{
    client::{Client, Page, VoiceUpdate},
    response,
};
use anyhow::{ensure, Context, Result};
use eventsource_stream::Eventsource;
use futures_util::{Stream, StreamExt};
use serde_json::Value;
use std::time::Duration;
use tokio::time::timeout;

pub struct Changes {
    pub update: VoiceUpdate,
    pub pages: Vec<Page>,
    pub errors: Vec<String>,
    pub title: Option<String>,
    pub resume: Vec<String>,
}

impl Client {
    // Keep the checkpoint with its pages: callers commit both after loading the whole batch.
    pub async fn changes(&self, session: &str, after: &str, last_attempt: bool) -> Result<Changes> {
        let mut batch = Changes {
            update: self.voice_update(session, after).await?,
            pages: vec![],
            errors: vec![],
            title: None,
            resume: vec![],
        };
        for item in batch.update.answers.drain(..) {
            if item.text.is_empty() {
                batch
                    .errors
                    .push("OpenCode did not finish this turn".into());
                continue;
            }
            let mut answer = match response::parse(&item.text) {
                Ok(answer) => answer,
                Err(e) => {
                    batch.errors.push(e.to_string());
                    continue;
                }
            };
            if answer.rename.is_some() {
                batch.title = answer.rename.take();
            }
            batch.resume.append(&mut answer.resume);
            match self.page(session, &item.id, answer).await {
                Ok(Some(mut page)) => {
                    page.seconds = item.seconds;
                    page.model = item.model;
                    batch.pages.push(page);
                }
                Ok(None) => {}
                Err(e) if last_attempt => batch.errors.push(e.to_string()),
                Err(e) => return Err(e),
            }
        }
        Ok(batch)
    }

    pub async fn subscribe(&self) -> Result<impl Stream<Item = Result<Value>> + Unpin> {
        let response = timeout(Duration::from_secs(15), self.events()).await??;
        let mut stream = response
            .bytes_stream()
            .eventsource()
            .map(|event| Ok(serde_json::from_str::<Value>(&event?.data)?));
        let first = timeout(Duration::from_secs(15), stream.next())
            .await?
            .context("No server event")??;
        ensure!(
            first["type"] == "server.connected",
            "Unexpected server event"
        );
        Ok(stream)
    }
}

pub fn changed_session(event: &Value) -> Option<&str> {
    match event["type"].as_str()? {
        "session.status"
        | "session.idle"
        | "experimental.job.updated"
        | "session.execution.succeeded"
        | "session.execution.failed"
        | "session.execution.interrupted" => {
            let data = &event["data"];
            data["sessionID"]
                .as_str()
                .or_else(|| data["info"]["sessionID"].as_str())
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
    Duration::from_secs(1 << attempt.min(5))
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

    #[tokio::test]
    async fn malformed_turn_does_not_hide_following_answers() {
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
            let body = json!({"output":{"sessions":[{
                "id":"ses_demo","title":"Demo","model":"voice","lastAnswerId":"msg_b",
                "after":"next","owners":[],"busy":false,
                "answers":[
                    {"id":"msg_a","model":"voice","seconds":1,"text":"<view>broken"},
                    {"id":"msg_b","model":"voice","seconds":2,"text":"<rename title=\"Example\"/><resume sessionId=\"ses_a\"/><p>OK</p>"}
                ]
            }]}}).to_string();
            write!(
                socket,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            )
            .unwrap();
        });
        let api = Client::authenticated(url, "fixture", true).unwrap();
        let batch = api.changes("ses_demo", "previous", false).await.unwrap();
        worker.join().unwrap();
        assert_eq!(batch.errors.len(), 1);
        assert_eq!(batch.pages.len(), 1);
        assert_eq!(batch.pages[0].message, "msg_b");
        assert_eq!(batch.pages[0].html, "<p>OK</p>");
        assert_eq!(batch.title.as_deref(), Some("Example"));
        assert_eq!(batch.resume, ["ses_a"]);
        assert_eq!(batch.update.after, "next");
        assert!(batch.update.answers.is_empty());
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
        assert!(changed_session(&json!({"type":"rpc.voxpane.card"})).is_none());
        assert_eq!(reconnect_delay(90), Duration::from_secs(32));
    }
}
