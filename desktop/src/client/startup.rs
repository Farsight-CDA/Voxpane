use super::{
    version::{Mismatch, Versions},
    Catalog, Client,
};
use crate::conversation::reconnect_delay;
use serde::Serialize;
use std::time::Duration;
use tokio::time::{sleep, timeout_at, Instant};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelFailure {
    pub status: Option<u16>,
    pub network: bool,
    // The plugin is not installed on this server.
    pub missing: bool,
    pub versions: Option<Versions>,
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
    // RPCs, never the unlock, the one-time pairing request or a voice prompt.
    #[cfg(any(target_os = "android", test))]
    pub async fn startup_models(&self, accepted: &str) -> Result<Catalog, ModelFailure> {
        self.load_models(accepted, |_| {}).await
    }

    pub async fn load_models(
        &self,
        accepted: &str,
        waiting: impl Fn(Option<Duration>),
    ) -> Result<Catalog, ModelFailure> {
        let start = Instant::now();
        let deadline = start + Duration::from_secs(10);
        let mut attempts = 0;
        loop {
            attempts += 1;
            let request = async {
                self.check_version(accepted).await?;
                self.models().await
            };
            let mut mismatch = None;
            let (status, detail, retry) = match timeout_at(deadline, request).await {
                Ok(Ok(catalog)) => return Ok(catalog),
                Err(_) => (None, "Request timed out".into(), true),
                Ok(Err(error)) => match error.downcast_ref::<reqwest::Error>() {
                    Some(e) if e.is_status() => {
                        let code = e.status().expect("HTTP status error");
                        let retry = code.is_server_error() || matches!(code.as_u16(), 404 | 408);
                        (Some(code.as_u16()), code.to_string(), retry)
                    }
                    Some(e) if e.is_timeout() => (None, "Request timed out".into(), true),
                    Some(e) if e.is_connect() || e.is_request() || e.is_body() => {
                        (None, "Network connection failed".into(), true)
                    }
                    Some(_) => (None, "Invalid server response".into(), false),
                    None => {
                        mismatch = error.downcast_ref::<Mismatch>().cloned();
                        // During a cold start the plugin may only not be loaded yet.
                        let missing = matches!(mismatch, Some(Mismatch::Missing));
                        (None, error.to_string(), missing && attempts < 3)
                    }
                },
            };
            let delay = reconnect_delay(attempts - 1);
            if !retry || attempts == 4 || Instant::now() + delay >= deadline {
                let missing = matches!(mismatch, Some(Mismatch::Missing));
                return Err(ModelFailure {
                    status,
                    network: retry && !missing && status != Some(404),
                    missing,
                    versions: match mismatch {
                        Some(Mismatch::Versions(versions)) => Some(versions),
                        _ => None,
                    },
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
    use crate::client::version::APP;
    use serde_json::json;
    use std::io::{BufRead, BufReader, Read, Write};

    #[tokio::test]
    async fn cold_plugin_recovers_but_access_and_version_errors_stop_immediately(
    ) -> anyhow::Result<()> {
        let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
        let api =
            Client::authenticated(format!("http://{}", listener.local_addr()?), "test", true)?;
        let error = |kind: &str| json!({"_tag":"RpcError","type":kind}).to_string();
        let version = |version: &str| json!({"output":{"version":version}}).to_string();
        let catalog = r#"{"output":{"models":[{"id":"a","name":"A","variants":[],"audio":true}],"recent":[],"uploads":"/uploads"}}"#;
        let missing = error("rpc.unavailable");
        let (minor, patch) = APP.rsplit_once('.').unwrap();
        let newer = format!("{minor}.{}", patch.parse::<u64>()? + 1);
        let replies = [
            (503, "version", String::new()),
            (400, "version", missing.clone()),
            (200, "version", version(APP)),
            (200, "models", catalog.into()),
            (401, "version", String::new()),
            (403, "version", String::new()),
            (400, "version", String::new()),
            // Not installed
            (400, "version", missing.clone()),
            (400, "version", missing.clone()),
            (400, "version", missing),
            // Too old for the check
            (400, "version", error("rpc.method_not_found")),
            (200, "version", version(&newer)),
            (200, "version", version(&newer)),
            (200, "models", catalog.into()),
            (200, "version", version("999.0.0")),
            (404, "version", String::new()),
            (503, "version", String::new()),
            (503, "version", String::new()),
            (503, "version", String::new()),
        ];
        let server = std::thread::spawn(move || -> anyhow::Result<()> {
            for (code, method, body) in replies {
                let (mut socket, _) = listener.accept()?;
                let mut reader = BufReader::new(&socket);
                let mut lines = reader.by_ref().lines();
                assert_eq!(
                    lines.next().unwrap()?,
                    format!("POST /api/rpc/voxpane/{method} HTTP/1.1")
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
                write!(
                    socket,
                    "HTTP/1.1 {code} Test\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                )?;
            }
            Ok(())
        });
        assert_eq!(api.startup_models("").await.unwrap().models[0].id, "a");
        for code in [401, 403, 400] {
            let failure = api.startup_models("").await.err().unwrap();
            assert_eq!(failure.status, Some(code));
            assert_eq!(failure.attempts, 1);
            assert!(!failure.missing);
            assert!(!failure.detail.contains("127.0.0.1"));
        }
        let failure = api.startup_models("").await.err().unwrap();
        assert!(failure.missing && !failure.network);
        let failure = api.startup_models("").await.err().unwrap();
        assert_eq!(failure.versions.unwrap().older, "plugin");
        // A patch difference needs consent for exactly this version.
        let versions = api.startup_models("").await.err().unwrap().versions;
        let versions = versions.unwrap();
        assert!(versions.compatible && versions.older == "app");
        assert!(api.startup_models(&newer).await.is_ok());
        let versions = api.startup_models("999.0.0").await.err().unwrap().versions;
        assert!(!versions.unwrap().compatible);
        let failure = api.startup_models("").await.err().unwrap();
        assert_eq!(failure.status, Some(503));
        assert!(failure.network);
        assert_eq!(failure.attempts, 4);
        assert!(failure.elapsed_ms >= 70);
        server.join().unwrap()
    }
}
