#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod audio;
mod cache;
mod client;
mod connection;
mod content;
mod conversation;
mod feedback;
mod gesture;
mod outbox;
#[cfg(windows)]
mod passkey;
mod profiles;
mod recording;
mod resources;
mod response;
mod sessions;
#[cfg(any(windows, test))]
mod shortcut;
mod transfer;
mod tray;
mod update;
#[cfg(any(windows, test))]
mod vault;
#[cfg(windows)]
mod win_input;
mod windows;

use anyhow::{ensure, Context, Result};
use client::{Catalog, Client, Page, Question, VoiceTarget};
use conversation::WAKE;
use outbox::{Outbox, Recording};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{mpsc, Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};
#[cfg(not(windows))]
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Shortcut, ShortcutState};
use tokio::time::timeout;
use windows::{notify, open, settings};

#[derive(Clone, Serialize, Deserialize)]
struct Preferences {
    shortcut: String,
    model: String,
    mic: String,
    #[serde(default)]
    quality: recording::Quality,
    #[serde(default = "default_feedback_delay")]
    feedback_delay: u64,
    #[serde(default = "default_modifier_delay")]
    modifier_delay: u64,
    // Mouse software can release an emulated key when Escape is pressed, so the
    // release arrives first. Hold every take back this long before sending it.
    #[serde(default = "default_escape_delay")]
    escape_delay: u64,
    // None means "When ready"; preserve explicit booleans from older settings.
    #[serde(default)]
    always_on_top: Option<bool>,
}
fn default_feedback_delay() -> u64 {
    75
}
fn default_modifier_delay() -> u64 {
    220
}
fn default_escape_delay() -> u64 {
    // global-hotkey polls X11 every 50 ms, so Linux needs longer to see both keys.
    if cfg!(windows) {
        50
    } else {
        100
    }
}
impl Default for Preferences {
    fn default() -> Self {
        Self {
            shortcut: "Ctrl+Shift+K".into(),
            model: String::new(),
            mic: String::new(),
            quality: Default::default(),
            feedback_delay: default_feedback_delay(),
            modifier_delay: default_modifier_delay(),
            escape_delay: default_escape_delay(),
            always_on_top: None,
        }
    }
}

#[derive(Default)]
struct Card {
    content: content::Content,
    files: Arc<Vec<client::Upload>>,
    sent_through: u64,
    title: String,
    session: Option<String>,
    model: String,
    pages: Vec<Page>,
    failed_turn: Option<conversation::Failure>,
    status: String,
    // The connection was lost during a request, and its state is unknown until the next update.
    interrupted: bool,
    busy: bool,
    started: Option<std::time::Instant>,
    outbox: Outbox,
    stopping: bool,
    voice: client::VoiceUpdate,
    // Closed, but still sending. OpenCode continues without us after that.
    hidden: bool,
    // Closing the window again discards a recording that was not sent.
    closing: bool,
    manual_width: bool,
    manual_height: bool,
    laid_out: Option<windows::LaidOut>,
    view: View,
    // The question on screen and recordings for its parts.
    draft: serde_json::Value,
    takes: client::Takes,
}

#[derive(Default)]
struct View {
    picker: Option<windows::picker::Anchor>,
    levels: [HashMap<String, String>; 2],
    // The pin mode from the settings. None means "When ready".
    fixed_pin: Option<bool>,
    // The user's choice, until the mode arrives at the same state.
    manual_pin: Option<bool>,
    pinned: bool,
    // The pin has to change once the card in use is released.
    pin_waiting: bool,
    index: usize,
    scroll: std::collections::BTreeMap<usize, u32>,
}

#[derive(Default)]
struct State {
    connection: connection::Session,
    profiles: profiles::Profiles,
    progress: connection::Progress,
    settings_page: Option<&'static str>,
    settings_switch: Option<String>,
    switching: bool,
    listener: Option<tauri::async_runtime::JoinHandle<()>>,
    client: Option<Client>,
    catalog: Catalog,
    listening_model: String,
    prefs: Preferences,
    cards: HashMap<String, Card>,
    restoring: bool,
    recording: bool,
    recording_target: Option<String>,
    recording_canceled: bool,
    shortcut_error: Option<String>,
    notice: Option<String>,
    activities: usize,
    updating: bool,
}

fn state(app: &AppHandle) -> std::sync::MutexGuard<'_, State> {
    app.state::<Mutex<State>>().inner().lock().unwrap()
}
fn connected(app: &AppHandle) -> Result<Client> {
    state(app)
        .client
        .clone()
        .context("Disconnected. Connect to OpenCode in Settings.")
}
fn notice(app: &AppHandle, message: &str) {
    let message = message.to_owned();
    state(app).notice = Some(message.clone());
    tray::refresh(app);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(10)).await;
        {
            let mut s = state(&app);
            if s.notice.as_ref() != Some(&message) {
                return;
            }
            s.notice = None;
        }
        tray::refresh(&app);
    });
}
// A conversation as it was when the server was asked for news.
struct Followed {
    label: String,
    session: String,
    after: String,
    delivered: u64,
}

fn followed(app: &AppHandle) -> (Vec<Value>, Vec<Followed>) {
    let s = state(app);
    let open = s.cards.iter().filter(|(_, c)| !c.hidden);
    open.filter_map(|(label, c)| {
        let session = c.session.clone()?;
        let mut request = json!({"id":session,"after":c.voice.after});
        if !c.voice.state.is_empty() {
            request["state"] = json!(c.voice.state);
        }
        let followed = Followed {
            label: label.clone(),
            session,
            after: c.voice.after.clone(),
            delivered: c.outbox.delivered(),
        };
        Some((request, followed))
    })
    .unzip()
}

// How long the plugin may take to load again.
const RELOAD: Duration = Duration::from_secs(3);

// One request at a time follows all conversations. The server holds it until something is new.
async fn listen(
    app: &AppHandle,
    api: &Client,
    catalog: &mut Option<Catalog>,
) -> Result<std::convert::Infallible> {
    let catalog = match catalog.take() {
        Some(catalog) => catalog,
        None => timeout(Duration::from_secs(5), api.models()).await??,
    };
    {
        let mut s = state(app);
        s.catalog = catalog;
        s.client = Some(api.clone());
        s.progress.retry = None;
    }
    tray::refresh(app);
    windows::restore_sessions(app);
    let labels: Vec<_> = state(app)
        .cards
        .iter_mut()
        .map(|(label, c)| {
            c.refresh();
            label.clone()
        })
        .collect();
    for label in labels {
        notify(app, &label);
    }
    let mut failed: Option<Instant> = None;
    loop {
        let hidden: Vec<_> = {
            let s = state(app);
            let hidden = s.cards.iter().filter(|(_, c)| c.hidden);
            hidden.map(|(label, _)| label.clone()).collect()
        };
        for label in hidden {
            settle(app, &label);
        }
        let (requests, cards) = followed(app);
        let news = tokio::select! {
            // After a failure, a direct answer shows whether the server is back.
            news = api.voice_updates(&requests, failed.is_none()) => news,
            () = WAKE.notified() => continue,
        };
        match news {
            Ok(items) => {
                failed = None;
                let updates = items.into_iter().filter_map(|item| {
                    let card = cards.iter().find(|c| item["id"] == *c.session)?;
                    Some(apply(app, card, item))
                });
                futures_util::future::join_all(updates).await;
            }
            // OpenCode can reload the plugin at any time. That is no reason to disconnect.
            Err(e)
                if conversation::permanent(&e)
                    || failed.is_some_and(|since| since.elapsed() >= RELOAD) =>
            {
                return Err(e)
            }
            Err(_) => {
                failed.get_or_insert_with(Instant::now);
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
        }
    }
}

// The user does not want to wait for the next attempt. Only reaches one that is already waiting.
static RECONNECT: tokio::sync::Notify = tokio::sync::Notify::const_new();

// Connecting has already loaded the models. Load them again only after a reconnect.
async fn network(app: AppHandle, connection: Client, mut catalog: Option<Catalog>) {
    let mut attempt = 0;
    loop {
        let Err(e) = listen(&app, &connection, &mut catalog).await;
        if conversation::permanent(&e) {
            connection::disconnected(&app, &e);
            break;
        }
        if state(&app).client.is_some() {
            attempt = 0;
        }
        let delay = conversation::reconnect_delay(attempt);
        let until = std::time::Instant::now() + delay;
        state(&app).progress.retry = Some(until);
        connection::offline(&app);
        tray::countdown(&app, until);
        tokio::select! {
            () = tokio::time::sleep(delay) => {},
            () = RECONNECT.notified() => {},
        }
        state(&app).progress.retry = None;
        tray::refresh(&app);
        windows::notify_cards(&app);
        attempt = attempt.saturating_add(1);
    }
}

impl Card {
    fn new_conversation(model: String, busy: bool) -> Self {
        Self {
            title: "Voxpane".into(),
            outbox: Outbox::new(None, model.clone()),
            model,
            busy,
            ..Default::default()
        }
    }

    fn composing(&self) -> bool {
        !self.model.is_empty() && self.session.is_none() && !self.busy && self.outbox.is_empty()
    }

    fn desired_pin(&self) -> bool {
        self.view.manual_pin.unwrap_or_else(|| self.automatic_pin())
    }

    // Return to the mode once it agrees with the user's choice. A lost
    // connection only looks like the end of a turn, so it doesn't count.
    fn settle_pin(&mut self) {
        if !self.interrupted {
            let automatic = self.automatic_pin();
            self.view.manual_pin.take_if(|manual| *manual == automatic);
        }
    }

    fn automatic_pin(&self) -> bool {
        self.view.fixed_pin.unwrap_or_else(|| {
            self.composing()
                || self.voice.question.is_some()
                || (!self.busy && (!self.pages.is_empty() || self.failed_turn.is_some()))
        })
    }

    // Read the conversation again, even if the server has no news.
    fn refresh(&mut self) {
        self.voice.state.clear();
        WAKE.notify_one();
    }

    fn update(&mut self, changes: conversation::Changes, errors: Vec<String>) {
        let conversation::Changes {
            update,
            pages,
            failed_turn,
            ..
        } = changes;
        let advanced = self.voice.after != update.after;
        if !pages.is_empty() || failed_turn.is_some() {
            self.pages.extend(pages);
            self.view.index = self.pages.len().saturating_sub(1);
            self.failed_turn = failed_turn;
        } else if update.busy || advanced {
            // The turn of an unreadable answer can still be ending.
            self.failed_turn.take_if(|f| !f.unreadable);
        }
        if std::mem::take(&mut self.interrupted) || advanced {
            self.status = errors.join("\n");
        }
        if let Some(title) = update.title() {
            self.title = title.into();
        }
        self.takes.rescue(&self.outbox, update.question.as_ref());
        let busy = update.busy;
        self.follow(update, busy);
    }

    fn follow(&mut self, update: client::VoiceUpdate, busy: bool) {
        self.voice = update;
        self.activity(busy);
        // The server knows when the request began, even if this window is new.
        if self.voice.elapsed.is_some() {
            self.started = Some(Instant::now());
        }
    }

    fn elapsed(&self) -> Option<u64> {
        let since = self.started?.elapsed().as_millis() as u64;
        Some(self.voice.elapsed.unwrap_or(0) + since)
    }

    // Follow the conversation and its uploads.
    fn activity(&mut self, busy: bool) {
        let busy = busy || self.outbox.sending();
        self.busy = busy;
        if busy {
            self.started.get_or_insert_with(std::time::Instant::now);
        } else {
            self.started = None;
            self.voice.elapsed = None;
            self.stopping = false;
        }
    }
}

impl State {
    fn default_model(&self) -> Result<String> {
        if self.prefs.model.is_empty() {
            Ok(self
                .catalog
                .models
                .first()
                .context("No audio models")?
                .id
                .clone())
        } else {
            Ok(self.prefs.model.clone())
        }
    }

    fn cancel_recording(&mut self, tx: &mpsc::Sender<Input>) -> bool {
        if !self.recording {
            return false;
        }
        // Release may already be queued, or the worker may be finishing the recording.
        // Remember Escape until the worker commits to sending this take.
        if !self.recording_canceled {
            self.recording_canceled = true;
            let _ = tx.send(Input::WindowCancel);
        }
        true
    }

    fn end_recording(&mut self) -> bool {
        self.recording = false;
        self.recording_target = None;
        std::mem::take(&mut self.recording_canceled)
    }

    fn listener(&self) -> String {
        self.catalog.listener(&self.listening_model)
    }

    fn check(&self, choice: &str) -> Result<()> {
        self.catalog.check(choice, &self.listening_model)
    }
}

// Connects the shared outbox to one popup.
pub struct CardHost {
    app: AppHandle,
    label: String,
}

impl CardHost {
    pub fn new(app: &AppHandle, label: &str) -> Arc<Self> {
        Arc::new(Self {
            app: app.clone(),
            label: label.into(),
        })
    }
}

impl outbox::Host for CardHost {
    fn client(&self) -> Option<Client> {
        state(&self.app).client.clone()
    }

    fn event(&self, event: outbox::Event) {
        let Self { app, label } = self;
        let mut reveal = false;
        {
            let mut s = state(app);
            let Some(card) = s.cards.get_mut(label) else {
                return;
            };
            match event {
                outbox::Event::Attachments(id) => {
                    card.sent_through = card.sent_through.max(id);
                    if card.files.last().is_some_and(|f| f.local_id <= id) {
                        card.files = Default::default();
                    } else {
                        Arc::make_mut(&mut card.files).retain(|f| f.local_id > id);
                    }
                    drop(s);
                    return windows::emit(app, label, "attachments-sent", &json!(id));
                }
                outbox::Event::Changed => {
                    let status = json!(card.outbox.status());
                    drop(s);
                    return windows::emit(app, label, "upload", &status);
                }
                outbox::Event::Created => {
                    card.session = card.outbox.session();
                    if let Some(id) = card.session.clone().filter(|_| !card.hidden) {
                        s.connection.sessions.set_open(&id, true);
                    }
                }
                outbox::Event::Delivered(answered) => {
                    if let Some(id) = answered {
                        card.voice.question.take_if(|q| q.id == id);
                    }
                    card.refresh();
                }
                outbox::Event::Failed => {
                    card.activity(card.voice.busy);
                    reveal = std::mem::take(&mut card.hidden);
                }
            }
        }
        if reveal {
            windows::reveal(app, label);
        }
        notify(app, label);
    }
}

async fn apply(app: &AppHandle, card: &Followed, item: Value) {
    let Followed {
        label,
        session,
        after,
        delivered,
    } = card;
    let known = item["state"].as_str().unwrap_or_default().to_owned();
    let mut changes = conversation::Changes::read(item);
    let mut errors = vec![];
    if let Ok(changes) = &mut changes {
        for id in std::mem::take(&mut changes.resume) {
            if let Err(e) = windows::restore(app, &id, label).await {
                errors.push(e.to_string());
            }
        }
    }
    {
        let mut s = state(app);
        let connected = s.client.is_some();
        let Some(c) = s.cards.get_mut(label).filter(|c| !c.hidden && connected) else {
            return;
        };
        if c.session.as_ref() != Some(session) || c.voice.after != *after {
            return;
        }
        // This read may not include a recording delivered in the meantime. Ask again.
        if c.outbox.delivered() != *delivered {
            return c.refresh();
        }
        match changes {
            Ok(changes) => c.update(changes, errors),
            Err(e) => {
                c.voice.state = known;
                c.activity(false);
                c.interrupted = false;
                c.status = e.to_string();
            }
        }
    }
    settle(app, label);
}

// Show the current state. A window with nothing to show or send closes.
fn settle(app: &AppHandle, label: &str) {
    let close = state(app).cards.get(label).is_some_and(|c| {
        c.outbox.is_empty()
            && !c.stopping
            && (c.hidden
                || (!c.busy
                    && !c.composing()
                    && c.pages.is_empty()
                    && c.failed_turn.is_none()
                    && !c.interrupted
                    && c.status.is_empty()))
    });
    if !close {
        return notify(app, label);
    }
    windows::forget_card(app, label);
    if let Some(w) = windows::get(app, label) {
        let _ = w.destroy();
    }
}

async fn stop(app: AppHandle, label: String) {
    let session = state(&app).cards.get(&label).and_then(|c| {
        c.outbox.stop();
        c.session.clone()
    });
    let notice = match (connected(&app), session) {
        (Ok(api), Some(id)) => match timeout(Duration::from_secs(3), api.interrupt(&id)).await {
            Ok(Ok(true)) => None,
            Ok(Ok(false)) => Some("OpenCode found no active turn to stop."),
            Ok(Err(_)) => Some("Could not stop the request. Try again."),
            Err(_) => Some("Stop timed out. Try again."),
        },
        (Err(_), Some(_)) => Some("Could not stop the request while disconnected."),
        (_, None) => None,
    };
    if let Some(c) = state(&app).cards.get_mut(&label) {
        c.stopping = false;
        // Refresh even on timeout.
        if c.session.is_some() {
            c.refresh();
        } else {
            c.activity(false);
        }
    }
    settle(&app, &label);
    if let Some(notice) = notice {
        windows::emit(&app, &label, "notice", &json!(notice));
    }
}

// Continue after a failed request without another recording.
async fn try_again(app: &AppHandle, label: &str) -> Result<()> {
    let api = connected(app)?;
    let (session, id) = {
        let s = state(app);
        let card = s.cards.get(label).context("Card closed")?;
        let failure = card.failed_turn.as_ref().filter(|_| !card.busy);
        (
            card.session.clone().context("Missing conversation")?,
            failure.context("Nothing to try again")?.id.clone(),
        )
    };
    if let Err(e) = api.retry(&session, &id).await {
        anyhow::bail!("Could not try again · {}", outbox::describe(&e));
    }
    if let Some(card) = state(app).cards.get_mut(label) {
        // An update may have arrived meanwhile.
        if card.failed_turn.take_if(|f| f.id == id).is_some() {
            card.status.clear();
            card.activity(true);
        }
        card.refresh();
    }
    notify(app, label);
    Ok(())
}

fn submit(
    app: &AppHandle,
    target: Option<String>,
    model: String,
    listener: String,
    ogg: Vec<u8>,
    interrupted: bool,
    draft: Value,
) -> Result<()> {
    let mut recording = Recording::new(ogg, listener, Default::default());
    let mut held = interrupted.then_some("Interrupted");
    let label = if let Some(label) = target {
        let mut s = state(app);
        let card = s.cards.get_mut(&label).context("Card closed")?;
        match Question::target(card.voice.question.as_ref(), &draft) {
            VoiceTarget::Message => {}
            VoiceTarget::Closed => held = Some("Question closed"),
            VoiceTarget::Reply(reply) => recording.reply = Some(reply),
            VoiceTarget::Part(id, key) => {
                card.takes.hold(id, key, recording);
                drop(s);
                windows::emit(app, &label, "question-take", &draft);
                return Ok(());
            }
        }
        label
    } else {
        open(app, Card::new_conversation(model, true))?
    };
    let host = CardHost::new(app, &label);
    let outbox = {
        let mut s = state(app);
        let card = s.cards.get_mut(&label).context("Card closed")?;
        recording.files = std::mem::take(&mut card.files);
        card.status.clear();
        card.interrupted = false;
        card.failed_turn = None;
        card.closing = false;
        card.outbox.clone()
    };
    if let Some(last) = recording.files.last() {
        outbox::Host::event(&*host, outbox::Event::Attachments(last.local_id));
    }
    if let Some(reason) = held {
        outbox.hold(recording, reason);
    } else {
        outbox.push(recording, host);
    }
    if let Some(card) = state(app).cards.get_mut(&label) {
        card.activity(card.voice.busy);
    }
    notify(app, &label);
    Ok(())
}

enum Input {
    Button(String, Value),
    #[cfg(windows)]
    MouseHold(String, Value, tokio::sync::oneshot::Sender<()>),
    ButtonEnd(String, End),
    Press(Instant, Option<String>),
    Open(Option<String>),
    Tap,
    Release,
    Cancel,
    WindowCancel,
}

#[test]
fn window_escape_overrides_a_queued_release_only_for_this_take() {
    let (tx, rx) = mpsc::channel();
    let mut s = State {
        recording: true,
        recording_target: Some("card".into()),
        ..Default::default()
    };
    tx.send(Input::Release).unwrap();
    assert!(s.cancel_recording(&tx));
    assert!(s.cancel_recording(&tx));
    assert!(matches!(rx.try_recv(), Ok(Input::Release)));
    assert!(s.end_recording());
    assert!(s.recording_target.is_none());
    assert!(!s.cancel_recording(&tx));
    s.recording = true;
    assert!(matches!(rx.try_recv(), Ok(Input::WindowCancel)));
    assert!(rx.try_recv().is_err());
    assert!(!s.end_recording());
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum End {
    Send,
    // The gesture was interrupted. Let the user decide.
    Keep,
    Cancel,
}

enum Trigger {
    Hotkey(Instant),
    Button(Value),
    #[cfg(windows)]
    Mouse(Value),
}

fn open_conversation(app: &AppHandle, target: Option<String>) -> Result<()> {
    let model = {
        let s = state(app);
        ensure!(s.client.is_some(), "Not connected to OpenCode");
        if let Some(id) = target.filter(|id| s.cards.get(id).is_some_and(|c| !c.model.is_empty())) {
            drop(s);
            windows::emit(app, &id, "choose-model", &Value::Null);
            return Ok(());
        }
        s.default_model()?
    };
    open(app, Card::new_conversation(model, false))?;
    Ok(())
}

impl Trigger {
    // None means feedback is due. Only global shortcuts need the tap delay.
    fn next(
        &self,
        rx: &mpsc::Receiver<Input>,
        feedback: Option<Duration>,
    ) -> Result<Option<Input>, mpsc::RecvError> {
        if let Some(delay) = feedback {
            let Self::Hotkey(press) = self else {
                return Ok(None);
            };
            // Even after a slow microphone start, check for a queued release first.
            return match rx.recv_timeout(delay.saturating_sub(press.elapsed())) {
                Ok(input) => Ok(Some(input)),
                Err(mpsc::RecvTimeoutError::Timeout) => Ok(None),
                Err(mpsc::RecvTimeoutError::Disconnected) => Err(mpsc::RecvError),
            };
        }
        #[cfg(windows)]
        if matches!(self, Self::Mouse(_)) {
            loop {
                if let Some(end) = win_input::microphone_end() {
                    return Ok(Some(end));
                }
                match rx.recv_timeout(Duration::from_millis(16)) {
                    // Only the mouse button ends this take, not the global shortcut.
                    Ok(Input::Release | Input::Tap) | Err(mpsc::RecvTimeoutError::Timeout) => {
                        continue
                    }
                    input => return input.map(Some).map_err(|_| mpsc::RecvError),
                }
            }
        }
        rx.recv().map(Some)
    }
}

#[test]
fn feedback_checks_for_a_queued_release_even_after_the_deadline() {
    let (tx, rx) = mpsc::channel();
    let delay = Duration::from_millis(75);
    let hotkey = Trigger::Hotkey(Instant::now() - delay);
    tx.send(Input::Tap).unwrap();
    assert!(matches!(
        hotkey.next(&rx, Some(delay)),
        Ok(Some(Input::Tap))
    ));
    assert!(hotkey.next(&rx, Some(delay)).unwrap().is_none());
    assert!(Trigger::Hotkey(Instant::now())
        .next(&rx, Some(Duration::ZERO))
        .unwrap()
        .is_none());
}

fn escape_follows(rx: &mpsc::Receiver<Input>, delay: Duration) -> bool {
    let end = Instant::now() + delay;
    // An Escape from a focused window is remembered by State::cancel_recording.
    while let Ok(input) = rx.recv_timeout(end.saturating_duration_since(Instant::now())) {
        if matches!(input, Input::Cancel) {
            return true;
        }
    }
    false
}

#[test]
fn escape_shortly_after_release_discards_the_take() {
    let (tx, rx) = mpsc::channel();
    let delay = Duration::from_millis(100);
    assert!(!escape_follows(&rx, delay));
    tx.send(Input::WindowCancel).unwrap();
    let late = tx.clone();
    let sender = std::thread::spawn(move || {
        std::thread::sleep(delay / 4);
        late.send(Input::Cancel).unwrap();
    });
    assert!(escape_follows(&rx, delay));
    sender.join().unwrap();
}

fn record(
    app: &AppHandle,
    rx: &mpsc::Receiver<Input>,
    target: Option<String>,
    trigger: Trigger,
) -> Result<()> {
    let button = !matches!(trigger, Trigger::Hotkey(_));
    let (target, prefs, model, listener, draft, first) = {
        let s = state(app);
        ensure!(s.client.is_some(), "Not connected to OpenCode");
        let target = target.filter(|id| s.cards.get(id).is_some_and(|c| !c.model.is_empty()));
        ensure!(!button || target.is_some(), "Conversation closed");
        let card = target.as_ref().and_then(|id| s.cards.get(id));
        let model = match card {
            Some(c) => c.model.clone(),
            None => s.default_model()?,
        };
        let listener = if card.is_some_and(|c| c.stopping || (c.busy && c.started.is_none())) {
            Err(anyhow::anyhow!("Finishing the current answer"))
        } else {
            s.check(&model).map(|()| s.listener())
        };
        // The global shortcut follows the expanded dialog on the focused card.
        let draft = match &trigger {
            Trigger::Hotkey(_) => card
                .filter(|c| {
                    c.voice
                        .question
                        .as_ref()
                        .is_some_and(|q| c.draft["id"] == q.id)
                })
                .map(|c| c.draft.clone())
                .unwrap_or_default(),
            Trigger::Button(draft) => draft.clone(),
            #[cfg(windows)]
            Trigger::Mouse(draft) => draft.clone(),
        };
        (
            target,
            s.prefs.clone(),
            model,
            listener,
            draft,
            card.is_none_or(Card::composing),
        )
    };
    {
        let mut s = state(app);
        s.recording = true;
        s.recording_target = target.clone();
    }
    let capture = listener.and_then(|listener| Ok((audio::Capture::start(&prefs.mic)?, listener)));
    let delay = if capture.is_err() {
        // Let short clicks open the picker even with an unavailable mic or model.
        gesture::TAP
    } else {
        Duration::from_millis(prefs.feedback_delay.min(250))
    };
    #[cfg(not(windows))]
    let (mut escapes, fallback) = {
        let mut escapes = Vec::new();
        // X11 shortcut registration can block for 50 ms per key. Register the
        // chord currently held first, then plain Escape after the start cue.
        let plain = Shortcut::new(None, Code::Escape);
        let held = if button {
            plain
        } else {
            prefs
                .shortcut
                .parse::<Shortcut>()
                .map(|key| Shortcut::new(Some(key.mods), Code::Escape))
                .unwrap_or(plain)
        };
        if app.global_shortcut().register(held).is_ok() {
            escapes.push(held);
        }
        (escapes, (held != plain).then_some(plain))
    };
    #[cfg(windows)]
    let cancelable = true;
    #[cfg(not(windows))]
    let cancelable = !escapes.is_empty();
    let answering = !draft.is_null();
    let label = if answering {
        "Recording answer"
    } else if first {
        "Recording"
    } else {
        "Recording follow-up"
    };
    let escape_delay = Duration::from_millis(prefs.escape_delay.min(250));
    let mut indicator = None;
    let mut interrupted = false;
    let end = loop {
        let input = match trigger.next(rx, indicator.is_none().then_some(delay)) {
            Ok(Some(input)) => input,
            Err(e) => break Err(e),
            Ok(None) if capture.is_err() => break Ok(Input::Release),
            Ok(None) => {
                indicator = Some(feedback::Indicator::new(app, label, cancelable));
                if let Some(id) = target.as_ref().filter(|_| answering) {
                    windows::emit(app, id, "voice-recording", &true.into());
                }
                feedback::sound(true);
                tray::refresh(app);
                #[cfg(not(windows))]
                if let Some(key) = fallback {
                    if app.global_shortcut().register(key).is_ok() {
                        escapes.push(key);
                    }
                }
                continue;
            }
        };
        match input {
            // A wakeup left over from a completed take cannot cancel the next one.
            Input::WindowCancel if !state(app).recording_canceled => continue,
            Input::WindowCancel => break Ok(Input::Cancel),
            #[cfg(windows)]
            Input::MouseHold(..) => continue,
            Input::Button(..) => continue,
            Input::ButtonEnd(label, end) => {
                if button && target.as_ref() == Some(&label) {
                    interrupted = matches!(end, End::Keep);
                    break Ok(match end {
                        End::Cancel => Input::Cancel,
                        _ => Input::Release,
                    });
                }
            }
            Input::Release | Input::Tap if matches!(trigger, Trigger::Button(_)) => continue,
            Input::Tap => break Ok(Input::Cancel),
            Input::Press(..) | Input::Open(_) => continue,
            Input::Release if !button && escape_follows(rx, escape_delay) => {
                break Ok(Input::Cancel)
            }
            event => break Ok(event),
        }
    };
    if let Some(id) = target.as_ref().filter(|_| answering && indicator.is_some()) {
        windows::emit(app, id, "voice-recording", &false.into());
    }
    let take = if matches!(end, Ok(Input::Release)) {
        capture.and_then(|(capture, listener)| {
            Ok(capture.finish(prefs.quality)?.map(|take| (take, listener)))
        })
    } else {
        drop(capture);
        Ok(None)
    };
    #[cfg(not(windows))]
    if !escapes.is_empty() {
        // global-hotkey 0.8 queues XUngrabKey without flushing it. Repeating
        // the last ungrab forces a keycode lookup (round trip) after all real
        // ungrabs. Otherwise Escape can dismiss the whole picker after a take.
        #[cfg(target_os = "linux")]
        escapes.push(*escapes.last().unwrap());
        let _ = app.global_shortcut().unregister_multiple(escapes);
    }
    let canceled = state(app).end_recording();
    windows::release_pins(app);
    if indicator.is_some() {
        tray::refresh(app);
    }
    if canceled || matches!(end?, Input::Cancel) {
        return Ok(());
    }
    if let Some((take, listener)) = take? {
        drop(indicator);
        feedback::sound(false);
        submit(app, target, model, listener, take, interrupted, draft)?
    } else if let Some(indicator) = indicator {
        indicator.quiet();
    }
    Ok(())
}

#[tauri::command]
fn recording_caption(window: tauri::WebviewWindow) -> Option<String> {
    if window.label() != "recording" {
        return None;
    }
    window.title().ok()
}

fn main() {
    let startup = match update::start() {
        Ok(Some(startup)) => startup,
        Ok(None) => return,
        Err(e) => {
            eprintln!("{e:#}");
            #[cfg(windows)]
            rfd::MessageDialog::new()
                .set_title("Voxpane — Update")
                .set_description(format!("{e:#}"))
                .show();
            std::process::exit(1)
        }
    };
    let (tx, rx) = mpsc::channel();
    let builder = resources::register(tauri::Builder::default())
        .manage(tx.clone())
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            settings(app)
        }))
        .plugin(
            tauri_plugin_autostart::Builder::new()
                .app_name("Voxpane")
                .build(),
        );
    // Tao's default foreground Raw Input registration can prevent Windows
    // from delivering WH_KEYBOARD_LL while our own windows have focus.
    // Voxpane only needs normal window events and the low-level hooks.
    #[cfg(windows)]
    let builder = builder.device_event_filter(tauri::DeviceEventFilter::Always);
    #[cfg(not(windows))]
    let builder = builder.plugin(
        tauri_plugin_global_shortcut::Builder::new()
            .with_handler(move |app, key, event| {
                let now = Instant::now();
                let gesture = app.state::<Mutex<gesture::Gesture>>();
                let mut gesture = gesture.lock().unwrap();
                match (key.key, event.state()) {
                    (Code::Escape, ShortcutState::Pressed) => {
                        gesture.cancel();
                        let _ = tx.send(Input::Cancel);
                    }
                    (Code::Escape, _) => {}
                    (_, ShortcutState::Pressed) => {
                        if gesture.down(now) {
                            let _ = tx.send(Input::Press(now, None));
                        }
                    }
                    _ => gesture.up(now, *app.state::<Duration>(), &tx, None, true),
                }
            })
            .build(),
    );
    builder
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Focused(true)) {
                cache::foreground(window.app_handle(), true);
            }
        })
        .invoke_handler(tauri::generate_handler![
            recording_caption,
            windows::snapshot,
            windows::action,
            windows::asset
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            cache::setup(&handle);
            #[cfg(windows)]
            app.manage(win_input::Hooks::start(tx)?);
            #[cfg(not(windows))]
            {
                #[cfg(target_os = "linux")]
                let interval = {
                    use gtk::prelude::GtkSettingsExt;
                    gtk::Settings::default().map(|s| s.gtk_double_click_time() as u64)
                };
                #[cfg(not(target_os = "linux"))]
                let interval = None;
                app.manage(Duration::from_millis(interval.unwrap_or(400)));
                app.manage(Mutex::new(gesture::Gesture::default()));
            }
            let config = app.path().app_config_dir()?.join("settings.json");
            let prefs: Option<Preferences> = std::fs::read(config)
                .ok()
                .and_then(|data| serde_json::from_slice(&data).ok());
            let prefs = prefs.unwrap_or_default();
            let shortcut = windows::bind(&handle, None, &prefs);
            app.manage(Mutex::new(State {
                prefs,
                shortcut_error: shortcut
                    .as_ref()
                    .err()
                    .map(|e| format!("Shortcut unavailable: {e}")),
                ..Default::default()
            }));
            #[cfg(windows)]
            windows::watch_foreground(&handle);
            tray::install(&handle)?;
            let show = connection::setup(&handle)?;
            if show {
                settings(&handle)
            }
            startup.resume(&handle)?;
            std::thread::spawn(move || {
                let _ = feedback::Indicator::prepare(&handle);
                while let Ok(pressed) = rx.recv() {
                    let Some(_activity) = update::Activity::begin(&handle) else {
                        continue;
                    };
                    #[cfg(not(windows))]
                    let pressed = match pressed {
                        Input::Press(now, _) => Input::Press(now, windows::focused(&handle)),
                        Input::Open(_) => Input::Open(windows::focused(&handle)),
                        other => other,
                    };
                    #[cfg(windows)]
                    let mut mouse_done = None;
                    let (target, trigger) = match pressed {
                        Input::Button(id, draft) => (Some(id), Trigger::Button(draft)),
                        #[cfg(windows)]
                        Input::MouseHold(id, draft, done) => {
                            mouse_done = Some(done);
                            (Some(id), Trigger::Mouse(draft))
                        }
                        Input::Open(id) => {
                            if let Err(e) = open_conversation(&handle, id) {
                                notice(&handle, &e.to_string());
                            }
                            continue;
                        }
                        Input::Press(now, id) => {
                            #[cfg(windows)]
                            if id
                                .as_ref()
                                .is_some_and(|k| !state(&handle).cards.contains_key(k))
                            {
                                continue;
                            }
                            (id, Trigger::Hotkey(now))
                        }
                        _ => continue,
                    };
                    let result = record(&handle, &rx, target, trigger);
                    #[cfg(windows)]
                    if let Some(done) = mouse_done {
                        let _ = done.send(());
                    }
                    if let Err(e) = result {
                        if state(&handle).client.is_none() {
                            tray::refresh(&handle);
                            continue;
                        }
                        notice(&handle, &e.to_string());
                        let _ = open(
                            &handle,
                            Card {
                                title: "Recording".into(),
                                status: e.to_string(),
                                ..Default::default()
                            },
                        );
                    }
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Cannot start Voxpane")
        .run(|_app, e| {
            #[cfg(windows)]
            if matches!(e, tauri::RunEvent::Exit) {
                _app.state::<win_input::Hooks>().stop()
            }
            if let tauri::RunEvent::ExitRequested {
                code: None, api, ..
            } = e
            {
                api.prevent_exit()
            }
        });
}
