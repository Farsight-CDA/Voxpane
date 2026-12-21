use crate::response::{self, Answer};
use anyhow::{bail, ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{header, RequestBuilder};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;

#[derive(Clone)]
pub struct Client {
    http: reqwest::Client,
    server: String,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Model {
    pub id: String,
    pub name: String,
    pub variants: Vec<String>,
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
    pub width: Option<u8>,
    pub source: Option<String>,
    #[serde(skip)]
    pub message: String,
    #[serde(skip)]
    pub files: Vec<String>,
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
        Ok(Self { http, server })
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
    pub async fn rpc(&self, name: &str, input: Value) -> Result<Value> {
        let result = self
            .post(&format!("/api/rpc/voxpane/{name}"))
            .json(&json!({"input":input}))
            .send()
            .await?
            .error_for_status()?
            .json::<Value>()
            .await?;
        result.get("output").cloned().context("Missing RPC output")
    }
    pub async fn events(&self) -> Result<reqwest::Response> {
        Ok(self
            .http
            .get(format!(
                "{}/api/event?types=rpc.voxpane.card&types=rpc.voxpane.pulse&types=session.renamed",
                self.server
            ))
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
        ensure!(
            result["ok"] == true,
            "Another Voxpane client is connected. Exit it first."
        );
        Ok(())
    }
    pub async fn models(&self) -> Result<Vec<Model>> {
        let mut models: Vec<Model> =
            serde_json::from_value(self.rpc("list_models", json!({})).await?["models"].take())?;
        models.sort_by(|a, b| {
            (a.id.split('/').next(), &a.name).cmp(&(b.id.split('/').next(), &b.name))
        });
        ensure!(!models.is_empty(), "No audio models available");
        Ok(models)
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
    pub async fn send(&self, session: &str, wav: Vec<u8>) -> Result<String> {
        let data = json!({"text":"[Voxpane]","delivery":"steer","files":[{"name":"question.wav","uri":format!("data:audio/wav;base64,{}",STANDARD.encode(wav))}]});
        // A missing response does not imply the prompt was rejected. Never replay it.
        let result = self
            .post(&format!("/api/session/{session}/prompt"))
            .json(&data)
            .send()
            .await?
            .error_for_status()?
            .json::<Value>()
            .await?;
        Ok(field(&result["data"], "id")?.into())
    }

    pub async fn wait(&self, session: &str) -> Result<()> {
        for attempt in 0..=5 {
            let wait = self
                .http
                .post(format!(
                    "{}/api/experimental/session/{session}/wait",
                    self.server
                ))
                .send()
                .await
                .and_then(reqwest::Response::error_for_status);
            match wait {
                Ok(_) => break,
                Err(e) if attempt == 5 || e.status().is_some_and(|s| s.is_client_error()) => {
                    return Err(e.into())
                }
                Err(_) => tokio::time::sleep(Duration::from_secs(1 << attempt)).await,
            }
        }
        Ok(())
    }

    pub async fn answer(&self, session: &str, prompt: &str) -> Result<(Answer, String, String)> {
        let mut cursor = None;
        let mut answer = None;
        loop {
            let page = self.messages(session, "desc", &mut cursor).await?;
            for m in page {
                match m["type"].as_str() {
                    Some("idle") if m["outcome"] != "succeeded" => {
                        bail!("OpenCode did not finish this turn")
                    }
                    Some("assistant") if answer.is_none() => {
                        let text = read_text(&m);
                        if !text.is_empty() {
                            answer = Some((
                                response::parse(&text)?,
                                field(&m, "id")?.into(),
                                model_name(&m),
                            ))
                        }
                    }
                    Some("user") => {
                        ensure!(
                            m["id"] == prompt,
                            "Another prompt was submitted to this conversation"
                        );
                        return answer.context("No answer from OpenCode");
                    }
                    _ => {}
                }
            }
            ensure!(
                cursor.is_some(),
                "Could not match the answer to this recording"
            );
        }
    }
    async fn messages(
        &self,
        session: &str,
        order: &str,
        cursor: &mut Option<String>,
    ) -> Result<Vec<Value>> {
        let query = cursor
            .as_deref()
            .map_or(("order", order), |c| ("cursor", c));
        let mut page = self
            .http
            .get(format!("{}/api/session/{session}/message", self.server))
            .query(&[query, ("limit", "3")])
            .header("X-OpenCode-Capabilities", "experimental-media-uri")
            .timeout(Duration::from_secs(30))
            .send()
            .await?
            .error_for_status()?
            .json::<Value>()
            .await?;
        *cursor = page["cursor"]["next"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(String::from);
        Ok(serde_json::from_value(page["data"].take())?)
    }
    pub async fn rename(&self, session: &str, title: &str) -> Result<()> {
        self.http
            .patch(format!("{}/api/session/{session}", self.server))
            .timeout(Duration::from_secs(5))
            .json(&json!({"title":title}))
            .send()
            .await?
            .error_for_status()?;
        Ok(())
    }
    pub async fn history(&self, session: &str) -> Result<Option<(String, String, Vec<Page>)>> {
        ensure!(response::id(session, "ses_"), "Invalid session ID");
        let info = self
            .http
            .get(format!("{}/api/session/{session}", self.server))
            .timeout(Duration::from_secs(10))
            .send()
            .await?
            .error_for_status()?
            .json::<Value>()
            .await?["data"]
            .take();
        if !is_voice(&info, session) {
            return Ok(None);
        }
        ensure!(
            info["time"]["busy"].as_i64() <= info["time"]["idle"].as_i64(),
            "Conversation is busy"
        );
        let model = &info["model"];
        let mut selection = format!("{}/{}", field(model, "providerID")?, field(model, "id")?);
        if let Some(v) = model["variant"].as_str() {
            selection.push('#');
            selection.push_str(v)
        }
        let mut pages = Vec::new();
        let mut cursor = None;
        let mut voice = false;
        let mut started = None;
        let mut last = None;
        loop {
            for m in self.messages(session, "asc", &mut cursor).await? {
                match m["type"].as_str() {
                    Some("user") => {
                        voice = m["metadata"]["voxpane"] == true;
                        if voice {
                            started = started.or(m["time"]["created"].as_u64())
                        } else {
                            started = None
                        }
                        last = None
                    }
                    Some("assistant") if voice => {
                        let text = read_text(&m);
                        if !text.is_empty() {
                            last = Some((text, field(&m, "id")?.to_owned(), model_name(&m)))
                        }
                    }
                    Some("idle") => {
                        voice = false;
                        let seconds = started
                            .take()
                            .zip(m["time"]["created"].as_u64())
                            .map_or(0., |(start, end)| end.saturating_sub(start) as f64 / 1000.);
                        if let Some((text, message, model)) = last.take() {
                            if m["outcome"] == "succeeded" {
                                if let Ok(answer) = response::parse(&text) {
                                    if let Some(mut p) =
                                        self.page(session, &message, answer).await?
                                    {
                                        p.seconds = seconds;
                                        p.model = model;
                                        pages.push(p)
                                    }
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
            if cursor.is_none() {
                break;
            }
        }
        ensure!(!pages.is_empty(), "No completed voice answers");
        Ok(Some((field(&info, "title")?.into(), selection, pages)))
    }
    pub async fn page(&self, session: &str, message: &str, answer: Answer) -> Result<Option<Page>> {
        let mut page = Page {
            width: answer.width,
            message: message.into(),
            ..Default::default()
        };
        if let Some(path) = answer.src {
            let manifest = self
                .rpc(
                    "artifact_manifest",
                    json!({"sessionId":session,"messageId":message}),
                )
                .await?;
            page.files = manifest["files"]
                .as_array()
                .context("Missing manifest")?
                .iter()
                .filter_map(|f| f["path"].as_str())
                .filter(|s| response::path(s))
                .map(String::from)
                .collect();
            ensure!(page.files.contains(&path), "Missing artifact entry");
            let data = self.file(session, message, &path).await?;
            page.html = String::from_utf8(STANDARD.decode(data)?)?;
            page.source = Some(path);
        } else if let Some(html) = answer.html {
            page.html = html
        } else {
            return Ok(None);
        }
        Ok(Some(page))
    }
    pub async fn file(&self, session: &str, message: &str, path: &str) -> Result<String> {
        let result = self
            .rpc(
                "artifact_file",
                json!({"sessionId":session,"messageId":message,"path":path}),
            )
            .await?;
        Ok(field(&result, "data")?.into())
    }
}

fn model_name(m: &Value) -> String {
    let model = &m["model"];
    let (Some(provider), Some(id)) = (model["providerID"].as_str(), model["id"].as_str()) else {
        return String::new();
    };
    let variant = model["variant"]
        .as_str()
        .map(|v| format!("#{v}"))
        .unwrap_or_default();
    format!("{provider}/{id}{variant}")
}

fn read_text(m: &Value) -> String {
    m["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|v| v["type"] == "text")
        .filter_map(|v| v["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .into()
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
