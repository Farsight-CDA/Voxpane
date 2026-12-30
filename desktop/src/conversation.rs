use crate::{
    client::{Page, VoiceUpdate},
    response,
};
use anyhow::Result;
use serde::Serialize;
use serde_json::Value;
use std::time::Duration;
use tokio::sync::Notify;

// A request that ended without an answer to show.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Failure {
    // Names the message to try again.
    pub id: String,
    // OpenCode finished, but its answer can't be displayed.
    pub unreadable: bool,
    pub reason: Option<String>,
}

pub struct Changes {
    pub update: VoiceUpdate,
    pub pages: Vec<Page>,
    pub failed_turn: Option<Failure>,
    pub resume: Vec<String>,
}

// Interrupts the request that waits for news, to ask again with other conversations or checkpoints.
pub static WAKE: Notify = Notify::const_new();

impl Changes {
    // Keep the checkpoint with its pages: callers commit both together.
    pub fn read(item: Value) -> Result<Self> {
        let mut batch = Self {
            update: VoiceUpdate::read(item)?,
            pages: vec![],
            failed_turn: None,
            resume: vec![],
        };
        for item in batch.update.answers.drain(..) {
            // An empty answer carries the ID of the failed idle event. A later
            // interruption advances the cursor without producing an answer.
            if item.text.is_empty() {
                if !batch.update.busy && item.id == batch.update.after {
                    batch.failed_turn = Some(Failure {
                        id: item.id,
                        unreadable: false,
                        reason: item.error,
                    });
                }
                continue;
            }
            let mut answer = match response::parse(&item.text) {
                Ok(answer) => answer,
                Err(e) => {
                    eprintln!("Cannot display answer {}: {e}", item.id);
                    batch.failed_turn = Some(Failure {
                        id: item.id,
                        unreadable: true,
                        reason: None,
                    });
                    continue;
                }
            };
            batch.failed_turn = None;
            batch.resume.append(&mut answer.resume);
            if let Some(page) = item.page(answer) {
                batch.pages.push(page);
            }
        }
        Ok(batch)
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

    fn changes_with_failures(after: &str, busy: bool) -> Changes {
        let answers = [
            json!({"id":"msg_failed","model":"","seconds":0,"text":""}),
            json!({"id":"msg_a","model":"voice","seconds":1,"text":"<view>broken"}),
            json!({"id":"msg_b","model":"voice","seconds":2,"text":"<resume sessionId=\"ses_a\"/><view title=\"Example\"><p>OK</p></view>"}),
            json!({"id":"msg_last","model":"","seconds":0,"text":"","error":"Usage limit reached"}),
        ];
        Changes::read(json!({
            "id":"ses_demo","state":"known","title":"Demo","model":"voice","lastAnswerId":"msg_b",
            "after":after,"busy":busy,"answers":answers
        }))
        .unwrap()
    }

    #[test]
    fn malformed_turn_does_not_hide_following_answers() {
        let batch = changes_with_failures("next", false);
        assert!(batch.failed_turn.is_none());
        assert_eq!(batch.pages.len(), 1);
        assert_eq!(batch.pages[0].snapshot.message, "msg_b");
        assert_eq!(batch.pages[0].html, "<p>OK</p>");
        assert_eq!(batch.pages[0].title.as_deref(), Some("Example"));
        assert_eq!(batch.resume, ["ses_a"]);
        assert_eq!(batch.update.after, "next");
        assert!(batch.update.answers.is_empty());
    }

    #[test]
    fn trailing_failure_is_separate_from_pages() {
        let batch = changes_with_failures("msg_last", false);
        let failure = batch.failed_turn.unwrap();
        assert_eq!(
            (failure.id.as_str(), failure.unreadable),
            ("msg_last", false)
        );
        assert_eq!(failure.reason.as_deref(), Some("Usage limit reached"));
        assert_eq!(batch.pages.len(), 1);
        assert_eq!(batch.pages[0].snapshot.message, "msg_b");
    }

    #[test]
    fn older_failure_does_not_cover_a_new_request() {
        let batch = changes_with_failures("msg_last", true);
        assert!(batch.failed_turn.is_none());
    }

    #[test]
    fn an_unreadable_last_answer_is_a_failure_even_during_background_work() {
        let batch = Changes::read(json!({
            "id":"ses_demo","state":"known","title":"Demo","model":"voice","lastAnswerId":"msg_a","after":"msg_a","busy":true,
            "answers":[{"id":"msg_a","model":"voice","seconds":1,"text":"No view"}]
        }))
        .unwrap();
        let failure = batch.failed_turn.unwrap();
        assert_eq!((failure.id.as_str(), failure.unreadable), ("msg_a", true));
        assert!(batch.pages.is_empty());
    }

    #[test]
    fn unreadable_conversations_report_their_error() {
        let error = Changes::read(json!({"id":"ses_demo","state":"known","error":"Unavailable"}));
        assert_eq!(error.err().unwrap().to_string(), "Unavailable");
        assert_eq!(reconnect_delay(90), 32 * reconnect_delay(0));
    }
}
