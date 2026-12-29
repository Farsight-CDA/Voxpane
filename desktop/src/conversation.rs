use crate::{
    client::{Page, VoiceUpdate},
    response,
};
use anyhow::Result;
use serde_json::Value;
use std::time::Duration;
use tokio::sync::Notify;

pub struct Changes {
    pub update: VoiceUpdate,
    pub pages: Vec<Page>,
    pub failed_turn: Option<String>,
    pub errors: Vec<String>,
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
            json!({"id":"msg_last","model":"","seconds":0,"text":""}),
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
        assert_eq!(batch.errors.len(), 1);
        assert_eq!(batch.pages.len(), 1);
        assert_eq!(batch.pages[0].snapshot.message, "msg_b");
        assert_eq!(batch.pages[0].html, "<p>OK</p>");
        assert_eq!(batch.pages[0].title.as_deref(), Some("Example"));
        assert_eq!(batch.resume, ["ses_a"]);
        assert_eq!(batch.update.after, "next");
        assert!(batch.update.answers.is_empty());
    }

    #[test]
    fn trailing_failure_is_separate_from_pages_and_parse_errors() {
        let batch = changes_with_failures("msg_last", false);
        assert_eq!(batch.failed_turn.as_deref(), Some("msg_last"));
        assert_eq!(batch.errors.len(), 1);
        assert_eq!(batch.pages.len(), 1);
        assert_eq!(batch.pages[0].snapshot.message, "msg_b");
    }

    #[test]
    fn older_failure_does_not_cover_a_new_request() {
        let batch = changes_with_failures("msg_last", true);
        assert!(batch.failed_turn.is_none());
    }

    #[test]
    fn unreadable_conversations_report_their_error() {
        let error = Changes::read(json!({"id":"ses_demo","state":"known","error":"Unavailable"}));
        assert_eq!(error.err().unwrap().to_string(), "Unavailable");
        assert_eq!(reconnect_delay(90), 32 * reconnect_delay(0));
    }
}
