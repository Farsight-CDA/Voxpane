//! Disposable artifact bytes. Only server-authorized snapshot paths can reach this cache.
use ring::digest::{self, SHA256};
use std::{
    collections::HashMap,
    fs::{self, File},
    io::{self, Read, Seek, Write},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, Weak,
    },
    time::{Duration, SystemTime},
};
use tauri::{AppHandle, Manager};
use tempfile::NamedTempFile;

const LIMIT: u64 = 128 * 1024 * 1024;
const TTL: Duration = Duration::from_secs(4 * 3600);

pub fn hex(hash: digest::Digest) -> String {
    hash.as_ref().iter().map(|b| format!("{b:02x}")).collect()
}

fn prefix(profile: &str) -> String {
    format!("{}-", hex(digest::digest(&SHA256, profile.as_bytes())))
}

#[derive(Default)]
struct State {
    profile: Arc<str>,
    // Conservative upper bound, refreshed when space is tight or an entry may expire.
    used: u64,
    next_expiry: Option<SystemTime>,
    // Reserve the entire length before streaming, even for simultaneous downloads.
    pending: HashMap<PathBuf, u64>,
}

struct Store {
    root: PathBuf,
    limit: u64,
    active: AtomicBool,
    state: Mutex<State>,
    transfers: Mutex<HashMap<String, Weak<tokio::sync::Mutex<()>>>>,
}

pub fn setup(app: &AppHandle) {
    if let Ok(dir) = app.path().app_cache_dir() {
        let store = Arc::new(Store::new(dir.join("artifacts"), LIMIT));
        app.manage(store.clone());
        store.clean();
    }
}

pub fn foreground(app: &AppHandle, active: bool) {
    if let Some(store) = app.try_state::<Arc<Store>>() {
        store.active.store(active, Ordering::Relaxed);
        if active {
            store.clean();
        }
    }
}

pub fn connect(app: &AppHandle, profile: &str) -> Option<Cache> {
    Some(app.try_state::<Arc<Store>>()?.scope(profile))
}

pub fn forget(app: &AppHandle, profile: &str) {
    if let Some(store) = app.try_state::<Arc<Store>>() {
        store.forget(profile);
    }
}

impl Store {
    fn new(root: PathBuf, limit: u64) -> Self {
        Self {
            root,
            limit,
            active: AtomicBool::new(true),
            state: Mutex::default(),
            transfers: Mutex::default(),
        }
    }

    fn scope(self: &Arc<Self>, profile: &str) -> Cache {
        // A new connection gets a fresh identity, even when re-opening the same profile.
        let prefix: Arc<str> = prefix(profile).into();
        self.state.lock().unwrap().profile = prefix.clone();
        Cache {
            store: self.clone(),
            prefix,
        }
    }

    fn forget(&self, profile: &str) {
        let prefix = prefix(profile);
        let mut state = self.state.lock().unwrap();
        if *state.profile == prefix {
            state.profile = Arc::default();
        }
        if let Ok(entries) = fs::read_dir(&self.root) {
            for entry in entries.flatten() {
                if entry.file_name().to_string_lossy().starts_with(&prefix) {
                    let _ = fs::remove_file(entry.path());
                }
            }
        }
    }

    fn clean(self: &Arc<Self>) {
        if self.state.try_lock().is_ok_and(|state| {
            state
                .next_expiry
                .is_some_and(|expiry| SystemTime::now() < expiry)
        }) {
            return;
        }
        let store = self.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let mut state = store.state.lock().unwrap();
            let _ = store.make_room(&mut state, 0);
        });
    }

    // A single budget across all profiles. No timer, database or resident worker.
    fn make_room(&self, state: &mut State, incoming: u64) -> io::Result<bool> {
        let mut total = incoming + state.pending.values().sum::<u64>();
        if total > self.limit || !self.active.load(Ordering::Relaxed) {
            return Ok(false);
        }
        let now = SystemTime::now();
        if state.next_expiry.is_some_and(|expiry| now < expiry)
            && state.used + incoming <= self.limit
        {
            return Ok(true);
        }
        let mut oldest = now;
        let mut files = Vec::new();
        for item in fs::read_dir(&self.root)? {
            if !self.active.load(Ordering::Relaxed) {
                return Ok(false);
            }
            let item = item?;
            let path = item.path();
            if state.pending.contains_key(&path) || !item.file_type()?.is_file() {
                continue;
            }
            let meta = item.metadata()?;
            let modified = meta.modified()?;
            if item.file_name().to_string_lossy().starts_with(".tmp") || !fresh(now, modified) {
                fs::remove_file(path)?;
                continue;
            }
            total = total.saturating_add(meta.len());
            oldest = oldest.min(modified);
            files.push((modified, meta.len(), path));
        }
        if total > self.limit {
            files.sort_unstable();
            for (_, size, path) in files {
                if !self.active.load(Ordering::Relaxed) {
                    return Ok(false);
                }
                fs::remove_file(path)?;
                total -= size;
                if total <= self.limit {
                    break;
                }
            }
        }
        state.used = total - incoming;
        state.next_expiry = oldest.checked_add(TTL);
        Ok(true)
    }
}

fn fresh(now: SystemTime, modified: SystemTime) -> bool {
    now.duration_since(modified).is_ok_and(|age| age < TTL)
}

#[derive(Clone)]
pub struct Cache {
    store: Arc<Store>,
    prefix: Arc<str>,
}

pub enum Entry {
    Hit(File),
    Miss(Pending),
}

impl Cache {
    // Concurrent resources may refer to the same bytes via different snapshot paths.
    pub async fn download(self, hash: String, size: u64) -> Option<Entry> {
        if size > self.store.limit || !self.store.active.load(Ordering::Relaxed) {
            return None;
        }
        let transfer = {
            let mut transfers = self.store.transfers.lock().ok()?;
            transfers.retain(|_, v| v.strong_count() > 0);
            let key = format!("{}{hash}", self.prefix);
            let slot = transfers.entry(key).or_default();
            let lock = slot.upgrade().unwrap_or_default();
            *slot = Arc::downgrade(&lock);
            lock
        };
        let guard = transfer.lock_owned().await;
        tokio::task::spawn_blocking(move || {
            let mut entry = self.entry(&hash, size)?;
            if let Entry::Miss(pending) = &mut entry {
                pending.transfer = Some(guard);
            }
            Some(entry)
        })
        .await
        .ok()
        .flatten()
    }

    fn entry(&self, hash: &str, size: u64) -> Option<Entry> {
        let store = &self.store;
        if size > store.limit
            || !store.active.load(Ordering::Relaxed)
            || hash.len() != 64
            || !hash.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return None;
        }
        let dest = store.root.join(format!("{}{hash}", self.prefix));
        let mut state = store.state.lock().ok()?;
        if !Arc::ptr_eq(&self.prefix, &state.profile) || !store.active.load(Ordering::Relaxed) {
            return None;
        }
        if fs::symlink_metadata(&dest).is_ok_and(|m| !m.is_file()) {
            return None;
        }
        if let Ok(mut file) = File::options().read(true).write(true).open(&dest) {
            let meta = file.metadata().ok()?;
            let now = SystemTime::now();
            if meta.len() == size && fresh(now, meta.modified().ok()?) {
                // Verify before writing anything to a possibly non-seekable Android destination.
                drop(state);
                let verified = verify(&mut file, hash).is_ok();
                state = store.state.lock().ok()?;
                if !Arc::ptr_eq(&self.prefix, &state.profile)
                    || !store.active.load(Ordering::Relaxed)
                {
                    return None;
                }
                if verified {
                    file.set_modified(now).ok()?;
                    return Some(Entry::Hit(file));
                }
            }
            drop(file);
            fs::remove_file(&dest).ok()?;
        }
        fs::create_dir_all(&store.root).ok()?;
        if !store.make_room(&mut state, size).ok()? {
            return None;
        }
        let temp = NamedTempFile::new_in(&store.root).ok()?;
        state.pending.insert(temp.path().to_owned(), size);
        state.used += size;
        Some(Entry::Miss(Pending {
            cache: self.clone(),
            dest,
            temp: Some(temp),
            transfer: None,
        }))
    }

    pub fn upload(&self, hash: &str, size: u64, data: &str) -> io::Result<()> {
        use base64::{engine::general_purpose::STANDARD, read::DecoderReader};
        if data.trim_end_matches('=').len() as u64 * 3 / 4 != size {
            return Ok(());
        }
        if let Some(Entry::Miss(mut pending)) = self.entry(hash, size) {
            let mut decoder = DecoderReader::new(data.as_bytes(), &STANDARD);
            let mut digest = digest::Context::new(&SHA256);
            let mut buf = [0; 32768];
            let mut remaining = size;
            while remaining != 0 {
                let n = buf.len().min(remaining as usize);
                decoder.read_exact(&mut buf[..n])?;
                digest.update(&buf[..n]);
                pending.write(&buf[..n])?;
                remaining -= n as u64;
            }
            if hex(digest.finish()) == hash {
                pending.commit();
            }
        }
        Ok(())
    }
}

fn verify(file: &mut File, hash: &str) -> io::Result<()> {
    let mut digest = digest::Context::new(&SHA256);
    let mut buf = [0; 32768];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        digest.update(&buf[..n]);
    }
    if hex(digest.finish()) != hash {
        return Err(io::ErrorKind::InvalidData.into());
    }
    file.rewind()
}

// Only commit after length and checksum verification. Cancellation releases the reservation.
pub struct Pending {
    cache: Cache,
    dest: PathBuf,
    temp: Option<NamedTempFile>,
    transfer: Option<tokio::sync::OwnedMutexGuard<()>>,
}

impl Pending {
    pub fn write(&mut self, data: &[u8]) -> io::Result<()> {
        if !self.cache.store.active.load(Ordering::Relaxed) {
            return Err(io::ErrorKind::Interrupted.into());
        }
        self.temp.as_mut().unwrap().write_all(data)
    }

    pub fn commit(mut self) {
        let mut state = self.cache.store.state.lock().unwrap();
        let temp = self.temp.take().unwrap();
        state.pending.remove(temp.path());
        if Arc::ptr_eq(&self.cache.prefix, &state.profile)
            && self.cache.store.active.load(Ordering::Relaxed)
        {
            let _ = temp.persist(&self.dest);
        }
    }
}

impl Drop for Pending {
    fn drop(&mut self) {
        if let Some(temp) = self.temp.take() {
            let mut state = self.cache.store.state.lock().unwrap();
            if let Some(size) = state.pending.remove(temp.path()) {
                state.used -= size;
            }
            drop(temp);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{engine::general_purpose::STANDARD, Engine};
    use tempfile::tempdir;

    fn hash(data: &[u8]) -> String {
        hex(digest::digest(&SHA256, data))
    }

    fn put(cache: &Cache, data: &[u8]) -> PathBuf {
        cache
            .upload(&hash(data), data.len() as u64, &STANDARD.encode(data))
            .unwrap();
        cache
            .store
            .root
            .join(format!("{}{}", cache.prefix, hash(data)))
    }

    fn age(path: &PathBuf, age: Duration) {
        File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(SystemTime::now() - age)
            .unwrap();
    }

    #[test]
    fn sliding_expiry_lru_and_limits_across_profiles() {
        let dir = tempdir().unwrap();
        let store = Arc::new(Store::new(dir.path().into(), 6));
        let cache = store.scope("one");
        let a = put(&cache, b"aaa");
        let b = put(&cache, b"bbb");
        age(&a, TTL - Duration::from_secs(60));
        age(&b, Duration::from_secs(60));
        assert!(matches!(cache.entry(&hash(b"aaa"), 3), Some(Entry::Hit(_))));
        assert!(
            a.metadata().unwrap().modified().unwrap().elapsed().unwrap() < Duration::from_secs(60)
        );
        assert!(cache.entry(&hash(b"large"), 7).is_none());
        assert!(a.exists() && b.exists());
        let other = store.scope("two");
        let c = put(&other, b"aaa");
        assert_ne!(a, c);
        assert!(a.exists() && !b.exists() && c.exists());
        age(&c, TTL);
        assert!(matches!(
            other.entry(&hash(b"aaa"), 3),
            Some(Entry::Miss(_))
        ));
        assert!(!c.exists());
        store.forget("one");
        assert!(!a.exists());
    }

    #[test]
    fn disabled_in_background_and_recovers_after_eviction_or_corruption() {
        let dir = tempdir().unwrap();
        let root = dir.path().join("artifacts");
        let store = Arc::new(Store::new(root.clone(), LIMIT));
        let cache = store.scope("one");
        let file = put(&cache, b"abc");
        fs::write(&file, b"bad").unwrap();
        assert!(matches!(
            cache.entry(&hash(b"abc"), 3),
            Some(Entry::Miss(_))
        ));
        assert!(!file.exists());
        cache.upload(&hash(b"abc"), 3, "YmFk").unwrap();
        assert!(!file.exists());
        fs::remove_dir_all(&root).unwrap();
        assert!(put(&cache, b"abc").exists());
        age(&file, TTL);
        let restarted = Arc::new(Store::new(root.clone(), LIMIT));
        restarted.active.store(false, Ordering::Relaxed);
        let cache = restarted.scope("one");
        assert!(cache.entry(&hash(b"abc"), 3).is_none());
        assert!(file.exists());
        restarted.active.store(true, Ordering::Relaxed);
        let leftover = root.join(".tmp-interrupted");
        fs::write(&leftover, b"incomplete").unwrap();
        restarted
            .make_room(&mut restarted.state.lock().unwrap(), 0)
            .unwrap();
        assert!(!file.exists() && !leftover.exists());
        fs::remove_dir_all(&root).unwrap();
        fs::write(root, b"unavailable").unwrap();
        assert!(cache.entry(&hash(b"abc"), 3).is_none());
    }

    #[tokio::test]
    async fn concurrent_transfers_reserve_space_and_publish_once() {
        let dir = tempdir().unwrap();
        let store = Arc::new(Store::new(dir.path().into(), 3));
        let cache = store.scope("one");
        let Some(Entry::Miss(mut first)) = cache.clone().download(hash(b"abc"), 3).await else {
            panic!()
        };
        assert!(cache.entry(&hash(b"d"), 1).is_none());
        let second = cache.clone().download(hash(b"abc"), 3);
        first.write(b"abc").unwrap();
        let (_, second) =
            tokio::join!(biased; async {tokio::task::yield_now().await; first.commit()}, second);
        assert!(matches!(second, Some(Entry::Hit(_))));
        let Some(Entry::Miss(mut pending)) = cache.entry(&hash(b"xyz"), 3) else {
            panic!()
        };
        pending.write(b"xyz").unwrap();
        store.forget("one");
        store.scope("one");
        pending.commit();
        assert!(fs::read_dir(dir.path()).unwrap().next().is_none());
    }

    #[tokio::test]
    async fn uploads_display_and_downloads_share_only_verified_bytes() -> anyhow::Result<()> {
        use crate::client::{uploads, Client};
        use serde_json::json;
        use std::{
            io::{BufRead, BufReader},
            net::TcpListener,
        };

        let dir = tempdir()?;
        let store = Arc::new(Store::new(dir.path().into(), LIMIT));
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let mut api =
            Client::authenticated(format!("http://{}", listener.local_addr()?), "test", true)?;
        api.cache = Some(store.scope("one"));
        let server = std::thread::spawn(move || -> anyhow::Result<()> {
            let hash = hash(b"abc");
            let history = json!({"output":{"sessions":[{
                "id":"ses_a","title":"Test","model":"voice","lastAnswerId":"msg_b",
                "after":"msg_b","owners":[],"busy":false,
                "answers":[
                    {"id":"msg_a","model":"voice","seconds":1,"text":"<view title=\"A\">A</view>",
                     "manifest":{"directory":"/objects","encoding":"zstd","files":[
                        {"path":"image.png","hash":hash,"size":3},
                        {"path":"file.bin","hash":hash,"size":3},
                        {"path":"large.png","hash":hash,"size":16777217},
                        {"path":"invalid.png","hash":"invalid","size":3}
                     ]}},
                    {"id":"msg_b","model":"voice","seconds":2,"text":"<view title=\"B\">B</view>",
                     "manifest":{"directory":"/objects","encoding":"zstd","files":[]}}
                ]
            }]}})
            .to_string();
            let upload = json!({"output":{"messageId":"msg_u","attachments":[
                {"path":"attachments/a","size":3,"hash":hash}
            ]}})
            .to_string();
            let get = format!("GET /api/fs/read/{}/{hash}?", &hash[..2]);
            for (method, body) in [
                ("POST /api/rpc/voxpane/voice_send", upload.as_str()),
                ("POST /api/rpc/voxpane/voice_update", history.as_str()),
                (get.as_str(), "abc"), // manual deletion
                (&get, "abc"),         // corrupt file
            ] {
                let (mut socket, _) = listener.accept()?;
                let mut reader = BufReader::new(&socket);
                let mut lines = reader.by_ref().lines();
                let request = lines.next().unwrap()?;
                assert!(
                    request.starts_with(method),
                    "{request} should start with {method}"
                );
                let mut length = 0;
                for line in lines {
                    let line = line?.to_ascii_lowercase();
                    if line.is_empty() {
                        break;
                    }
                    if let Some(len) = line.strip_prefix("content-length: ") {
                        length = len.parse()?;
                    }
                }
                reader.read_exact(&mut vec![0; length])?;
                let body = if method == get {
                    zstd::bulk::compress(body.as_bytes(), 3)?
                } else {
                    body.as_bytes().to_vec()
                };
                write!(
                    socket,
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                )?;
                socket.write_all(&body)?;
            }
            Ok(())
        });
        let files = Arc::new(uploads(json!([{"name":"a","data":"YWJj"}]))?);
        let take = crate::recording::encode(&[500; 9600], 48000)?.unwrap();
        let recording = crate::outbox::Recording::new(take, None, files.clone());
        api.send("ses_a", &recording, None, &|_| {}).await?;
        assert_eq!(fs::read_dir(dir.path())?.count(), 1);
        let object = dir
            .path()
            .join(format!("{}{}", prefix("one"), hash(b"abc")));
        let pages = api.load("ses_a", vec![]).await?.unwrap().pages;
        let snapshot = &pages[0].snapshot;
        assert!(json!(pages[0]).get("snapshot").is_none());
        assert!(api
            .file("ses_a", &pages[1].snapshot, "image.png")
            .await
            .is_err());
        assert!(api.file("ses_a", snapshot, "invalid.png").await.is_err());
        assert!(api.file("ses_a", snapshot, "large.png").await.is_err());
        assert_eq!(api.file("ses_a", snapshot, "image.png").await?, b"abc");
        fs::remove_file(&object)?;
        assert_eq!(api.file("ses_a", snapshot, "image.png").await?, b"abc");
        let mut out = Vec::new();
        api.download("ses_a", snapshot, "file.bin")
            .await?
            .save(&mut out)
            .await?;
        assert_eq!(out, b"abc");
        fs::write(&object, b"bad")?;
        assert_eq!(api.file("ses_a", snapshot, "image.png").await?, b"abc");
        assert_eq!(fs::read(object)?, b"abc");
        server.join().unwrap()?;
        // Reopening the answer still works with the server completely gone.
        assert_eq!(api.file("ses_a", snapshot, "image.png").await?, b"abc");
        Ok(())
    }
}
