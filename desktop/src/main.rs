#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod audio;
mod cache;
mod client;
mod connection;
mod content;
mod conversation;
mod feedback;
#[cfg(any(windows, test))]
mod gesture;
#[cfg(windows)]
mod passkey;
mod profiles;
mod recording;
mod resources;
mod response;
mod sessions;
#[cfg(any(windows, test))]
mod shortcut;
mod update;
#[cfg(any(windows, test))]
mod vault;
#[cfg(windows)]
mod win_input;
mod windows;

use anyhow::{ensure, Context, Result};
use client::{Client, Model, Page};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    collections::HashMap,
    sync::{mpsc, Arc, Mutex},
    time::Duration,
};
use tauri::{
    menu::{MenuBuilder, MenuItem, Submenu},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager,
};
#[cfg(not(windows))]
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Shortcut, ShortcutState};
use tokio::time::{interval, timeout};
use uuid::Uuid;
use windows::{notify, open, settings};

#[derive(Clone, Serialize, Deserialize)]
struct Preferences {
    shortcut: String,
    model: String,
    mic: String,
    tap: bool,
    forward: u8,
    delay: u64,
    #[serde(default = "default_modifier_delay")]
    modifier_delay: u64,
    sounds: bool,
    #[serde(default)]
    always_on_top: bool,
}
fn default_modifier_delay() -> u64 {
    220
}
impl Default for Preferences {
    fn default() -> Self {
        Self {
            shortcut: "Ctrl+Shift+K".into(),
            model: String::new(),
            mic: String::new(),
            tap: false,
            forward: 0,
            delay: 220,
            modifier_delay: default_modifier_delay(),
            sounds: true,
            always_on_top: false,
        }
    }
}

struct Recording {
    wav: Vec<u8>,
    listener: Option<String>,
    files: Arc<Vec<client::Upload>>,
}

#[derive(Default)]
struct Card {
    content: content::Content,
    files: Arc<Vec<client::Upload>>,
    title: String,
    session: Option<String>,
    model: String,
    pages: Vec<Page>,
    status: String,
    busy: bool,
    started: Option<std::time::Instant>,
    pending: Option<tokio::sync::mpsc::Sender<Recording>>,
    stop: Option<tokio::sync::mpsc::Sender<()>>,
    stopping: bool,
    refresh: Option<tokio::sync::mpsc::Sender<()>>,
    voice: client::VoiceUpdate,
    hidden: bool,
    manual_width: bool,
    manual_height: bool,
    last_width: Option<u32>,
    last_height: Option<u32>,
    prior_height: Option<u32>,
    laid_out: bool,
    view: View,
    // The question on screen, recordings for its parts, and its ID once dismissed.
    draft: serde_json::Value,
    takes: client::Takes,
    dismissed: Option<String>,
}

#[derive(Default)]
struct View {
    pinned: bool,
    index: usize,
    scroll: std::collections::BTreeMap<usize, u32>,
}

#[derive(Default)]
struct State {
    connection: connection::Session,
    profiles: profiles::Profiles,
    switching: bool,
    listener: Option<tauri::async_runtime::JoinHandle<()>>,
    client: Option<Client>,
    models: Vec<Model>,
    listening_model: String,
    prefs: Preferences,
    status: String,
    cards: HashMap<String, Card>,
    restoring: bool,
    recording: bool,
    recording_target: Option<String>,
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
    notify(app, "settings");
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
        notify(&app, "settings");
    });
}
fn status(app: &AppHandle, message: &str) {
    state(app).status = message.into();
    if let Some(item) = app.try_state::<MenuItem<tauri::Wry>>() {
        let _ = item.set_text(message);
    }
    if let Some(tray) = app.tray_by_id("voxpane") {
        let _ = tray.set_tooltip(Some(message));
    }
    notify(app, "settings")
}

async fn listen(app: &AppHandle, api: &Client, client: &str) -> Result<()> {
    let mut stream = api.subscribe().await?;
    let mut beat = interval(Duration::from_secs(5));
    let mut pulse = tokio::time::Instant::now();
    let mut ready = false;
    loop {
        tokio::select! {
            _=beat.tick()=>{if !state(app).updating {api.presence(client,true).await?;}}
            _=tokio::time::sleep_until(pulse+Duration::from_secs(12))=>anyhow::bail!("Lost heartbeat"),
            next=stream.next()=>{
                let event=next.context("Stream closed")??;
                let data=&event["data"];
                if let Some(id)=conversation::changed_session(&event){
                    for c in state(app).cards.values(){
                        if c.session.as_deref().is_some_and(|s| c.voice.tracks(s,id)){
                            c.refresh();
                        }
                    }
                    continue;
                }
                match event["type"].as_str(){
                    Some("rpc.voxpane.pulse")=>{
                        pulse=tokio::time::Instant::now();
                        if !ready {
                            let models=timeout(Duration::from_secs(5),api.models()).await??;
                            {let mut s=state(app);s.models=models;s.client=Some(api.clone());}
                            ready=true;
                            status(app,"Ready");
                            windows::restore_sessions(app);
                            let labels:Vec<_>=state(app).cards.iter().map(|(label,c)|{
                                c.refresh();
                                label.clone()
                            }).collect();
                            for label in labels{notify(app,&label)}
                        }
                    }
                    Some("session.renamed")=>{
                        if let (Some(id),Some(title))=(data["sessionID"].as_str(),data["title"].as_str()){
                            let labels:Vec<_>=state(app).cards.iter_mut().filter(|(_,c)|c.session.as_deref()==Some(id))
                                .map(|(label,c)|{c.title=title.into();label.clone()}).collect();
                            for label in labels{notify(app,&label)}
                        }
                    }
                    Some("rpc.voxpane.card")=>{
                        let _activity=update::Activity::begin(app);
                        let title=data["title"].as_str().unwrap_or_default();
                        let html=data["html"].as_str().unwrap_or_default();
                        let accepted=_activity.is_some() && response::title(title) && html.len()<=response::MAX_CARD_BYTES && !html.contains('\0') && html.trim_start().starts_with('<')
                            && open(app,Card{title:title.into(),pages:vec![Page{html:html.into(),..Default::default()}],..Default::default()}).is_ok();
                        api.rpc("acknowledge",json!({"client":client,"request":data["request"],"accepted":accepted})).await?;
                    }
                    _=>{}
                }
            }
        }
    }
}

async fn network(app: AppHandle, client: String, connection: Client) {
    let mut attempt = 0;
    while let Err(e) = listen(&app, &connection, &client).await {
        if conversation::permanent(&e) || e.is::<client::PresenceConflict>() {
            connection::disconnected(&app);
            notice(&app, &format!("Disconnected: {e}"));
            break;
        }
        if state(&app).client.is_some() {
            attempt = 0;
        }
        connection::offline(&app);
        status(&app, "Reconnecting…");
        tokio::time::sleep(conversation::reconnect_delay(attempt)).await;
        attempt = attempt.saturating_add(1);
    }
}

impl Card {
    fn refresh(&self) {
        if let Some(tx) = &self.refresh {
            let _ = tx.try_send(());
        }
    }

    fn activity(&mut self, busy: bool) {
        self.busy = busy;
        if busy {
            self.started.get_or_insert_with(std::time::Instant::now);
        } else {
            self.started = None;
            self.stopping = false;
        }
    }
}

impl State {
    fn listening_choice(&self) -> &str {
        client::listening_choice(&self.models, &self.listening_model)
    }

    fn listener_for(&self, choice: &str) -> Result<Option<String>> {
        client::listener_for(&self.models, choice, &self.listening_model)
    }
}

async fn upload(app: &AppHandle, label: &str, recording: Recording) -> Result<()> {
    let api = connected(app)?;
    let (session, model) = {
        let s = state(app);
        let card = s.cards.get(label).context("Card closed")?;
        (card.session.clone(), card.model.clone())
    };
    let session = match session {
        Some(id) => id,
        None => {
            let id = api.create(&model).await?;
            {
                let mut s = state(app);
                let card = s.cards.get_mut(label).context("Card closed")?;
                card.session = Some(id.clone());
                if !card.hidden {
                    s.connection.sessions.set_open(&id, true);
                }
            }
            notify(app, label);
            id
        }
    };
    api.send(
        &session,
        &recording.wav,
        recording.listener.as_deref(),
        &recording.files,
        None,
    )
    .await?;
    windows::attachments_sent(app, label, &recording.files);
    api.answer_by_voice(&session).await
}

async fn sync_voice(app: &AppHandle, label: &str) -> Result<()> {
    let api = connected(app)?;
    let (session, after) = {
        let s = state(app);
        let c = s.cards.get(label).context("Card closed")?;
        (
            c.session.clone().context("Missing session")?,
            c.voice.after.clone(),
        )
    };
    let conversation::Changes {
        update,
        pages,
        mut errors,
        resume,
    } = api.changes(&session, &after).await?;
    if connected(app).is_err() || !state(app).cards.contains_key(label) {
        return Ok(());
    }
    for id in resume {
        if let Err(e) = windows::restore(app, &id).await {
            errors.push(e.to_string());
        }
    }
    if let Some(question) = update.question.as_ref() {
        let closed = state(app)
            .cards
            .get(label)
            .filter(|c| c.hidden)
            .map(|c| c.dismissed.as_ref() == Some(&question.id));
        if let Some(dismissed) = closed {
            // Closing the window on a question ends the turn, like Escape in OpenCode.
            // A turn left running in the background should still finish its work.
            let message = (!dismissed).then_some("The user closed the window. Continue without an answer if that is safe. Otherwise state the open question in your answer.");
            api.dismiss(&session, &question.id, message).await?;
        }
    }
    // Publish the fully loaded pages, checkpoint and clock in one snapshot.
    let mut s = state(app);
    if s.client.is_none() {
        return Ok(());
    }
    if let Some(c) = s.cards.get_mut(label) {
        if !pages.is_empty() {
            c.pages.extend(pages);
            c.view.index = c.pages.len() - 1;
        }
        if after != update.after || c.status == "Disconnected" {
            c.status = errors.join("\n")
        }
        // A newly discovered descendant may have finished while loading files,
        // before its events could be routed to this card.
        if update.discovered_owner(&session, &c.voice) {
            c.refresh();
        }
        let queued = c
            .pending
            .as_ref()
            .is_some_and(|tx| tx.capacity() < tx.max_capacity());
        c.activity(update.busy || queued);
        c.voice = update;
    }
    Ok(())
}

// A single consumer orders uploads, interrupts and refreshes for this popup.
// One buffered wakeup covers any events arriving during a snapshot read.
fn observe(app: &AppHandle, label: &str) {
    let (tx, mut pending) = tokio::sync::mpsc::channel(4);
    let (stop, mut canceled) = tokio::sync::mpsc::channel(1);
    let (wake, mut refresh) = tokio::sync::mpsc::channel(1);
    {
        let mut s = state(app);
        let Some(c) = s.cards.get_mut(label) else {
            return;
        };
        if c.session.is_none() && !c.busy {
            return;
        }
        c.pending = Some(tx);
        c.stop = Some(stop);
        c.refresh = Some(wake);
        if c.session.is_some() {
            c.activity(c.voice.busy);
            c.refresh();
        }
    }
    let app = app.clone();
    let label = label.to_owned();
    tauri::async_runtime::spawn(async move {
        let mut retries = 0;
        loop {
            // A completion event can be lost or arrive before the answer is readable.
            let busy = state(&app).cards.get(&label).is_some_and(|c| c.busy);
            let result = tokio::select! {
                biased;
                stop = canceled.recv() => {
                    if stop.is_none() { break }
                    while pending.try_recv().is_ok() {}
                    let session=state(&app).cards.get(&label).and_then(|c|c.session.clone());
                    if let (Ok(api),Some(id))=(connected(&app),session){
                        let _=timeout(Duration::from_secs(3),api.interrupt(&id)).await;
                    }
                    if let Some(c) = state(&app).cards.get_mut(&label) {
                        c.stopping = false;
                        if c.session.is_some() { c.refresh(); continue }
                        c.activity(false);
                    }
                    Ok(())
                }
                audio = pending.recv() => {
                    let Some(audio) = audio else { break };
                    match upload(&app,&label,audio).await {
                        Ok(()) => {
                            if let Some(c) = state(&app).cards.get(&label) { c.refresh() }
                            continue
                        }
                        Err(e) => Err(e),
                    }
                }
                wake = async {
                    if busy {
                        timeout(Duration::from_secs(3), refresh.recv()).await.unwrap_or(Some(()))
                    } else {
                        refresh.recv().await
                    }
                } => {
                    if wake.is_none() { break }
                    let result = sync_voice(&app,&label).await;
                    if result.is_err() && retries < 3 && connected(&app).is_ok() {
                        retries += 1;
                        tokio::time::sleep(Duration::from_millis(250 * retries)).await;
                        if let Some(c) = state(&app).cards.get(&label) { c.refresh() }
                        continue
                    }
                    retries = 0;
                    result
                }
            };
            let close = {
                let mut s = state(&app);
                let Some(c) = s.cards.get_mut(&label) else {
                    break;
                };
                if let Err(e) = result {
                    c.activity(!pending.is_empty());
                    c.status = e.to_string();
                }
                !c.busy && (c.hidden || (c.pages.is_empty() && c.status.is_empty()))
            };
            if close {
                windows::forget_card(&app, &label);
                if let Some(w) = windows::get(&app, &label) {
                    let _ = w.destroy();
                }
                break;
            }
            notify(&app, &label);
        }
    });
}

fn submit(app: &AppHandle, target: Option<String>, model: String, wav: Vec<u8>) -> Result<()> {
    let label = if let Some(label) = target {
        let held = state(app).cards.get_mut(&label).and_then(|card| {
            let question = card.voice.question.as_ref()?;
            let key = question.part(&card.draft)?;
            card.takes.hold(&question.id, key, wav.clone());
            Some(card.draft.clone())
        });
        if let Some(draft) = held {
            windows::emit(app, &label, "question-take", &draft);
            return Ok(());
        }
        label
    } else {
        let s = state(app);
        ensure!(
            s.models.iter().any(|m| m.supports(&model)),
            "Choose an available model in Settings"
        );
        drop(s);
        open(
            app,
            Card {
                title: "OpenCode".into(),
                model,
                busy: true,
                ..Default::default()
            },
        )?
    };
    {
        let mut s = state(app);
        let listener = s.listener_for(&s.cards.get(&label).context("Card closed")?.model)?;
        let card = s.cards.get_mut(&label).context("Card closed")?;
        ensure!(!card.stopping, "Stopping");
        ensure!(
            card.files.is_empty() || Arc::strong_count(&card.files) == 1,
            "Still sending attachments"
        );
        card.pending
            .as_ref()
            .context("No conversation")?
            .try_send(Recording {
                wav,
                listener,
                files: card.files.clone(),
            })
            .map_err(|_| anyhow::anyhow!("Follow-up queue full"))?;
        card.activity(true);
        card.status.clear();
    }
    notify(app, &label);
    Ok(())
}

enum Input {
    Button(String),
    #[cfg(windows)]
    MouseHold(String, tokio::sync::oneshot::Sender<()>),
    ButtonEnd(String, bool),
    #[cfg(not(windows))]
    Press,
    #[cfg(windows)]
    Native(Option<String>),
    Release,
    Cancel,
}

enum Trigger {
    Hotkey,
    Button,
    #[cfg(windows)]
    Mouse,
}

fn record(
    app: &AppHandle,
    rx: &mpsc::Receiver<Input>,
    target: Option<String>,
    trigger: Trigger,
) -> Result<()> {
    let button = !matches!(trigger, Trigger::Hotkey);
    let (target, prefs, model) = {
        let s = state(app);
        ensure!(s.client.is_some(), "Not connected to OpenCode");
        let target = target.filter(|id| {
            s.cards
                .get(id)
                .is_some_and(|c| c.session.is_some() || c.busy)
        });
        ensure!(!button || target.is_some(), "Conversation closed");
        if let Some(c) = target.as_ref().and_then(|id| s.cards.get(id)) {
            ensure!(
                !c.stopping && (!c.busy || c.started.is_some()),
                "Finishing the current answer"
            );
            s.listener_for(&c.model)?;
        }
        let model = if s.prefs.model.is_empty() {
            s.models.first().context("No audio models")?.id.clone()
        } else {
            s.prefs.model.clone()
        };
        if target.is_none() {
            s.listener_for(&model)?;
        }
        (target, s.prefs.clone(), model)
    };
    let indicator = feedback::Indicator::new(app);
    let capture = audio::Capture::start(&prefs.mic)?;
    {
        let mut s = state(app);
        s.recording = true;
        s.recording_target = target.clone();
    }
    #[cfg(not(windows))]
    let escapes = {
        let mut escapes = Vec::new();
        // Global shortcuts match modifiers exactly, including those still held to record.
        let plain = Shortcut::new(None, Code::Escape);
        let held = prefs
            .shortcut
            .parse::<Shortcut>()
            .ok()
            .map(|key| Shortcut::new(Some(key.mods), Code::Escape));
        for key in [Some(plain), held].into_iter().flatten() {
            if !escapes.contains(&key) && app.global_shortcut().register(key).is_ok() {
                escapes.push(key);
            }
        }
        escapes
    };
    #[cfg(windows)]
    let cancelable = true;
    #[cfg(not(windows))]
    let cancelable = !escapes.is_empty();
    let answering = target.as_ref().is_some_and(|id| {
        let s = state(app);
        s.cards.get(id).is_some_and(|c| c.voice.question.is_some())
    });
    let label = match &target {
        Some(_) if answering => "Recording answer",
        Some(_) => "Recording follow-up",
        None => "Recording",
    };
    indicator.started(label, cancelable);
    if let Some(id) = &target {
        windows::emit(app, id, "voice-recording", &true.into());
    }
    if prefs.sounds {
        feedback::sound(true)
    }
    if let Some(tray) = app.tray_by_id("voxpane") {
        let pixels = [225, 48, 75, 255].repeat(16 * 16);
        let _ = tray.set_icon(Some(tauri::image::Image::new_owned(pixels, 16, 16)));
    }
    let deadline = std::time::Instant::now() + audio::LIMIT;
    let end = loop {
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        #[cfg(windows)]
        let remaining = if matches!(trigger, Trigger::Mouse) {
            if let Some(end) = win_input::microphone_end() {
                break Ok(end);
            }
            remaining.min(Duration::from_millis(16))
        } else {
            remaining
        };
        match rx.recv_timeout(remaining) {
            #[cfg(windows)]
            Err(mpsc::RecvTimeoutError::Timeout) if std::time::Instant::now() < deadline => {
                continue;
            }
            #[cfg(windows)]
            Ok(Input::MouseHold(..)) => continue,
            Ok(Input::Button(_)) => continue,
            Ok(Input::ButtonEnd(label, send)) => {
                if button && target.as_ref() == Some(&label) {
                    break Ok(if send { Input::Release } else { Input::Cancel });
                }
            }
            Ok(Input::Release) if button => continue,
            #[cfg(not(windows))]
            Ok(Input::Press) => continue,
            #[cfg(windows)]
            Ok(Input::Native(_)) => continue,
            event => break event,
        }
    };
    drop(indicator);
    if let Some(id) = &target {
        windows::emit(app, id, "voice-recording", &false.into());
    }
    let wav = if matches!(end, Ok(Input::Release)) {
        capture.finish()
    } else {
        drop(capture);
        Ok(None)
    };
    #[cfg(not(windows))]
    for key in escapes {
        let _ = app.global_shortcut().unregister(key);
    }
    if let Some(tray) = app.tray_by_id("voxpane") {
        let _ = tray.set_icon(app.default_window_icon().cloned());
    }
    {
        let mut s = state(app);
        s.recording = false;
        s.recording_target = None;
    }
    if matches!(
        end.context("Recording canceled after five minutes")?,
        Input::Cancel
    ) {
        return Ok(());
    }
    if let Some(wav) = wav? {
        if prefs.sounds {
            feedback::sound(false)
        }
        submit(app, target, model, wav)?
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
            .with_handler(move |_, key, event| {
                let input = match (key.key, event.state()) {
                    (Code::Escape, ShortcutState::Pressed) => Input::Cancel,
                    (Code::Escape, _) => return,
                    (_, ShortcutState::Pressed) => Input::Press,
                    _ => Input::Release,
                };
                let _ = tx.send(input);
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
            let config = app.path().app_config_dir()?.join("settings.json");
            let prefs: Option<Preferences> = std::fs::read(config)
                .ok()
                .and_then(|data| serde_json::from_slice(&data).ok());
            let first = prefs.is_none();
            let prefs = prefs.unwrap_or_default();
            let shortcut = windows::bind(&handle, None, &prefs);
            app.manage(Mutex::new(State {
                prefs,
                shortcut_error: shortcut
                    .as_ref()
                    .err()
                    .map(|e| format!("Shortcut unavailable: {e}")),
                status: "Connecting…".into(),
                ..Default::default()
            }));
            let item = MenuItem::new(app, "Connecting…", false, None::<&str>)?;
            let connections = Submenu::new(app, "Connections", false)?;
            let menu = MenuBuilder::new(app)
                .item(&item)
                .item(&connections)
                .separator()
                .text("settings", "Settings…")
                .text("quit", "Quit")
                .build()?;
            app.manage(item);
            app.manage(connections);
            let client = Uuid::new_v4().to_string();
            let exit_client = client.clone();
            TrayIconBuilder::with_id("voxpane")
                .icon(app.default_window_icon().unwrap().clone())
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, event| {
                    if matches!(
                        event,
                        TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        }
                    ) {
                        settings(tray.app_handle())
                    }
                })
                .on_menu_event(move |app, e| match e.id.as_ref() {
                    "settings" => settings(app),
                    "quit" => {
                        let app = app.clone();
                        let client = exit_client.clone();
                        tauri::async_runtime::spawn(async move {
                            if let Ok(api) = connected(&app) {
                                let _ =
                                    timeout(Duration::from_secs(2), api.presence(&client, false))
                                        .await;
                            }
                            app.exit(0)
                        });
                    }
                    id => {
                        if let Some(id) = id.strip_prefix("connect:") {
                            connection::select(app, id.to_owned());
                        }
                    }
                })
                .build(app)?;
            let show = connection::setup(&handle, client.clone())?;
            if first || shortcut.is_err() || show {
                settings(&handle)
            }
            startup.resume(&handle, client.clone())?;
            std::thread::spawn(move || {
                let _ = feedback::Indicator::prepare(&handle);
                while let Ok(pressed) = rx.recv() {
                    #[cfg(windows)]
                    let mut mouse_done = None;
                    let (target, trigger) = match pressed {
                        Input::Button(id) => (Some(id), Trigger::Button),
                        #[cfg(windows)]
                        Input::MouseHold(id, done) => {
                            mouse_done = Some(done);
                            (Some(id), Trigger::Mouse)
                        }
                        #[cfg(not(windows))]
                        Input::Press => (windows::focused(&handle), Trigger::Hotkey),
                        #[cfg(windows)]
                        Input::Native(id) => {
                            if id
                                .as_ref()
                                .is_some_and(|k| !state(&handle).cards.contains_key(k))
                            {
                                continue;
                            }
                            (id, Trigger::Hotkey)
                        }
                        _ => continue,
                    };
                    let Some(_activity) = update::Activity::begin(&handle) else {
                        continue;
                    };
                    let result = record(&handle, &rx, target, trigger);
                    #[cfg(windows)]
                    if let Some(done) = mouse_done {
                        let _ = done.send(());
                    }
                    if let Err(e) = result {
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
