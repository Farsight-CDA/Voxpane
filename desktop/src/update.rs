//! A manually launched release is its own installer. The running process
//! accepts only a shutdown request, never a path to an executable.
use crate::{connected, state};
use anyhow::{bail, Context, Result};
use std::{
    fs::{self, File},
    path::{Path, PathBuf},
    process::Command,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};

const EXE: &str = if cfg!(windows) {
    "voxpane.exe"
} else {
    "voxpane"
};
const STEP: Duration = Duration::from_millis(100);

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

// Hold while recording, uploading, opening cards or showing native dialogs.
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

pub struct Startup(Option<PathBuf>);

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

pub fn start() -> Result<Option<Startup>> {
    if cfg!(target_os = "macos") || (cfg!(debug_assertions) && !cfg!(feature = "integration-test"))
    {
        return Ok(Some(Startup(None)));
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
    let current = root.join("current");
    builder.recursive(true).create(&current)?;
    let source = std::env::current_exe()?.canonicalize()?;
    let target = current.join(EXE);
    if target.canonicalize().ok().as_ref() == Some(&source) {
        return Ok(Some(Startup(Some(root))));
    }
    let _installer =
        lock(&root, "installer.lock")?.context("Another installation is already running")?;
    let build = current.join("build");
    if !target.exists()
        || !build.exists()
        || order(&fs::read_to_string(&build)?)? < order(&version())?
    {
        let _ = fs::remove_file(root.join("stop"));
        let result = install(&root, &source, &target, &build);
        let _ = fs::remove_file(root.join("stop"));
        result?;
    }
    Command::new(target).current_dir(&root).spawn()?;
    Ok(None)
}

fn install(root: &Path, source: &Path, target: &Path, build: &Path) -> Result<()> {
    // Close the staging file before replacing the image (Windows).
    let stage = tempfile::NamedTempFile::new_in(root)?.into_temp_path();
    fs::copy(source, &stage)?;
    let stamp = tempfile::NamedTempFile::new_in(root)?.into_temp_path();
    fs::write(&stamp, version())?;
    let _running = if let Some(guard) = lock(root, "running.lock")? {
        guard
    } else {
        fs::write(root.join("stop"), [])?;
        let start = Instant::now();
        loop {
            if let Some(guard) = lock(root, "running.lock")? {
                break guard;
            }
            if start.elapsed() > Duration::from_secs(30) {
                bail!("Voxpane is still running. Finish recording, send or remove attachments, quit Voxpane and retry the update.")
            }
            std::thread::sleep(STEP);
        }
    };
    // Windows may keep the image mapped briefly after releasing the lock.
    let start = Instant::now();
    while let Err(e) = fs::rename(&stage, target) {
        if start.elapsed() > Duration::from_secs(5) {
            return Err(e.into());
        }
        std::thread::sleep(STEP);
    }
    fs::rename(&stamp, build)?;
    Ok(())
}

impl Startup {
    pub fn resume(self, app: &AppHandle, client: String) -> Result<()> {
        let Some(root) = self.0 else { return Ok(()) };
        let guard = lock(&root, "running.lock")?.context("Client already running")?;
        app.manage(guard);
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(600)).await;
                if !root.join("stop").exists() || !matches!(lock(&root, "installer.lock"), Ok(None))
                {
                    continue;
                }
                {
                    let mut s = state(&app);
                    if s.activities != 0
                        || s.recording
                        || s.cards
                            .values()
                            .any(|c| c.busy || !c.files.is_empty() || !c.outbox.is_empty())
                    {
                        continue;
                    }
                    s.updating = true;
                }
                if let Ok(api) = connected(&app) {
                    let _ =
                        tokio::time::timeout(Duration::from_secs(2), api.presence(&client, false))
                            .await;
                }
                app.exit(0);
                return;
            }
        });
        Ok(())
    }
}

#[test]
fn release_precedes_build_stamp() {
    assert!(order("0.3.0+10").unwrap() > order("0.3.0+9").unwrap());
    assert!(order("0.4.0+1").unwrap() > order("0.3.0+99999").unwrap());
    assert!(order("0.3.0+bad").is_err());
    assert!(order(&version()).is_ok());
}

#[test]
fn failed_staging_preserves_installed_build() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let target = root.join(EXE);
    let build = root.join("build");
    fs::write(&target, b"old executable")?;
    fs::write(&build, "0.5.0+1")?;
    assert!(install(root, &root.join("missing"), &target, &build).is_err());
    assert_eq!(fs::read(&target)?, b"old executable");
    assert_eq!(fs::read_to_string(&build)?, "0.5.0+1");
    let source = root.join("download");
    fs::write(&source, b"new executable")?;
    install(root, &source, &target, &build)?;
    assert_eq!(fs::read(&target)?, b"new executable");
    assert_eq!(fs::read_to_string(&build)?, version());
    Ok(())
}
