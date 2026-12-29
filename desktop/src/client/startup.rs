use super::{Catalog, Client};
use crate::conversation::reconnect_delay;
use serde::Serialize;
use std::time::Duration;
use tokio::time::{sleep, timeout_at, Instant};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelFailure {
    pub status: Option<u16>,
    pub network: bool,
    pub detail: String,
    attempts: u32,
    elapsed_ms: u128,
}

impl std::fmt::Display for ModelFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.detail)
    }
}
impl std::error::Error for ModelFailure {}

impl Client {
    // The vault has already authenticated the user. Only repeat the read-only
    // RPC, never the unlock, the one-time pairing request or a voice prompt.
    #[cfg(any(target_os = "android", test))]
    pub async fn startup_models(&self) -> Result<Catalog, ModelFailure> {
        self.load_models(|_| {}).await
    }

    pub async fn load_models(
        &self,
        waiting: impl Fn(Option<Duration>),
    ) -> Result<Catalog, ModelFailure> {
        let start = Instant::now();
        let deadline = start + Duration::from_secs(10);
        let mut attempts = 0;
        loop {
            attempts += 1;
            let (status, detail, retry) = match timeout_at(deadline, self.models()).await {
                Ok(Ok(catalog)) => return Ok(catalog),
                Err(_) => (None, "Request timed out".into(), true),
                Ok(Err(error)) => match error.downcast_ref::<reqwest::Error>() {
                    Some(e) if e.is_status() => {
                        let code = e.status().expect("HTTP status error");
                        // The plugin route may not be registered during a cold start.
                        let retry = code.is_server_error() || matches!(code.as_u16(), 404 | 408);
                        (Some(code.as_u16()), code.to_string(), retry)
                    }
                    Some(e) if e.is_timeout() => (None, "Request timed out".into(), true),
                    Some(e) if e.is_connect() || e.is_request() || e.is_body() => {
                        (None, "Network connection failed".into(), true)
                    }
                    Some(_) => (None, "Invalid server response".into(), false),
                    None => (None, error.to_string(), false),
                },
            };
            let delay = reconnect_delay(attempts - 1);
            if !retry || attempts == 4 || Instant::now() + delay >= deadline {
                return Err(ModelFailure {
                    status,
                    network: retry && status != Some(404),
                    detail,
                    attempts,
                    elapsed_ms: start.elapsed().as_millis(),
                });
            }
            waiting(Some(delay));
            sleep(delay).await;
            waiting(None);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};

    #[tokio::test]
    async fn cold_plugin_recovers_but_access_errors_stop_immediately() -> anyhow::Result<()> {
        let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
        let api =
            Client::authenticated(format!("http://{}", listener.local_addr()?), "test", true)?;
        let server = std::thread::spawn(move || -> anyhow::Result<()> {
            for code in [503, 200, 401, 403, 400, 404, 503, 503, 503] {
                let (mut socket, _) = listener.accept()?;
                let mut reader = BufReader::new(&socket);
                let mut lines = reader.by_ref().lines();
                assert_eq!(
                    lines.next().unwrap()?,
                    "POST /api/rpc/voxpane/models HTTP/1.1"
                );
                let mut len = 0;
                for line in lines {
                    let line = line?.to_ascii_lowercase();
                    if line.is_empty() {
                        break;
                    }
                    if let Some(value) = line.strip_prefix("content-length: ") {
                        len = value.parse()?;
                    }
                }
                reader.read_exact(&mut vec![0; len])?;
                let body = r#"{"output":{"models":[{"id":"a","name":"A","variants":[],"audio":true}],"recent":[],"uploads":"/uploads"}}"#;
                write!(
                    socket,
                    "HTTP/1.1 {code} Test\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                )?;
            }
            Ok(())
        });
        assert_eq!(api.startup_models().await.unwrap().models[0].id, "a");
        for code in [401, 403, 400] {
            let failure = api.startup_models().await.err().unwrap();
            assert_eq!(failure.status, Some(code));
            assert_eq!(failure.attempts, 1);
            assert!(!failure.detail.contains("127.0.0.1"));
        }
        let failure = api.startup_models().await.err().unwrap();
        assert_eq!(failure.status, Some(503));
        assert!(failure.network);
        assert_eq!(failure.attempts, 4);
        assert!(failure.elapsed_ms >= 70);
        server.join().unwrap()
    }
}
