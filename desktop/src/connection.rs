use crate::profiles::{Profile, Profiles};
use crate::{
    client::{startup::ModelFailure, Client},
    state, tray, update, windows,
};
use anyhow::{bail, ensure, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{fs, path::PathBuf, time::Instant};
use tauri::{AppHandle, Manager, Url};
use zeroize::Zeroizing;

pub struct Connections {
    path: PathBuf,
    operation: tokio::sync::Mutex<()>,
    // A pairing link works only once. Keep its result until the connection
    // succeeds, so that the same link can be tried again.
    redeemed: std::sync::Mutex<Option<Redeemed>>,
}

struct Redeemed {
    link: Zeroizing<String>,
    server: String,
    token: Zeroizing<String>,
}

// Keep in-flight work separate from the current session. A failed switch
// must never discard the active connection or its open conversations.
#[derive(Default)]
pub struct Progress {
    pub pending: Option<Attempt>,
    pub retry: Option<Instant>,
    pub last: String,
    pub failure: Option<Failure>,
    pub pairing: Pairing,
}

// The tray only knows saved connections. Settings shows the progress of a new one.
#[derive(Default)]
pub struct Pairing {
    pub failure: Option<Failure>,
    cancel: Option<tokio::sync::oneshot::Sender<()>>,
}

pub struct Attempt {
    pub id: String,
    pub retry: Option<Instant>,
    pub cancel: Option<tokio::sync::oneshot::Sender<()>>,
}

#[derive(Serialize)]
pub struct Failure {
    pub id: String,
    pub kind: &'static str,
    pub detail: String,
    pub server: Option<String>,
    pub models: Option<ModelFailure>,
}

impl Failure {
    fn new(id: String, local: bool, error: &anyhow::Error, server: Option<String>) -> Self {
        let models = error.downcast_ref::<ModelFailure>().cloned();
        let http = error.downcast_ref::<reqwest::Error>();
        let code = models
            .as_ref()
            .and_then(|f| f.status)
            .or_else(|| http.and_then(|e| e.status()).map(|s| s.as_u16()));
        let kind = if matches!(code, Some(401 | 403)) {
            "denied"
        } else if let Some(f) = &models {
            if f.missing {
                "missing"
            } else if f.versions.is_some() {
                "version"
            } else if f.network {
                "offline"
            } else {
                "models"
            }
        } else if local {
            "local"
        } else if http.is_some() {
            "offline"
        } else {
            "locked"
        };
        let detail = if let Some(f) = &models {
            f.detail.clone()
        } else if let Some(e) = http {
            e.status().map_or_else(
                || "Network connection failed".into(),
                |code| code.to_string(),
            )
        } else {
            error.to_string()
        };
        Self {
            id,
            kind,
            detail,
            server,
            models,
        }
    }
}

pub fn cancel(app: &AppHandle) {
    let mut s = state(app);
    let pending = s.progress.pending.as_mut();
    let tx = pending
        .and_then(|p| p.cancel.take())
        .or_else(|| s.progress.pairing.cancel.take());
    if let Some(tx) = tx {
        let _ = tx.send(());
    }
}

fn retrying(app: &AppHandle, delay: Option<std::time::Duration>) {
    let until = delay.map(|d| Instant::now() + d);
    {
        let mut s = state(app);
        let Some(p) = &mut s.progress.pending else {
            return;
        };
        p.retry = until;
    }
    if let Some(until) = until {
        tray::countdown(app, until);
    } else {
        tray::refresh(app);
    }
}

#[derive(Default)]
pub struct Session {
    pub sessions: crate::sessions::Sessions,
    pub id: String,
    pub local: bool,
    pub session_only: bool,
    pub server: Option<String>,
    pub saved: bool,
    pub active: bool,
    #[cfg(windows)]
    accepted: String,
    #[cfg(windows)]
    token: Option<Zeroizing<String>>,
}

impl Profiles {
    fn store(&self, config: &Connections) -> Result<()> {
        save(
            &config.path.with_file_name("profiles.json"),
            &serde_json::to_vec(self)?,
        )
    }
}

impl Connections {
    fn slot(&self, id: &str) -> Result<PathBuf> {
        if id == "primary" {
            return Ok(self.path.clone());
        }
        let key = uuid::Uuid::parse_str(id)?;
        Ok(self.path.with_file_name(format!("connection-{key}.json")))
    }

    async fn redeem(&self, link: &str) -> Result<(String, Zeroizing<String>)> {
        let link = Zeroizing::new(link.trim().to_owned());
        if let Some(r) = &*self.redeemed.lock().unwrap() {
            if r.link == link {
                return Ok((r.server.clone(), r.token.clone()));
            }
        }
        let (server, token) = redeem(&link).await?;
        *self.redeemed.lock().unwrap() = Some(Redeemed {
            link,
            server: server.clone(),
            token: token.clone(),
        });
        Ok((server, token))
    }
}

pub fn save_model(app: &AppHandle, model: &str, listening: bool) -> Result<()> {
    let config = app.state::<Connections>();
    let _guard = config
        .operation
        .try_lock()
        .context("Connection setup in progress")?;
    let mut s = state(app);
    if listening {
        ensure!(!s.recording, "Finish recording first");
        ensure!(
            s.catalog
                .models
                .iter()
                .any(|m| m.audio && m.supports(model)),
            "Select an available listening model"
        );
    }
    let mut profiles = s.profiles.clone();
    if profiles.set_model(&s.connection.id, model, listening) {
        profiles.store(&config)?;
        s.profiles = profiles;
    }
    if listening {
        s.listening_model = model.to_owned();
    }
    Ok(())
}

pub fn select(app: &AppHandle, id: String) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let Some(_activity) = update::Activity::begin(&app) else {
            return;
        };
        let op = if id.is_empty() {
            "disconnect"
        } else {
            "select"
        };
        if let Err(e) = connect(&app, op, &serde_json::json!({"id":id})).await {
            let (failed, active) = {
                let s = state(&app);
                let failure = s.progress.failure.as_ref();
                (failure.is_some_and(|f| f.id == id), s.connection.active)
            };
            // The status describes a failed connection, unless another one is still active.
            if !failed {
                crate::notice(&app, &e.to_string());
            } else if active {
                crate::windows::settings_page(&app, "connections");
            }
        }
    });
}

#[cfg(test)]
use crate::client::pairing_url;
use crate::client::redeem;

#[derive(Deserialize)]
struct Registration {
    url: String,
    pid: u32,
    version: String,
    password: String,
}

fn registration() -> Result<Registration> {
    let root = std::env::var_os("XDG_STATE_HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .or_else(|| dirs::home_dir().map(|home| home.join(".local/state")))
        .context("Cannot locate the OpenCode state directory")?;
    let bytes = Zeroizing::new(
        fs::read(root.join("opencode/service.json"))
            .context("Local OpenCode unavailable. Start OpenCode and connect again.")?,
    );
    serde_json::from_slice(&bytes).context("Invalid OpenCode service registration")
}

fn loopback(text: &str) -> Result<String> {
    let url = Url::parse(text.trim())?;
    ensure!(
        url.scheme() == "http"
            && url.username().is_empty()
            && url.password().is_none()
            && url.path() == "/"
            && url.query().is_none()
            && url.fragment().is_none()
            && matches!(
                url.host_str(),
                Some("127.0.0.1" | "0.0.0.0" | "localhost" | "[::1]" | "[::]")
            ),
        "Expected a local OpenCode service"
    );
    let host = if url.host_str().unwrap().starts_with('[') {
        "[::1]"
    } else {
        "127.0.0.1"
    };
    Ok(format!(
        "http://{host}:{}",
        url.port_or_known_default()
            .context("Missing service port")?
    ))
}

pub fn setup(app: &AppHandle) -> Result<bool> {
    let path = app.path().app_config_dir()?.join("connection.json");
    let index = path.with_file_name("profiles.json");
    let mut profiles = Profiles::default();
    if index.try_exists()? {
        profiles = serde_json::from_slice(&fs::read(index)?)?;
    } else if path.try_exists()? {
        let local = fs::read(&path)? == br#""local""#;
        profiles.entries.push(Profile {
            id: "primary".into(),
            name: if local { "Local" } else { "Remote" }.into(),
            local,
            model: state(app).prefs.model.clone(),
            ..Default::default()
        });
        profiles.selected = "primary".into();
    }
    let first = profiles.entries.is_empty();
    let changed = profiles.include_local();
    if first {
        profiles.selected = profiles.entries[0].id.clone();
    }
    let local = profiles
        .get(&profiles.selected)
        .ok()
        .filter(|p| p.local)
        .map(|p| p.id.clone());
    let config = Connections {
        path,
        operation: Default::default(),
        redeemed: Default::default(),
    };
    if changed {
        profiles.store(&config)?;
    }
    app.manage(config);
    state(app).profiles = profiles;
    tray::refresh(app);
    if let Some(id) = local {
        select(app, id);
    }
    Ok(first)
}

fn save(path: &std::path::Path, data: &[u8]) -> Result<()> {
    fs::create_dir_all(path.parent().unwrap())?;
    let temp = path.with_extension("tmp");
    fs::write(&temp, data)?;
    fs::rename(temp, path)?;
    Ok(())
}

struct Switch(AppHandle);

impl Switch {
    fn begin(app: &AppHandle) -> Result<Self> {
        let mut s = state(app);
        ensure!(
            s.cards.values().all(|c| c.files.is_empty()),
            "Send or remove attachments before switching"
        );
        ensure!(
            s.cards.values().all(|c| c.outbox.is_empty()),
            "Send or discard recordings before switching"
        );
        ensure!(
            s.activities == 1 && !s.recording && !s.cards.values().any(|c| c.busy),
            "Finish active recordings and requests before switching"
        );
        s.switching = true;
        Ok(Self(app.clone()))
    }
}

impl Drop for Switch {
    fn drop(&mut self) {
        {
            let mut s = state(&self.0);
            s.switching = false;
            s.progress.pending = None;
        }
        tray::refresh(&self.0);
    }
}

// The passkey dialog needs a visible window that owns it.
#[cfg(windows)]
fn settings_hwnd(app: &AppHandle) -> Result<isize> {
    let window = app
        .get_webview_window("settings")
        .context("Open Settings")?;
    Ok(window.hwnd()?.0 as isize)
}

/// Returns false if the user cancelled.
pub async fn connect(app: &AppHandle, op: &str, value: &Value) -> Result<bool> {
    let config = app.state::<Connections>();
    let _guard = config
        .operation
        .try_lock()
        .context("Connection setup in progress")?;
    let id = value["id"].as_str().unwrap_or_default();
    let input_name = value["name"].as_str().unwrap_or_default();
    let mut profiles = state(app).profiles.clone();
    if op == "sessionOnly" {
        let mut s = state(app);
        ensure!(s.connection.active && !s.connection.saved, "Pair first");
        s.connection.session_only = true;
        return Ok(true);
    }
    if matches!(op, "rename" | "forget") {
        if op == "forget" {
            {
                let s = state(app);
                ensure!(
                    s.connection.id != id || !s.connection.active,
                    "Disconnect first"
                );
            }
            let path = config.slot(id)?;
            profiles.remove(id)?;
            if path.try_exists()? {
                fs::remove_file(path)?;
            }
        } else {
            profiles.rename(id, input_name)?;
        }
        profiles.store(&config)?;
        if op == "forget" {
            crate::cache::forget(app, id);
            {
                let mut s = state(app);
                if s.connection.id == id {
                    s.connection.sessions = Default::default();
                }
            }
            crate::sessions::forget(app, id)?;
        }
        {
            let mut s = state(app);
            s.profiles = profiles;
            if op == "forget" {
                if s.progress.last == id {
                    s.progress.last.clear();
                }
                if s.progress.failure.as_ref().is_some_and(|f| f.id == id) {
                    s.progress.failure = None;
                }
            }
        }
        tray::refresh(app);
        return Ok(true);
    }
    #[cfg(windows)]
    if op == "remember" {
        let hwnd = settings_hwnd(app)?;
        let (server, token) = {
            let s = state(app);
            (
                s.connection.server.clone().context("No connection")?,
                s.connection.token.clone().context("Pair first")?,
            )
        };
        let vault = tauri::async_runtime::spawn_blocking(move || {
            crate::vault::Vault::seal(&crate::passkey::Windows(hwnd), &server, &token)
        })
        .await??;
        {
            let mut s = state(app);
            ensure!(s.connection.active, "Connection expired");
            let id = s.connection.id.clone();
            let label = crate::profiles::name(
                input_name,
                s.connection.server.as_deref().unwrap_or("Remote"),
            )?;
            let path = config.slot(&id)?;
            // A new link for a saved connection only replaces its credentials.
            let known = profiles.get(&id).is_ok();
            if known {
                profiles.rename(&id, &label)?;
            } else {
                profiles.add(Profile {
                    id: id.clone(),
                    name: label,
                    local: false,
                    model: s.prefs.model.clone(),
                    listening_model: s.listening_model.clone(),
                    accepted: s.connection.accepted.clone(),
                })?;
            }
            profiles.select(Some(&id))?;
            save(&path, &serde_json::to_vec(&vault)?)?;
            if let Err(e) = profiles.store(&config) {
                if !known {
                    let _ = fs::remove_file(path);
                }
                return Err(e);
            }
            s.profiles = profiles;
            s.connection.saved = true;
            s.connection.token = None;
            s.connection.sessions.enable(app, &id)?;
        }
        tray::refresh(app);
        return Ok(true);
    }
    let _switching = Switch::begin(app)?;
    let target = match op {
        "select" => Some(profiles.get(id)?.clone()),
        // Without an ID, the link adds a new connection.
        "pair" if !id.is_empty() => Some(profiles.get(id)?.clone()),
        "pair" | "disconnect" => None,
        _ => bail!("Unknown connection action"),
    };
    let local_target = target.as_ref().is_some_and(|p| p.local);
    ensure!(
        op != "pair" || !local_target,
        "Expected a remote connection"
    );
    let accepted = value["accepted"]
        .as_str()
        .or(target.as_ref().map(|p| p.accepted.as_str()))
        .unwrap_or_default()
        .to_owned();
    let next = if op == "disconnect" {
        None
    } else {
        let mut origin = None;
        let (tx, mut cancelled) = tokio::sync::oneshot::channel();
        let mut cancel = Some(tx);
        if op == "pair" {
            state(app).progress.pairing = Pairing {
                failure: None,
                cancel: cancel.take(),
            };
        } else {
            let mut s = state(app);
            s.progress.pending = Some(Attempt {
                id: id.into(),
                retry: None,
                cancel: None,
            });
            s.progress.failure = None;
            s.notice = None;
            drop(s);
            tray::refresh(app);
        }
        let prepare = async {
            let mut registration = local_target.then(registration).transpose()?;
            let (server, token) = if let Some(info) = registration.as_mut() {
                let password = Zeroizing::new(std::mem::take(&mut info.password));
                ensure!(!password.is_empty(), "Missing local service password");
                (loopback(&info.url)?, password)
            } else {
                match op {
                    "pair" => {
                        let link = value["link"].as_str().context("Missing pairing link")?;
                        tokio::select! {
                            biased;
                            _ = &mut cancelled => return Ok(None),
                            result = config.redeem(link) => result?,
                        }
                    }
                    #[cfg(windows)]
                    "select" => {
                        let hwnd = settings_hwnd(app)?;
                        let vault: crate::vault::Vault =
                            serde_json::from_slice(&fs::read(config.slot(id)?)?)?;
                        tauri::async_runtime::spawn_blocking(move || {
                            vault.open(&crate::passkey::Windows(hwnd))
                        })
                        .await??
                    }
                    _ => bail!("Unsupported connection option"),
                }
            };
            origin = Some(server.clone());
            let api = Client::authenticated(server.clone(), &token, local_target)?;
            let load = async {
                if let Some(info) = registration {
                    api.verify_service(info.pid, &info.version).await?;
                }
                api.load_models(&accepted, |delay| retrying(app, delay))
                    .await
                    .map_err(anyhow::Error::from)
            };
            // Do not cancel a passkey dialog, or a switch after committing the selection.
            if op == "select" {
                if let Some(p) = &mut state(app).progress.pending {
                    p.cancel = cancel.take();
                }
                tray::refresh(app);
            }
            let catalog = tokio::select! {
                biased;
                _ = &mut cancelled => return Ok(None),
                result = load => result?,
            };
            let profile = target
                .as_ref()
                .map(|p| p.id.clone())
                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
            let mut sessions = crate::sessions::Sessions::load(
                app,
                &profile,
                (!local_target).then_some(token.as_str()),
                op != "pair",
            )?;
            if op == "pair" {
                // The saved list can't be read with the new credentials.
                let s = state(app);
                if s.connection.id == profile {
                    sessions.ids = s.connection.sessions.ids.clone();
                }
            }
            Ok(Some((
                (api, catalog),
                Session {
                    id: profile,
                    sessions,
                    local: local_target,
                    session_only: false,
                    server: Some(server),
                    active: true,
                    saved: op != "pair",
                    #[cfg(windows)]
                    accepted: accepted.clone(),
                    #[cfg(windows)]
                    token: (op == "pair").then_some(token),
                },
            )))
        };
        match prepare.await {
            Ok(None) => {
                let mut s = state(app);
                if !s.connection.active && !id.is_empty() {
                    s.progress.last = id.into();
                }
                return Ok(false);
            }
            Ok(next) => next,
            Err(error) => {
                let redeemed = origin.is_some();
                let failure = Failure::new(id.into(), local_target, &error, origin);
                let progress = &mut state(app).progress;
                if op == "select" {
                    progress.failure = Some(failure);
                } else if redeemed {
                    progress.pairing.failure = Some(failure);
                }
                return Err(error);
            }
        }
    };
    profiles.select(target.as_ref().map(|p| p.id.as_str()))?;
    if let Some(p) = target.as_ref().filter(|p| p.accepted != accepted) {
        profiles.accept(&p.id, &accepted);
    }
    profiles.store(&config)?;
    *config.redeemed.lock().unwrap() = None;
    let listener = state(app).listener.take();
    if let Some(task) = listener {
        task.abort();
        let _ = task.await;
    }
    let (mut api, session) = next.map_or((None, Session::default()), |(api, s)| (Some(api), s));
    if let Some((api, _)) = &mut api {
        api.cache = crate::cache::connect(app, &session.id);
    } else {
        let old = state(app).connection.id.clone();
        crate::cache::forget(app, &old);
    }
    let labels = {
        let mut s = state(app);
        s.client = None;
        s.progress = Progress {
            last: if op == "disconnect" {
                s.connection.id.clone()
            } else {
                String::new()
            },
            ..Default::default()
        };
        s.catalog = Default::default();
        s.notice = None;
        s.listening_model = target
            .as_ref()
            .map(|p| p.listening_model.clone())
            .unwrap_or_default();
        s.prefs.model = target.map(|p| p.model).unwrap_or_default();
        s.connection = session;
        s.profiles = profiles;
        s.cards.drain().map(|(label, _)| label).collect::<Vec<_>>()
    };
    for label in labels {
        if let Some(w) = windows::get(app, &label) {
            let _ = w.destroy();
        }
    }
    if let Some((api, catalog)) = api {
        state(app).listener = Some(tauri::async_runtime::spawn(crate::network(
            app.clone(),
            api,
            Some(catalog),
        )));
    }
    Ok(true)
}

pub fn offline(app: &AppHandle) {
    let labels = {
        let mut s = state(app);
        s.client = None;
        // A live subscription cannot clear the clock once the stream is gone.
        // Reconnecting reloads the durable conversation and its activity.
        for card in s.cards.values_mut().filter(|c| c.started.is_some()) {
            card.activity(false);
            card.status = "Disconnected".into();
        }
        s.cards.keys().cloned().collect::<Vec<_>>()
    };
    for label in labels {
        crate::notify(app, &label);
    }
}

pub fn disconnected(app: &AppHandle, error: &anyhow::Error) {
    offline(app);
    let profile = {
        let mut s = state(app);
        s.catalog = Default::default();
        s.connection.active = false;
        s.progress.failure = Some(Failure::new(
            s.connection.id.clone(),
            s.connection.local,
            error,
            s.connection.server.clone(),
        ));
        s.progress.retry = None;
        #[cfg(windows)]
        {
            s.connection.token = None;
        }
        s.connection.id.clone()
    };
    crate::cache::forget(app, &profile);
    tray::refresh(app);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn profile_selection_is_scoped_and_vault_paths_are_bounded() {
        let config = Connections {
            path: PathBuf::from("settings/connection.json"),
            operation: Default::default(),
            redeemed: Default::default(),
        };
        assert!(config.slot("../other").is_err());
        let mut profiles = Profiles::default();
        for (name, model) in [("Work", "one/audio#high"), ("Home", "two/voice")] {
            let id = uuid::Uuid::new_v4().to_string();
            profiles.entries.push(Profile {
                id,
                name: name.into(),
                model: model.into(),
                ..Default::default()
            });
        }
        profiles.entries[0].listening_model = "test/audio#low".into();
        profiles.selected = profiles.entries[1].id.clone();
        let data = serde_json::to_vec(&profiles).unwrap();
        let loaded: Profiles = serde_json::from_slice(&data).unwrap();
        assert_eq!(loaded.get(&loaded.selected).unwrap().model, "two/voice");
        assert_eq!(loaded.entries[0].listening_model, "test/audio#low");
        assert!(loaded
            .get(&loaded.selected)
            .unwrap()
            .listening_model
            .is_empty());
        let legacy: Profile =
            serde_json::from_str(r#"{"id":"old","name":"Old","local":true,"model":"one/audio"}"#)
                .unwrap();
        assert!(legacy.listening_model.is_empty());
        assert_ne!(
            config.slot(&loaded.selected).unwrap(),
            config.slot(&loaded.entries[0].id).unwrap()
        );
        assert!(loaded.get("missing").is_err());
    }
    #[test]
    fn addresses() {
        assert_eq!(
            loopback("http://0.0.0.0:49374\n").unwrap(),
            "http://127.0.0.1:49374"
        );
        assert!(loopback("http://remote.test").is_err());
        assert_eq!(
            pairing_url("https://example.org:8080/auth/connect/A_b-3")
                .unwrap()
                .origin()
                .ascii_serialization(),
            "https://example.org:8080"
        );
        for invalid in [
            "http://example.org/auth/connect/key",
            "https://name@example.org/auth/connect/key",
            "https://example.org/auth/connect/",
            "https://example.org/auth/connect/key?redirect=x",
            "https://example.org/auth/connect/key/path",
        ] {
            assert!(pairing_url(invalid).is_err());
        }
    }
}
