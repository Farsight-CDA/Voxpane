//! A manually launched release is its own installer. Only the installer starts
//! executables; the running tray process never accepts a path from another app.
use crate::{connected, notice, state, windows, Card};
use anyhow::{bail, ensure, Context, Result};
use interprocess::local_socket::{
    prelude::*, GenericNamespaced, ListenerNonblockingMode, ListenerOptions,
};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File},
    io::{ErrorKind, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

const LIMIT: u64 = 64 * 1024 * 1024;
const STEP: Duration = Duration::from_millis(100);
const EXE: &str = if cfg!(windows) {
    "voxpane.exe"
} else {
    "voxpane"
};

pub fn version() -> String {
    let stamp = env!("VOXPANE_BUILD").to_string();
    #[cfg(feature = "integration-test")]
    let stamp = std::env::var("VOXPANE_TEST_BUILD").unwrap_or(stamp);
    format!("{}+{}", env!("CARGO_PKG_VERSION"), stamp)
}

fn order(value: &str) -> Result<(semver::Version, u64)> {
    let (release, stamp) = value
        .trim()
        .split_once('+')
        .context("Missing build number")?;
    Ok((release.parse()?, stamp.parse()?))
}

#[derive(Default, Clone, Serialize, Deserialize)]
pub struct View {
    #[serde(default)]
    pub pinned: bool,
    pub index: usize,
    pub scroll: std::collections::BTreeMap<usize, u32>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Bounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub minimized: bool,
    pub focused: bool,
}

#[derive(Serialize, Deserialize)]
struct Transfer {
    settings: bool,
    cards: Vec<(Bounds, Popup)>,
}

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Popup {
    manual_width: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    manual_height: bool,
    view: View,
    source: Source,
}

#[derive(Clone, Serialize, Deserialize)]
enum Source {
    Session(String),
    Draft,
    Standalone {
        title: String,
        html: String,
        status: String,
    },
}

impl Popup {
    fn capture(c: &Card, height: u32) -> Self {
        let source = match &c.session {
            Some(id) => Source::Session(id.clone()),
            None if c.draft() => Source::Draft,
            None => Source::Standalone {
                title: c.title.clone(),
                html: c.pages.first().map(|p| p.html.clone()).unwrap_or_default(),
                status: c.status.clone(),
            },
        };
        Self {
            source,
            manual_width: c.manual_width,
            manual_height: c.height_is_manual(height),
            view: c.view.clone(),
        }
    }

    async fn restore(self, app: &AppHandle, bounds: Bounds) -> Result<()> {
        let mut card = Card {
            view: self.view,
            manual_width: self.manual_width,
            manual_height: self.manual_height,
            laid_out: true,
            ..Default::default()
        };
        match self.source {
            Source::Draft => {
                card.title = "New conversation".into();
                card.model = state(app).default_model()?;
            }
            Source::Session(id) => {
                let Some((title, model, pages, voice)) = connected(app)?.history(&id).await? else {
                    return Ok(());
                };
                card.session = Some(id);
                card.title = title;
                card.model = model;
                card.view.index = card.view.index.min(pages.len().saturating_sub(1));
                card.pages = pages;
                card.voice = voice;
            }
            Source::Standalone {
                title,
                html,
                status,
            } => {
                card.title = title;
                card.status = status;
                if !html.is_empty() {
                    card.pages.push(crate::Page {
                        html,
                        ..Default::default()
                    })
                }
            }
        }
        windows::reopen(app, card, Some(bounds))?;
        Ok(())
    }
}

// Hold this from before opening the microphone until submit has marked the
// card busy. It also covers history loads, incoming cards and native dialogs.
pub struct Activity(AppHandle);
impl Activity {
    pub fn begin(app: &AppHandle) -> Option<Self> {
        let mut s = state(app);
        if s.updating || s.switching {
            return None;
        }
        s.activities += 1;
        Some(Self(app.clone()))
    }
}
impl Drop for Activity {
    fn drop(&mut self) {
        state(&self.0).activities -= 1;
    }
}

pub struct Startup {
    pub settings: bool,
    cards: Vec<(Bounds, Popup)>,
    root: Option<PathBuf>,
    transaction: Option<PathBuf>,
}

fn lock(root: &Path, name: &str) -> Result<Option<File>> {
    let file = File::options()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(root.join(name))?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(std::fs::TryLockError::WouldBlock) => Ok(None),
        Err(e) => Err(e.into()),
    }
}

fn receive(mut pipe: impl Read) -> Result<Vec<u8>> {
    let mut size = [0; 4];
    pipe.read_exact(&mut size)?;
    let len = u32::from_le_bytes(size);
    ensure!(u64::from(len) <= LIMIT, "Window state exceeds 64 MiB");
    let mut bytes = vec![0; len as usize];
    pipe.read_exact(&mut bytes)?;
    Ok(bytes)
}

fn send(mut pipe: impl Write, bytes: &[u8]) -> Result<()> {
    ensure!(bytes.len() as u64 <= LIMIT, "Window state exceeds 64 MiB");
    pipe.write_all(&(bytes.len() as u32).to_le_bytes())?;
    pipe.write_all(bytes)?;
    Ok(())
}

pub fn start() -> Result<Option<Startup>> {
    let mut startup = Startup {
        settings: false,
        cards: vec![],
        root: None,
        transaction: None,
    };
    if cfg!(target_os = "macos") || (cfg!(debug_assertions) && !cfg!(feature = "integration-test"))
    {
        return Ok(Some(startup));
    }
    let root = dirs::data_local_dir()
        .context("No local application data directory")?
        .join(if cfg!(feature = "integration-test") {
            "Voxpane-Test"
        } else {
            "Voxpane"
        });
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.recursive(true).create(&root)?;
    let source = std::env::current_exe()?.canonicalize()?;
    let target = root.join("current").join(EXE);
    if target.canonicalize().ok().as_ref() != Some(&source) {
        let _installer =
            lock(&root, "installer.lock")?.context("Another installation is already running")?;
        if !target.exists() && root.join("previous").join(EXE).exists() {
            fs::rename(root.join("previous"), root.join("current"))?;
        }
        if target.exists()
            && order(&fs::read_to_string(root.join("current/build"))?)? >= order(&version())?
        {
            Command::new(target).current_dir(&root).spawn()?;
            return Ok(None);
        }
        let id = Uuid::new_v4().to_string();
        let tx = root.join(&id);
        fs::create_dir(&tx)?;
        let result = install(&root, &source, &tx, &id);
        let _ = fs::remove_file(root.join("handover"));
        let _ = fs::remove_dir_all(tx);
        result?;
        return Ok(None);
    }
    if let Ok(id) = std::env::var("VOXPANE_HANDOVER") {
        std::env::remove_var("VOXPANE_HANDOVER");
        let tx = root.join(Uuid::parse_str(&id)?.to_string());
        let bytes = receive(std::io::stdin().lock())?;
        if !bytes.is_empty() {
            let data: Transfer = serde_json::from_slice(&bytes)?;
            startup.settings = data.settings;
            startup.cards = data.cards;
        }
        startup.transaction = Some(tx);
    }
    startup.root = Some(root);
    Ok(Some(startup))
}

fn install(root: &Path, source: &Path, tx: &Path, id: &str) -> Result<()> {
    let mut payload = Vec::new();
    let stage = tx.join("stage");
    let previous = root.join("previous");
    let current = root.join("current");
    fs::create_dir(&stage)?;
    fs::copy(source, stage.join(EXE))?;
    fs::write(stage.join("build"), version())?;
    if previous.exists() {
        fs::remove_dir_all(&previous)?;
    }

    // Busy is not a failure. Only commit after reading the complete snapshot
    // with the new build's decoder. A canceled installer never sends commit.
    if lock(root, "running.lock")?.is_none() {
        let listener = ListenerOptions::new()
            .name(id.to_ns_name::<GenericNamespaced>()?)
            .create_sync()?;
        listener.set_nonblocking(ListenerNonblockingMode::Accept)?;
        fs::write(tx.join("handover"), id)?;
        fs::rename(tx.join("handover"), root.join("handover"))?;
        let mut committed = None;
        loop {
            if tx.join("error").exists() {
                bail!("Update canceled: {}", fs::read_to_string(tx.join("error"))?)
            }
            if committed.is_none() {
                match listener.accept() {
                    Ok(pipe) => {
                        payload = receive(pipe)?;
                        serde_json::from_slice::<Transfer>(&payload)?;
                        fs::write(tx.join("commit"), [])?;
                        committed = Some(Instant::now());
                    }
                    Err(e) if e.kind() == ErrorKind::WouldBlock => {}
                    Err(e) => return Err(e.into()),
                }
            }
            if lock(root, "running.lock")?.is_some() {
                break;
            }
            if committed.is_some_and(|t| t.elapsed() > Duration::from_secs(20)) {
                bail!("Timed out waiting for the old client to exit")
            }
            std::thread::sleep(STEP);
        }
        fs::remove_file(root.join("handover"))?;
    }
    let existed = current.exists();
    if existed {
        // Windows may keep the image mapped briefly after releasing the lock.
        let start = Instant::now();
        while let Err(e) = fs::rename(&current, &previous) {
            if start.elapsed() > Duration::from_secs(5) {
                launch(root, id, &payload)?;
                return Err(e.into());
            }
            std::thread::sleep(STEP);
        }
    }
    let result = fs::rename(&stage, &current)
        .map_err(anyhow::Error::from)
        .and_then(|_| launch(root, id, &payload));
    if let Err(e) = result {
        if current.exists() {
            fs::rename(&current, tx.join("failed"))?;
        }
        if existed {
            fs::rename(previous, current)?;
            launch(root, id, &payload).context("Failed to restart previous build")?;
        }
        return Err(e);
    }
    Ok(())
}

fn launch(root: &Path, id: &str, payload: &[u8]) -> Result<()> {
    let ready = root.join(id).join("ready");
    let mut child = Command::new(root.join("current").join(EXE))
        .current_dir(root)
        .env("VOXPANE_HANDOVER", id)
        .stdin(Stdio::piped())
        .spawn()?;
    if let Err(e) = send(child.stdin.take().context("Missing startup pipe")?, payload) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(e);
    }
    let start = Instant::now();
    while !ready.exists() {
        if let Some(code) = child.try_wait()? {
            bail!("Client exited during startup ({code}).")
        }
        if start.elapsed() > Duration::from_secs(45) {
            child.kill()?;
            child.wait()?;
            bail!("Timed out restoring the desktop")
        }
        std::thread::sleep(STEP);
    }
    Ok(())
}

impl Startup {
    pub fn resume(self, app: &AppHandle, client: String) -> Result<()> {
        let Some(root) = self.root else { return Ok(()) };
        let guard = lock(&root, "running.lock")?.context("Client already running")?;
        app.manage(guard);
        let (sessions, standalone): (Vec<_>, Vec<_>) = self
            .cards
            .into_iter()
            .partition(|(_, p)| matches!(p.source, Source::Session(_) | Source::Draft));
        state(app).pending_restore = sessions;
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            for (bounds, popup) in standalone {
                if let Err(e) = popup.restore(&app, bounds).await {
                    eprintln!("Cannot restore popup: {e}");
                    app.exit(1);
                    return;
                }
            }
            if let Some(tx) = self.transaction {
                if fs::write(tx.join("ready"), []).is_err() {
                    app.exit(1);
                    return;
                }
            }
            loop {
                tokio::time::sleep(Duration::from_millis(600)).await;
                let Ok(id) = fs::read_to_string(root.join("handover")) else {
                    continue;
                };
                let Ok(id) = Uuid::parse_str(&id) else {
                    continue;
                };
                let tx = root.join(id.to_string());
                if !tx.is_dir()
                    || tx.join("error").exists()
                    || !matches!(lock(&root, "installer.lock"), Ok(None))
                {
                    continue;
                }
                {
                    let mut s = state(&app);
                    if s.activities != 0
                        || s.recording
                        || s.cards.values().any(|c| c.busy || !c.files.is_empty())
                    {
                        continue;
                    }
                    s.updating = true;
                }
                match capture(&app, &tx, &id.to_string()).await {
                    Ok(()) => {
                        if let Ok(api) = connected(&app) {
                            let _ = tokio::time::timeout(
                                Duration::from_secs(2),
                                api.presence(&client, false),
                            )
                            .await;
                        }
                        app.exit(0);
                        return;
                    }
                    Err(e) => {
                        state(&app).updating = false;
                        let _ = fs::write(tx.join("error"), e.to_string());
                        notice(&app, &format!("Update canceled: {e}"));
                    }
                }
            }
        });
        Ok(())
    }
}

pub fn restore_sessions(app: &AppHandle) {
    let Some(activity) = Activity::begin(app) else {
        return;
    };
    let pending = std::mem::take(&mut state(app).pending_restore);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let _activity = activity;
        for (bounds, popup) in pending {
            if let Err(e) = popup.restore(&app, bounds).await {
                notice(&app, &format!("Cannot restore card: {e}"));
            }
        }
    });
}

pub fn snapshot(app: &AppHandle) -> Result<Vec<(Bounds, Popup)>> {
    let mut cards = Vec::new();
    for (label, w) in windows::all(app) {
        if !state(app).cards.contains_key(&label) {
            continue;
        }
        let pos = w.outer_position()?;
        let size = w.inner_size()?;
        let bounds = Bounds {
            x: pos.x,
            y: pos.y,
            width: size.width,
            height: size.height,
            minimized: w.is_minimized()?,
            focused: w.is_focused()?,
        };
        cards.push((label, bounds));
    }
    {
        let s = state(app);
        let mut cards: Vec<_> = cards
            .into_iter()
            .filter_map(|(id, b)| {
                let popup = Popup::capture(s.cards.get(&id)?, b.height);
                Some((b, popup))
            })
            .collect();
        ensure!(
            cards.len() == s.cards.len(),
            "Window list changed during update"
        );
        cards.extend_from_slice(&s.pending_restore);
        Ok(cards)
    }
}

async fn capture(app: &AppHandle, tx: &Path, id: &str) -> Result<()> {
    let settings = app.get_webview_window("settings").is_some();
    let cards = snapshot(app)?;
    let bytes = serde_json::to_vec(&Transfer { settings, cards })?;
    ensure!(
        bytes.len() as u64 <= LIMIT,
        "Close some cards before updating (64 MiB limit)"
    );
    let pipe = LocalSocketStream::connect(id.to_ns_name::<GenericNamespaced>()?)?;
    send(pipe, &bytes)?;
    tokio::time::timeout(Duration::from_secs(15), async {
        while !tx.join("commit").exists() {
            ensure!(tx.exists(), "Installer exited");
            tokio::time::sleep(STEP).await;
        }
        Ok::<_, anyhow::Error>(())
    })
    .await??;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn release_precedes_build_stamp() {
        assert!(order("0.3.0+10").unwrap() > order("0.3.0+9").unwrap());
        assert!(order("0.4.0+1").unwrap() > order("0.3.0+99999").unwrap());
        assert!(order("0.3.0+bad").is_err());
        assert!(order(&version()).is_ok());
    }

    #[test]
    fn session_handover_omits_contents() {
        let mut card = Card {
            session: Some("ses_test".into()),
            manual_width: true,
            last_height: Some(250),
            ..Default::default()
        };
        card.pages.push(crate::Page {
            message: "msg_file".into(),
            source: Some("index.html".into()),
            ..Default::default()
        });
        card.pages.push(crate::Page {
            html: "<p>Text</p>".into(),
            ..Default::default()
        });
        card.view.scroll.insert(0, 456);
        card.view.pinned = true;
        let bounds = Bounds {
            x: -1500,
            y: 50,
            width: 520,
            height: 400,
            minimized: false,
            focused: true,
        };
        let snapshot = Transfer {
            settings: true,
            cards: vec![(bounds, Popup::capture(&card, 400))],
        };
        let result: Transfer =
            serde_json::from_slice(&serde_json::to_vec(&snapshot).unwrap()).unwrap();
        let (position, c) = &result.cards[0];
        assert!(result.settings && c.manual_width && c.manual_height);
        assert_eq!(position.x, -1500);
        assert_eq!(c.view.scroll[&0], 456);
        assert!(c.view.pinned);
        assert!(matches!(&c.source,Source::Session(id) if id=="ses_test"));
        let json = serde_json::to_string(&snapshot).unwrap();
        for forbidden in ["msg_file", "demo.css", "<p>Text", "pages", "html"] {
            assert!(!json.contains(forbidden))
        }
    }
}
