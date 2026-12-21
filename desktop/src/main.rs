#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod audio;
mod client;
mod connection;
mod content;
mod feedback;
#[cfg(any(windows, test))]
mod gesture;
#[cfg(windows)]
mod passkey;
mod response;
mod update;
#[cfg(any(windows, test))]
mod vault;
#[cfg(windows)]
mod win_input;
mod windows;

use anyhow::{ensure, Context, Result};
use client::{Client, Model, Page};
use eventsource_stream::Eventsource;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{mpsc, Mutex},
    time::Duration,
};
use tauri::{
    menu::{MenuBuilder, MenuItem, Submenu},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager,
};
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
    sounds: bool,
    #[serde(default)]
    always_on_top: bool,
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
            sounds: true,
            always_on_top: false,
        }
    }
}

#[derive(Default)]
struct Card {
    content: content::Content,
    title: String,
    session: Option<String>,
    model: String,
    pages: Vec<Page>,
    status: String,
    busy: bool,
    started: Option<std::time::Instant>,
    pending: Option<tokio::sync::mpsc::Sender<Vec<u8>>>,
    stop: Option<tokio::sync::oneshot::Sender<()>>,
    hidden: bool,
    manual_width: bool,
    manual_height: bool,
    last_width: Option<u32>,
    last_height: Option<u32>,
    laid_out: bool,
    view: update::View,
    restoring: bool,
}

#[derive(Default)]
struct State {
    connection: connection::Session,
    profiles: connection::Profiles,
    switching: bool,
    parked: HashMap<String, Vec<(update::Bounds, update::Popup)>>,
    listener: Option<tauri::async_runtime::JoinHandle<()>>,
    client: Option<Client>,
    models: Vec<Model>,
    prefs: Preferences,
    status: String,
    cards: HashMap<String, Card>,
    pending_restore: Vec<(update::Bounds, update::Popup)>,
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
    let response = timeout(Duration::from_secs(15), api.events()).await??;
    let mut stream = response.bytes_stream().eventsource();
    let first = timeout(Duration::from_secs(15), stream.next())
        .await?
        .context("No server event")??;
    ensure!(
        serde_json::from_str::<Value>(&first.data)?["type"] == "server.connected",
        "Unexpected server event"
    );
    let mut beat = interval(Duration::from_secs(5));
    let mut pulse = tokio::time::Instant::now();
    let mut ready = false;
    loop {
        tokio::select! {
            _=beat.tick()=>{if !state(app).updating {api.presence(client,true).await?;}}
            _=tokio::time::sleep_until(pulse+Duration::from_secs(12))=>anyhow::bail!("Lost heartbeat"),
            next=stream.next()=>{
                let event:Value=serde_json::from_str(&next.context("Stream closed")??.data)?;
                let data=&event["data"];
                match event["type"].as_str(){
                    Some("rpc.voxpane.pulse")=>{
                        pulse=tokio::time::Instant::now();
                        if !ready {
                            let models=timeout(Duration::from_secs(5),api.models()).await??;
                            {let mut s=state(app);s.models=models;s.client=Some(api.clone());}
                            ready=true;
                            status(app,"Ready");
                            update::restore_sessions(app);
                            let labels:Vec<_>=state(app).cards.keys().cloned().collect();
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
                        let accepted=_activity.is_some() && response::title(title) && html.len()<=128*1024 && !html.contains('\0') && html.trim_start().starts_with('<')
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
    if let Err(e) = listen(&app, &connection, &client).await {
        connection::disconnected(&app);
        notice(&app, &format!("Disconnected: {e}"));
    }
}

async fn turn(
    app: &AppHandle,
    label: &str,
    wav: Vec<u8>,
    mut pending: tokio::sync::mpsc::Receiver<Vec<u8>>,
) -> Result<()> {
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
            state(app)
                .cards
                .get_mut(label)
                .context("Card closed")?
                .session = Some(id.clone());
            notify(app, label);
            id
        }
    };
    let mut prompt = api.send(&session, wav).await?;
    // Keep one waiter and one clock per conversation. A steering upload must
    // finish before matching an idle event to the latest accepted prompt.
    loop {
        let wait = api.wait(&session);
        tokio::pin!(wait);
        let mut changed = false;
        loop {
            tokio::select! {
                biased;
                Some(audio)=pending.recv()=>{
                    match api.send(&session,audio).await {
                        Ok(id)=>{prompt=id;changed=true;}
                        Err(e)=>{notice(app,&format!("Follow-up failed: {e}"));}
                    }
                }
                result=&mut wait=>{result?;break}
            }
        }
        if changed {
            continue;
        }
        // Close admission atomically with the last queue check.
        let queued = {
            let mut s = state(app);
            let c = s.cards.get_mut(label).context("Card closed")?;
            if let Ok(audio) = pending.try_recv() {
                Some(audio)
            } else {
                c.pending = None;
                None
            }
        };
        if let Some(audio) = queued {
            prompt = api.send(&session, audio).await?
        } else {
            break;
        }
    }
    let (answer, message, answer_model) = api.answer(&session, &prompt).await?;
    let elapsed = state(app)
        .cards
        .get(label)
        .and_then(|c| c.started)
        .map_or(0., |t| t.elapsed().as_secs_f64());
    if let Some(title) = &answer.rename {
        let _ = api.rename(&session, title).await;
        if let Some(c) = state(app).cards.get_mut(label) {
            c.title = title.clone()
        }
    }
    let mut errors = Vec::new();
    for id in &answer.resume {
        if let Err(e) = windows::restore(app, id).await {
            errors.push(e.to_string())
        }
    }
    let page = api.page(&session, &message, answer).await?;
    if let Some(c) = state(app).cards.get_mut(label) {
        if let Some(mut p) = page {
            p.seconds = elapsed;
            p.model = if answer_model.is_empty() {
                model
            } else {
                answer_model
            };
            c.pages.push(p)
        }
        c.view.index = c.pages.len().saturating_sub(1);
        c.restoring = false;
        c.status = errors.join("\n");
    }
    Ok(())
}

fn submit(app: &AppHandle, target: Option<String>, model: String, wav: Vec<u8>) -> Result<()> {
    let label = if let Some(label) = target {
        let mut s = state(app);
        let card = s.cards.get_mut(&label).context("Card closed")?;
        if let Some(tx) = &card.pending {
            return tx
                .try_send(wav)
                .map_err(|_| anyhow::anyhow!("Follow-up queue full"));
        }
        ensure!(!card.busy, "Finishing the current answer");
        card.busy = true;
        card.status.clear();
        label
    } else {
        let s = state(app);
        ensure!(
            s.models.iter().any(|m| m.supports(&model)),
            "Choose an available audio model in Settings"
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
    let (tx, pending) = tokio::sync::mpsc::channel(4);
    let (stop, canceled) = tokio::sync::oneshot::channel();
    {
        let mut s = state(app);
        let card = s.cards.get_mut(&label).context("Card closed")?;
        card.started = Some(std::time::Instant::now());
        card.pending = Some(tx);
        card.stop = Some(stop);
    }
    notify(app, &label);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let result = tokio::select! {
            result=turn(&app,&label,wav,pending)=>result,
            _=canceled=>{
                let session=state(&app).cards.get(&label).and_then(|c|c.session.clone());
                if let (Ok(api),Some(id))=(connected(&app),session){
                    let _=timeout(Duration::from_secs(3),api.interrupt(&id)).await;
                }
                Ok(())
            }
        };
        let close = if let Some(c) = state(&app).cards.get_mut(&label) {
            c.busy = false;
            c.pending = None;
            c.started = None;
            c.stop = None;
            if let Err(e) = result {
                c.status = e.to_string()
            }
            c.hidden || (c.pages.is_empty() && c.status.is_empty())
        } else {
            false
        };
        if close {
            if let Some(w) = windows::get(&app, &label) {
                let _ = w.destroy();
            }
        } else {
            notify(&app, &label);
        }
    });
    Ok(())
}

enum Input {
    Press,
    #[cfg(windows)]
    Native(Option<String>),
    Release,
    Cancel,
}

fn record(app: &AppHandle, rx: &mpsc::Receiver<Input>, target: Option<String>) -> Result<()> {
    let (target, prefs, model) = {
        let s = state(app);
        ensure!(s.client.is_some(), "Not connected to OpenCode");
        let target = target.filter(|id| {
            s.cards
                .get(id)
                .is_some_and(|c| c.session.is_some() || c.busy)
        });
        if let Some(c) = target.as_ref().and_then(|id| s.cards.get(id)) {
            ensure!(
                !c.busy || c.pending.is_some() && c.stop.is_some(),
                "Finishing the current answer"
            );
            ensure!(
                s.models
                    .iter()
                    .any(|m| m.id == c.model.split('#').next().unwrap()),
                "Select an available model in the card"
            );
        } else {
            ensure!(
                s.prefs.model.is_empty() || s.models.iter().any(|m| m.supports(&s.prefs.model)),
                "Select an available audio model in Settings"
            );
        }
        let model = if s.prefs.model.is_empty() {
            s.models.first().context("No audio models")?.id.clone()
        } else {
            s.prefs.model.clone()
        };
        (target, s.prefs.clone(), model)
    };
    let indicator = feedback::Indicator::new(app);
    let capture = audio::Capture::start(&prefs.mic)?;
    {
        let mut s = state(app);
        s.recording = true;
        s.recording_target = target.clone();
    }
    let mut escapes = Vec::new();
    if !native(&prefs.shortcut) {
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
    }
    indicator.started(
        target.is_some(),
        !escapes.is_empty() || native(&prefs.shortcut),
    );
    if prefs.sounds {
        feedback::sound(true)
    }
    if let Some(tray) = app.tray_by_id("voxpane") {
        let pixels = [225, 48, 75, 255].repeat(16 * 16);
        let _ = tray.set_icon(Some(tauri::image::Image::new_owned(pixels, 16, 16)));
    }
    let deadline = std::time::Instant::now() + audio::LIMIT;
    let end = loop {
        match rx.recv_timeout(deadline.saturating_duration_since(std::time::Instant::now())) {
            Ok(Input::Press) => continue,
            #[cfg(windows)]
            Ok(Input::Native(_)) => continue,
            event => break event,
        }
    };
    drop(indicator);
    let wav = if matches!(end, Ok(Input::Release)) {
        capture.finish()
    } else {
        drop(capture);
        Ok(None)
    };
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

fn native(key: &str) -> bool {
    #[cfg(windows)]
    return win_input::key(key).is_some();
    #[cfg(not(windows))]
    {
        let _ = key;
        false
    }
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
    content::register(tauri::Builder::default())
        .manage(tx.clone())
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            settings(app)
        }))
        .plugin(
            tauri_plugin_autostart::Builder::new()
                .app_name("Voxpane")
                .build(),
        )
        .plugin(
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
        )
        .invoke_handler(tauri::generate_handler![
            recording_caption,
            windows::snapshot,
            windows::action,
            windows::asset
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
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
            if first || shortcut.is_err() || startup.settings || show {
                settings(&handle)
            }
            startup.resume(&handle, client.clone())?;
            std::thread::spawn(move || {
                while let Ok(pressed) = rx.recv() {
                    let target = match pressed {
                        Input::Press => windows::focused(&handle),
                        #[cfg(windows)]
                        Input::Native(id) => {
                            if id
                                .as_ref()
                                .is_some_and(|k| !state(&handle).cards.contains_key(k))
                            {
                                continue;
                            }
                            id
                        }
                        _ => continue,
                    };
                    let Some(_activity) = update::Activity::begin(&handle) else {
                        continue;
                    };
                    if let Err(e) = record(&handle, &rx, target) {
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
        .run(|_, e| {
            #[cfg(windows)]
            if matches!(e, tauri::RunEvent::Exit) {
                win_input::clear()
            }
            if let tauri::RunEvent::ExitRequested {
                code: None, api, ..
            } = e
            {
                api.prevent_exit()
            }
        });
}
