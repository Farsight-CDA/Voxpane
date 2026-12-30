use crate::{audio, connected, response::ViewSize, state, Card, Input, Preferences};
use anyhow::{bail, ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_autostart::ManagerExt;
#[cfg(not(windows))]
use tauri_plugin_global_shortcut::GlobalShortcutExt;
use uuid::Uuid;

pub mod picker;

// Tauri excludes windows with more than one view from webview_windows().
pub use tauri::Window as Popup;

pub fn get(app: &AppHandle, label: &str) -> Option<Popup> {
    app.get_window(label)
}

pub fn all(app: &AppHandle) -> std::collections::HashMap<String, Popup> {
    app.windows()
}

// Hiding a window doesn't tell WebView2 to stop rendering. Animations would go on
// at the full frame rate.
pub fn hide(w: &Popup) -> tauri::Result<()> {
    w.hide()?;
    #[cfg(windows)]
    for view in w.webviews() {
        view.hide()?;
    }
    Ok(())
}

pub fn show(w: &Popup) -> tauri::Result<()> {
    #[cfg(windows)]
    {
        let app = w.app_handle();
        if let Some(shell) = app.get_webview(w.label()) {
            shell.show()?;
        }
        if let Some(answer) = app.get_webview(&format!("answer-{}", w.label())) {
            // A dialog in the shell needs the answer to stay hidden.
            let covered = state(app)
                .cards
                .get(w.label())
                .is_some_and(|c| c.content.covered());
            if !covered {
                answer.show()?;
            }
        }
    }
    w.show()
}

pub fn forget_card(app: &AppHandle, label: &str) {
    let mut s = state(app);
    if let Some(id) = s.cards.get(label).and_then(|c| c.session.clone()) {
        s.connection.sessions.set_open(&id, false);
    }
}

// Keep a closed window only until its recordings are sent or a Stop has arrived.
fn hide_sending(app: &AppHandle, label: &str) -> bool {
    {
        let mut s = state(app);
        let Some(card) = s.cards.get_mut(label) else {
            return false;
        };
        card.takes.rescue(&card.outbox, None);
        if card.outbox.failed() {
            if !std::mem::replace(&mut card.closing, true) {
                card.status = "This recording was not sent. Close again to discard it.".into();
                drop(s);
                notify(app, label);
                return true;
            }
            card.outbox.clear();
        }
        if card.outbox.is_empty() && !card.stopping {
            drop(s);
            forget_card(app, label);
            return false;
        }
        card.hidden = true;
        if s.recording_target.as_deref() == Some(label) {
            s.cancel_recording(&app.state());
        }
    }
    forget_card(app, label);
    let _ = picker::close(app, label);
    if let Some(w) = get(app, label) {
        let _ = hide(&w);
    }
    true
}

// Bring back a hidden popup without taking the focus.
pub fn reveal(app: &AppHandle, label: &str) {
    {
        let mut s = state(app);
        if let Some(id) = s.cards.get_mut(label).and_then(|c| {
            c.refresh();
            c.session.clone()
        }) {
            s.connection.sessions.set_open(&id, true);
        }
    }
    let front = front(app, Some(label));
    if let Some(w) = get(app, label) {
        let _ = show(&w);
        if front.is_some() {
            bring_forward(app, label, front);
        }
    }
}

// The runtime can miss that a window with two webviews lost the focus, and then
// reports it as focused until the user returns to it.
#[cfg(windows)]
fn in_use(w: &Popup) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
    w.hwnd()
        .is_ok_and(|hwnd| hwnd.0 == unsafe { GetForegroundWindow() })
}

#[cfg(not(windows))]
fn in_use(w: &Popup) -> bool {
    w.is_focused().unwrap_or(false)
}

// The card being recorded into, or else the focused one. Others coming forward
// on their own stay behind it.
fn front(app: &AppHandle, except: Option<&str>) -> Option<String> {
    let (target, cards) = {
        let s = state(app);
        let cards: Vec<_> = s
            .cards
            .iter()
            .filter(|(_, c)| !c.hidden)
            .map(|(label, c)| (label.clone(), c.view.picker.is_some()))
            .collect();
        (s.recording_target.clone(), cards)
    };
    target
        .or_else(|| {
            cards.into_iter().find_map(|(label, picker)| {
                let focused = picker || get(app, &label).is_some_and(|w| in_use(&w));
                focused.then_some(label)
            })
        })
        .filter(|label| except != Some(label))
}

// Raise a popup without activating it, directly behind the front card if there is one.
fn bring_forward(app: &AppHandle, label: &str, front: Option<String>) {
    let (front, pinned) = {
        let s = state(app);
        let pinned = |label: &str| s.cards.get(label).is_some_and(|c| c.view.pinned);
        // Another window group already determines the order. Inserting a normal
        // window behind a topmost one could make it topmost, too.
        let front = front.filter(|front| pinned(front) == pinned(label));
        (front, pinned(label))
    };
    #[cfg(not(windows))]
    let _ = pinned;
    let Some(popup) = get(app, label) else { return };
    let front = front.and_then(|label| get(app, &label));
    // Queue behind show and pin changes on the owning thread.
    let _ = app.run_on_main_thread(move || {
        #[cfg(windows)]
        {
            use windows_sys::Win32::UI::WindowsAndMessaging::{
                GetWindowLongW, IsIconic, SetWindowPos, GWL_EXSTYLE, HWND_TOP, HWND_TOPMOST,
                SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, WS_EX_TOPMOST,
            };
            // Behind a normal window, a pinned one would silently lose its pin.
            // Behind a minimized one, it could end up below all others.
            let after = front
                .and_then(|w| w.hwnd().ok())
                .map(|hwnd| hwnd.0)
                .filter(|&hwnd| unsafe {
                    let topmost = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32 & WS_EX_TOPMOST != 0;
                    topmost == pinned && IsIconic(hwnd) == 0
                })
                .unwrap_or(if pinned { HWND_TOPMOST } else { HWND_TOP });
            if let Ok(handle) = popup.hwnd() {
                unsafe {
                    SetWindowPos(
                        handle.0,
                        after,
                        0,
                        0,
                        0,
                        0,
                        SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE,
                    );
                }
            }
        }
        #[cfg(target_os = "linux")]
        {
            use gtk::prelude::WidgetExt;
            let native = |w: &Popup| w.gtk_window().ok()?.window();
            if let (Some(popup), Some(front)) = (native(&popup), front.as_ref().and_then(native)) {
                popup.restack(Some(&front), false);
            }
        }
        #[cfg(not(any(windows, target_os = "linux")))]
        let _ = (popup, front);
    });
}

// Windows of other apps coming to the front release waiting pins, too.
#[cfg(windows)]
pub fn watch_foreground(app: &AppHandle) {
    use windows_sys::Win32::{
        Foundation::HWND,
        UI::{
            Accessibility::{SetWinEventHook, HWINEVENTHOOK},
            WindowsAndMessaging::{EVENT_SYSTEM_FOREGROUND, WINEVENT_OUTOFCONTEXT},
        },
    };
    static APP: std::sync::OnceLock<AppHandle> = std::sync::OnceLock::new();
    unsafe extern "system" fn changed(
        _: HWINEVENTHOOK,
        _: u32,
        _: HWND,
        _: i32,
        _: i32,
        _: u32,
        _: u32,
    ) {
        if let Some(app) = APP.get() {
            // This can run while the event loop is inside another call.
            tauri::async_runtime::spawn(async move { release_pins(app) });
        }
    }
    let _ = APP.set(app.clone());
    // Windows removes the hook when this thread exits.
    unsafe {
        SetWinEventHook(
            EVENT_SYSTEM_FOREGROUND,
            EVENT_SYSTEM_FOREGROUND,
            std::ptr::null_mut(),
            Some(changed),
            0,
            0,
            WINEVENT_OUTOFCONTEXT,
        );
    }
}

// The front card changed. Reconsider the pins that had to wait for it.
pub fn release_pins(app: &AppHandle) {
    let waiting: Vec<_> = state(app)
        .cards
        .iter()
        .filter(|(_, c)| c.view.pin_waiting)
        .map(|(label, _)| label.clone())
        .collect();
    for label in waiting {
        notify(app, &label);
    }
}

fn suggested_width(scale: f64, available: u32, size: ViewSize) -> u32 {
    match size {
        ViewSize::Small => (520. * scale).round() as u32,
        ViewSize::Large => available * 7 / 10,
        ViewSize::Full => available,
    }
    .max((320. * scale) as u32)
    .min(available)
}

#[test]
fn view_widths_follow_monitor_scale_and_work_area() {
    assert_eq!(suggested_width(1., 1920, ViewSize::default()), 520);
    assert_eq!(suggested_width(1.5, 1920, ViewSize::Small), 780);
    assert_eq!(suggested_width(1.5, 1920, ViewSize::Large), 1344);
    assert_eq!(suggested_width(1.5, 1920, ViewSize::Full), 1920);
    assert_eq!(suggested_width(1., 400, ViewSize::Small), 400);
    assert_eq!(suggested_width(1., 400, ViewSize::Large), 320);
}

// The size a window was last given.
pub struct LaidOut {
    size: tauri::PhysicalSize<u32>,
    scale: f64,
    at: std::time::Instant,
    placed: bool,
}

impl Card {
    // Dragging an edge reports itself. Snapping a window or resizing it through
    // the window manager only shows in its size.
    fn find_manual_size(&mut self, now: tauri::PhysicalSize<u32>, scale: f64) {
        let Some(last) = self.laid_out.as_ref().filter(|last| {
            // The window manager may not have applied the latest size yet, and
            // a display with another scale changes the size on its own.
            last.at.elapsed() > std::time::Duration::from_secs(1) && last.scale == scale
        }) else {
            return;
        };
        if now.width >= 320 && now.height >= 96 {
            self.manual_width |= last.size.width.abs_diff(now.width) > 2;
            self.manual_height |= last.size.height.abs_diff(now.height) > 2;
        }
    }

    fn resized_by_user(&mut self, edge: &str) {
        self.manual_width |= edge.contains("East") || edge.contains("West");
        self.manual_height |= edge.contains("North") || edge.contains("South");
    }
}

#[test]
fn only_the_user_makes_a_size_manual() {
    let size = |width, height| tauri::PhysicalSize { width, height };
    let manual = |scale, age, now| {
        let mut card = Card {
            laid_out: Some(LaidOut {
                size: size(520, 284),
                scale: 1.,
                at: std::time::Instant::now() - std::time::Duration::from_millis(age),
                placed: true,
            }),
            ..Default::default()
        };
        card.find_manual_size(now, scale);
        (card.manual_width, card.manual_height)
    };
    assert_eq!(manual(1., 5000, size(521, 283)), (false, false));
    assert_eq!(manual(1., 5000, size(520, 600)), (false, true));
    assert_eq!(manual(1., 5000, size(960, 1032)), (true, true));
    // Not applied yet, moved to another display, minimized.
    assert_eq!(manual(1., 0, size(520, 96)), (false, false));
    assert_eq!(manual(1.5, 5000, size(780, 426)), (false, false));
    assert_eq!(manual(1., 5000, size(0, 0)), (false, false));
    let mut card = Card::default();
    card.resized_by_user("South");
    assert_eq!((card.manual_width, card.manual_height), (false, true));
    card.resized_by_user("NorthWest");
    assert!(card.manual_width);
}

// The width a window will have for the answer that is loading, unless it keeps its own.
// The answer can then report the right height before the window changes.
pub fn next_width(w: &Popup, index: usize) -> Result<Option<f64>> {
    if w.is_maximized()? {
        return Ok(None);
    }
    let Some(m) = w.current_monitor()? else {
        return Ok(None);
    };
    let (scale, now) = (m.scale_factor(), w.inner_size()?);
    let frame = w.outer_size()?.width.saturating_sub(now.width);
    let available = m.work_area().size.width.saturating_sub(frame).max(1);
    let mut s = state(w.app_handle());
    let card = s.cards.get_mut(w.label()).context("Card closed")?;
    card.find_manual_size(now, scale);
    let size = card.pages.get(index).map(|p| p.size).unwrap_or_default();
    Ok((!card.manual_width).then(|| suggested_width(scale, available, size) as f64 / scale))
}

// Use physical coordinates throughout so dragging to a different DPI doesn't
// multiply the desktop origin by the new monitor's scaling factor.
fn layout(w: &Popup, v: &Value) -> Result<()> {
    // Resizing would restore the window and count its size as chosen by the user.
    if w.is_maximized()? {
        return Ok(());
    }
    let app = w.app_handle();
    let Some(m) = w.current_monitor()? else {
        return Ok(());
    };
    let area = m.work_area();
    let scale = m.scale_factor();
    // set_size takes client dimensions. Feeding the Windows shadow/border
    // back into it on every ResizeObserver notification grows the window.
    let old = w.inner_size()?;
    let outer = w.outer_size()?;
    let frame_width = outer.width.saturating_sub(old.width);
    let frame_height = outer.height.saturating_sub(old.height);
    let available = area.size.width.saturating_sub(frame_width).max(1);
    let pos = w.outer_position()?;
    let index = v["index"].as_u64().unwrap_or(0) as usize;
    let (width, height, first) = {
        let mut s = state(app);
        let card = s.cards.get_mut(w.label()).context("Card closed")?;
        card.find_manual_size(old, scale);
        let size = card.pages.get(index).map(|p| p.size).unwrap_or_default();
        let width = if !card.manual_width && (v["page"] == true || card.laid_out.is_none()) {
            suggested_width(scale, available, size)
        } else if old.width < 320 {
            return Ok(());
        } else {
            old.width.min(available)
        };
        let height = if card.manual_height {
            old.height
        } else if size == ViewSize::Full {
            area.size.height.saturating_sub(frame_height).max(1)
        } else {
            ((v["height"].as_f64().context("Missing height")?.max(96.) * scale).ceil() as u32)
                .min(area.size.height * 2 / 3)
        };
        let first = card.laid_out.as_ref().is_none_or(|last| !last.placed);
        let size = tauri::PhysicalSize::new(width, height);
        let unchanged = |last: &LaidOut| last.size == size && last.scale == scale;
        card.laid_out = Some(LaidOut {
            size,
            scale,
            at: card
                .laid_out
                .take_if(|last| unchanged(last))
                .map_or_else(std::time::Instant::now, |last| last.at),
            // A pre-map GTK allocation has no useful desktop position yet.
            placed: old.width >= 320 && old.height >= 96,
        });
        (width, height, first)
    };
    let (left, top) = (area.position.x, area.position.y);
    let right = left + available.saturating_sub(width) as i32;
    let bottom = top
        + area
            .size
            .height
            .saturating_sub(frame_height)
            .saturating_sub(height) as i32;
    let mut x = (pos.x + (old.width as i32 - width as i32) / 2).clamp(left, right);
    let mut y = pos.y.clamp(top, bottom);
    if first {
        x = left + (right - left) / 2;
        y = top + (bottom - top) / 2;
        let others: Vec<_> = all(app)
            .into_iter()
            .filter(|(k, other)| {
                k != w.label()
                    && k != "settings"
                    && k != "recording"
                    && k != "tray"
                    && !k.starts_with("picker-")
                    && other.is_visible().unwrap_or(false)
            })
            .filter_map(|(_, other)| Some((other.outer_position().ok()?, other.outer_size().ok()?)))
            .collect();
        let gap = (16. * scale) as i32;
        let step = (36. * scale) as i32;
        if let Some(free) = [x, right - gap, left + gap].into_iter().find(|&a| {
            a >= left
                && a <= right
                && !others.iter().any(|(p, s)| {
                    a < p.x + s.width as i32
                        && a + width as i32 > p.x
                        && y < p.y + s.height as i32
                        && y + height as i32 > p.y
                })
        }) {
            x = free
        } else if let Some(next) = (top + gap..=bottom)
            .step_by(step as usize)
            .find(|a| others.iter().all(|(p, _)| (p.y - *a).abs() >= step))
        {
            y = next;
            x = (x + y - top).min(right);
        }
    }
    if old.width != width || old.height != height {
        w.set_size(tauri::PhysicalSize::new(width, height))?;
    }
    if (first || old.width != width || old.height != height) && (pos.x != x || pos.y != y) {
        w.set_position(tauri::PhysicalPosition::new(x, y))?;
    }
    Ok(())
}

async fn download(w: &Popup, value: &Value) -> Result<()> {
    let path = value["path"].as_str().context("Missing path")?.to_owned();
    let index = value["index"].as_u64().context("Missing page")? as usize;
    let (api, snapshot) = {
        let s = state(w.app_handle());
        let c = s.cards.get(w.label()).context("Card closed")?;
        let p = c.pages.get(index).context("Unknown answer")?;
        (
            s.client.clone().context("Disconnected")?,
            p.snapshot.clone(),
        )
    };
    let download = api.download(&snapshot, &path)?;
    let name = path.rsplit('/').next().unwrap().to_owned();
    let parent = w.clone();
    let destination = tauri::async_runtime::spawn_blocking(move || {
        rfd::FileDialog::new()
            .set_parent(&parent)
            .set_file_name(name)
            .save_file()
    })
    .await?;
    if let Some(file) = destination {
        let parent = file.parent().context("Missing destination directory")?;
        let mut local = tempfile::NamedTempFile::new_in(parent)?;
        download.save(local.as_file_mut()).await?;
        local.as_file().sync_all()?;
        local.persist(file)?;
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn focused(app: &AppHandle) -> Option<String> {
    let windows = all(app);
    // XGrabKey temporarily removes GTK's active flag while the shortcut is held.
    // X11 still reports which top-level window owns the keyboard focus.
    #[cfg(target_os = "linux")]
    if let Ok((conn, _)) = x11rb::connect(None) {
        use raw_window_handle::{HasWindowHandle, RawWindowHandle};
        use x11rb::protocol::xproto::ConnectionExt;
        if let Ok(focus) = conn.get_input_focus().ok()?.reply() {
            let mut xid = focus.focus;
            while xid > 1 {
                for (id, w) in &windows {
                    if let Ok(h) = w.window_handle() {
                        if matches!(h.as_raw(), RawWindowHandle::Xlib(x) if x.window == std::ffi::c_ulong::from(xid))
                        {
                            return Some(id.strip_prefix("picker-").unwrap_or(id).to_owned());
                        }
                    }
                }
                let tree = conn.query_tree(xid).ok()?.reply().ok()?;
                if tree.parent == tree.root {
                    break;
                }
                xid = tree.parent;
            }
        }
    }
    windows
        .into_iter()
        .find(|(_, w)| w.is_focused().unwrap_or(false))
        .map(|(id, _)| id.strip_prefix("picker-").unwrap_or(&id).to_owned())
}

// The shell and answer are separate webviews sharing one native focus state.
pub fn set_card_focus(view: &tauri::Webview, focused: bool) {
    let focused = focused
        || state(view.app_handle())
            .cards
            .get(view.window().label())
            .is_some_and(|c| c.view.picker.is_some());
    let _ = view.eval(format!(
        "document.documentElement.toggleAttribute('data-voxpane-focused', {focused})"
    ));
}

pub fn notify(app: &AppHandle, label: &str) {
    if let Some(window) = app.get_webview(label) {
        let _ = window.eval("window.refresh?.()");
    }
}

pub fn notify_cards(app: &AppHandle) {
    let labels: Vec<_> = state(app).cards.keys().cloned().collect();
    for label in labels {
        notify(app, &label);
    }
}

pub fn emit(app: &AppHandle, label: &str, event: &str, detail: &Value) {
    if let Some(view) = app.get_webview(label) {
        let _ = view.eval(format!(
            "window.dispatchEvent(new CustomEvent('{event}',{{detail:{detail}}}))"
        ));
    }
}

fn builder<'a>(
    app: &'a AppHandle,
    label: &str,
    page: &str,
) -> WebviewWindowBuilder<'a, tauri::Wry, AppHandle> {
    WebviewWindowBuilder::new(app, label, WebviewUrl::App(page.into()))
        // WebKitGTK loses Tauri's custom protocol on subsequent private contexts.
        .incognito(cfg!(windows))
        .on_navigation(|url| {
            matches!(
                (url.scheme(), url.host_str()),
                ("tauri", Some("localhost")) | ("http" | "https", Some("tauri.localhost"))
            ) || url.as_str() == "about:blank"
        })
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
}

pub fn settings(app: &AppHandle) {
    settings_page(app, "default")
}

pub fn settings_page(app: &AppHandle, page: &'static str) {
    state(app).settings_page = Some(page);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Some(w) = app.get_webview_window("settings") {
            let _ = w.unminimize();
            let _ = w.set_focus();
            let _ = w.eval("window.refresh?.(null,true)");
        } else if let Err(e) = builder(&app, "settings", "index.html")
            .title("Voxpane — Settings")
            .decorations(false)
            .resizable(false)
            .inner_size(680., 550.)
            .center()
            .build()
        {
            crate::notice(&app, &e.to_string());
        }
    });
}

impl crate::State {
    fn session_label(&self, id: &str) -> Option<String> {
        self.cards
            .iter()
            .find(|(_, c)| c.session.as_deref() == Some(id))
            .map(|(label, _)| label.clone())
    }

    // A normal front card would disappear behind a newly pinned one, and the
    // card being recorded into must not fall behind others. Both changes wait.
    fn next_pin(&self, label: &str, front: Option<&str>) -> Option<bool> {
        let card = self.cards.get(label)?;
        let desired = card.desired_pin();
        let waits = if desired {
            !card.view.pinned && self.covers(label, front)
        } else {
            card.view.pinned && self.recording_target.as_deref() == Some(label)
        };
        Some(desired != waits)
    }

    fn covers(&self, label: &str, front: Option<&str>) -> bool {
        front
            .filter(|front| *front != label)
            .and_then(|front| self.cards.get(front))
            .is_some_and(|c| !c.view.pinned)
    }

    fn register_card(&mut self, label: &str, card: Card) -> Option<String> {
        if let Some(existing) = card
            .session
            .as_deref()
            .and_then(|id| self.session_label(id))
        {
            return Some(existing);
        }
        self.cards.insert(label.to_owned(), card);
        None
    }
}

pub fn open(app: &AppHandle, card: Card) -> Result<String> {
    let front = front(app, None);
    open_behind(app, card, front)
}

fn open_behind(app: &AppHandle, mut card: Card, front: Option<String>) -> Result<String> {
    let composing = card.composing();
    // The user explicitly opens this window to configure the first message.
    let front = front.filter(|_| !composing);
    card.view.index = card.pages.len().saturating_sub(1);
    {
        let s = state(app);
        card.view.fixed_pin = s.prefs.always_on_top;
        let desired = card.desired_pin();
        card.view.pin_waiting = desired && s.covers("", front.as_deref());
        card.view.pinned = desired && !card.view.pin_waiting;
    }
    let raise_once = card.busy && card.session.is_none() && !card.view.pinned;
    let raise = raise_once || (front.is_some() && (card.view.pinned || card.view.pin_waiting));
    // Reserve the first-answer area before the webview sends its first layout.
    let initial_height = if card.busy && card.pages.is_empty() {
        46. + 190. + 48.
    } else {
        158.
    };
    let label = Uuid::new_v4().to_string();
    let monitor = app
        .cursor_position()
        .and_then(|p| app.monitor_from_point(p.x, p.y))
        .ok()
        .flatten();
    let mut b = builder(app, &label, "index.html")
        .on_page_load(|view, load| {
            if load.event() == tauri::webview::PageLoadEvent::Finished {
                set_card_focus(view.as_ref(), view.is_focused().unwrap_or(false));
            }
        })
        .title(&card.title)
        .on_document_title_changed(|window, title| {
            let _ = window.set_title(&title);
        })
        .min_inner_size(320., 96.)
        .shadow(false)
        .inner_size(520., initial_height)
        .decorations(false)
        .visible(false)
        .always_on_top(card.view.pinned)
        .focused(composing)
        .focusable(composing);
    if let Some(m) = monitor {
        let area = m.work_area();
        let size = card.pages.last().map(|p| p.size).unwrap_or_default();
        let width = suggested_width(m.scale_factor(), area.size.width, size) as f64;
        let height = if size == ViewSize::Full {
            area.size.height as f64
        } else {
            initial_height * m.scale_factor()
        };
        b = b
            .inner_size(width / m.scale_factor(), height / m.scale_factor())
            .position(
                (area.position.x as f64 + (area.size.width as f64 - width) / 2.) / m.scale_factor(),
                (area.position.y as f64 + (area.size.height as f64 - height) / 2.)
                    / m.scale_factor(),
            );
    }
    #[cfg(windows)]
    let conversation = !card.model.is_empty();
    if let Some(existing) = state(app).register_card(&label, card) {
        return Ok(existing);
    }
    let w = match b.build() {
        Ok(w) => w,
        Err(e) => {
            state(app).cards.remove(&label);
            return Err(e.into());
        }
    };
    let key = label.clone();
    let handle = app.clone();
    #[cfg(windows)]
    let hwnd = w.hwnd()?.0 as isize;
    #[cfg(windows)]
    if conversation {
        app.state::<crate::win_input::Hooks>()
            .track(hwnd, Some(key.clone()));
    }
    w.on_window_event(move |event| {
        if let tauri::WindowEvent::Focused(focused) = event {
            if *focused {
                let mut s = state(&handle);
                if let Some(id) = s
                    .cards
                    .get(&key)
                    .filter(|c| !c.hidden)
                    .and_then(|c| c.session.clone())
                {
                    s.connection.sessions.set_open(&id, true);
                }
            }
            if let Some(window) = handle.get_window(&key) {
                for view in window.webviews() {
                    set_card_focus(&view, *focused);
                }
            }
            release_pins(&handle);
        }
        if matches!(
            event,
            tauri::WindowEvent::Moved(_)
                | tauri::WindowEvent::Resized(_)
                | tauri::WindowEvent::ScaleFactorChanged { .. }
        ) {
            if let Some(window) = handle.get_window(&key) {
                if !matches!(event, tauri::WindowEvent::Moved(_)) {
                    let _ = crate::content::resize(&window);
                }
                let _ = picker::position(&window);
            }
        }
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            let updating = state(&handle).updating;
            if updating || hide_sending(&handle, &key) {
                api.prevent_close();
            }
        }
        if matches!(event, tauri::WindowEvent::Destroyed) {
            let _ = picker::close(&handle, &key);
            #[cfg(windows)]
            handle.state::<crate::win_input::Hooks>().track(hwnd, None);
            let mut s = state(&handle);
            if s.recording_target.as_ref() == Some(&key) {
                s.cancel_recording(&handle.state());
            }
            s.cards.remove(&key);
            drop(s);
            crate::WAKE.notify_one();
            release_pins(&handle);
        }
    });
    // Follow a conversation that was opened with its current state.
    if let Some(c) = state(app).cards.get_mut(&label) {
        if c.session.is_some() {
            c.activity(c.voice.busy);
            crate::WAKE.notify_one();
        }
    }
    w.show()?;
    if composing {
        w.set_focus()?;
        return Ok(label);
    }
    if raise {
        bring_forward(app, &label, front);
    }
    // Let the window manager map the non-activating popup before allowing clicks
    // to focus it for a follow-up. Enabling focus immediately steals it on X11.
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        let _ = w.set_focusable(true);
    });
    Ok(label)
}

pub fn restore_sessions(app: &AppHandle) {
    let Some(activity) = crate::update::Activity::begin(app) else {
        return;
    };
    let pending = {
        let mut s = state(app);
        if s.restoring {
            return;
        }
        s.restoring = true;
        s.connection
            .sessions
            .ids
            .iter()
            .rev()
            .filter(|id| s.session_label(id).is_none())
            .cloned()
            .collect::<Vec<_>>()
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let _activity = activity;
        for id in pending {
            if !state(&app).connection.sessions.ids.contains(&id) {
                continue;
            }
            if let Err(e) = load_session(&app, &id, None).await {
                crate::notice(&app, &format!("Cannot restore conversation: {e}"));
            }
        }
        state(&app).restoring = false;
    });
}

// The conversation that asked for it may be covered, but no other one in use.
pub async fn restore(app: &AppHandle, id: &str, from: &str) -> Result<()> {
    load_session(app, id, Some(from)).await
}

// The button does what the command would have done live.
async fn resume(window: &Popup, index: usize) -> Result<()> {
    let (app, label) = (window.app_handle(), window.label());
    let ids = state(app)
        .cards
        .get(label)
        .and_then(|c| c.pages.get(index))
        .map(|p| p.resume.clone())
        .context("Unknown answer")?;
    let mut result = Ok(());
    for id in &ids {
        if let Err(e) = restore(app, id, label).await {
            result = Err(e);
        }
    }
    result?;
    let spent = state(app).cards.get(label).is_some_and(|c| {
        !c.busy
            && c.outbox.is_empty()
            && c.voice.question.is_none()
            && c.pages.iter().all(|p| p.blank)
            && !ids.iter().any(|id| c.session.as_ref() == Some(id))
    });
    if spent && !hide_sending(app, label) {
        window.destroy()?;
    }
    Ok(())
}

async fn load_session(app: &AppHandle, id: &str, from: Option<&str>) -> Result<()> {
    let startup = from.is_none();
    let existing = state(app).session_label(id);
    if let Some(w) = existing.and_then(|k| get(app, &k)) {
        if startup {
            return Ok(());
        }
        if let Some(c) = state(app).cards.get_mut(w.label()) {
            c.hidden = false;
            c.refresh();
        }
        state(app).connection.sessions.set_open(id, true);
        let front = front(app, from).filter(|front| front != w.label());
        show(&w)?;
        if front.is_some() {
            bring_forward(app, w.label(), front);
        } else {
            w.unminimize()?;
            w.set_focus()?;
        }
        return Ok(());
    }
    let api = connected(app)?;
    let Some(loaded) = api.load(id).await? else {
        state(app).connection.sessions.set_open(id, false);
        ensure!(startup, "This conversation was deleted");
        return Ok(());
    };
    if startup && !state(app).connection.sessions.ids.iter().any(|s| s == id) {
        return Ok(());
    }
    let voice = loaded.update;
    let front = front(app, from);
    open_behind(
        app,
        Card {
            title: voice.title.clone(),
            session: Some(id.into()),
            outbox: crate::Outbox::new(Some(id.into()), voice.model.clone()),
            model: voice.model.clone(),
            busy: voice.busy,
            pages: loaded.pages,
            voice,
            ..Default::default()
        },
        front,
    )?;
    if !startup {
        state(app).connection.sessions.set_open(id, true);
    }
    Ok(())
}

fn reconcile_pin(window: &Popup) {
    let (app, label) = (window.app_handle(), window.label());
    let front = front(app, None);
    let (pinned, changed, newly_waiting) = {
        let mut s = state(app);
        let Some(pinned) = s.next_pin(label, front.as_deref()) else {
            return;
        };
        let Some(card) = s.cards.get_mut(label) else {
            return;
        };
        let waiting = card.desired_pin() != pinned;
        let before = std::mem::replace(&mut card.view.pin_waiting, waiting);
        (
            pinned,
            card.view.pinned != pinned,
            waiting && !before && !pinned,
        )
    };
    if changed {
        if window.set_always_on_top(pinned).is_err() {
            return;
        }
        // Tao queues this on GTK. Apply it before restacking.
        #[cfg(target_os = "linux")]
        if let Ok(w) = window.gtk_window() {
            use gtk::prelude::GtkWindowExt;
            w.set_keep_above(pinned);
        }
        if let Some(card) = state(app).cards.get_mut(label) {
            card.view.pinned = pinned;
        }
    }
    let front = front.filter(|front| front != label);
    if front.is_some() && (newly_waiting || (changed && pinned)) {
        bring_forward(app, label, front);
    } else if changed {
        // Others can now be pinned behind this one.
        release_pins(app);
    }
}

#[tauri::command]
pub fn snapshot(
    window: Popup,
    webview: tauri::Webview,
    index: Option<usize>,
    shown: Option<usize>,
) -> Result<Value, String> {
    if webview.label() != window.label() {
        return Err("Shell only".into());
    }
    let mut s = state(window.app_handle());
    if let Some(owner) = window.label().strip_prefix("picker-") {
        let card = s.cards.get(owner).ok_or("Card closed")?;
        return Ok(json!({
            "session": card.session.as_deref().unwrap_or(owner),
            "models": s.catalog.models,
            "model": card.model,
            "listeningModel": s.listener(),
            "levels": card.view.levels,
        }));
    }
    if window.label() == "tray" {
        return Ok(
            json!({"tray":crate::tray::status(&s),"notice":s.notice,"profiles":s.profiles.entries}),
        );
    }
    if window.label() == "settings" {
        let page = s.settings_page.take();
        let target = s.settings_switch.take();
        return Ok(
            json!({"settings":s.prefs,"windows":cfg!(windows),"status":s.shortcut_error.as_ref().or(s.notice.as_ref()).map_or("",String::as_str),"models":s.catalog.models,"connected":s.client.is_some(),
                "tray":crate::tray::status(&s),"pairing":s.progress.pairing.failure,"settingsPage":page,"switchTo":target,
                "profiles":s.profiles,"connectionId":s.connection.id,"listeningModel":s.listener(),
                "local":s.connection.local,"sessionOnly":s.connection.session_only,
                "server":s.connection.server,"saved":s.connection.saved,"active":s.connection.active}),
        );
    }
    // Reconcile on the shell thread, without showing or activating the window.
    let card = s.cards.get_mut(window.label()).ok_or("Unknown window")?;
    card.settle_pin();
    if card.desired_pin() != card.view.pinned || card.view.pin_waiting {
        drop(s);
        reconcile_pin(&window);
        s = state(window.app_handle());
    }
    let card = s.cards.get(window.label()).ok_or("Unknown window")?;
    let index = index
        .unwrap_or(card.view.index)
        .min(card.pages.len().saturating_sub(1));
    // Answers never change. Leave out the HTML of the one on screen.
    let page = card.pages.get(index).map(|p| {
        json!({"title":p.title,"model":p.model,"seconds":p.seconds,
            "html":(shown != Some(index)).then_some(&p.html)})
    });
    Ok(
        json!({"title":card.title,"status":card.status,"outage":crate::tray::outage(&s),"busy":card.busy,"model":card.model,"windows":cfg!(windows),
        "pinned":card.view.pinned,"manualPin":card.view.manual_pin.is_some(),"listeningModel":s.listener(),
        "composing":card.composing(),
        "progress":card.voice.progress,"failedTurn":card.failed_turn.as_ref().filter(|_| !card.busy),
        "elapsed":card.elapsed(),"stopping":card.stopping,"interrupted":card.interrupted,
        "session":card.session,"question":card.voice.question,"upload":card.outbox.status(),"connected":s.client.is_some(),"models":s.catalog.models,"count":card.pages.len(),"index":index,"scroll":card.view.scroll,"page":page}),
    )
}

#[tauri::command]
pub async fn asset(
    window: Popup,
    webview: tauri::Webview,
    index: usize,
    path: String,
) -> Result<String, String> {
    if webview.label() != window.label() {
        return Err("Shell only".into());
    }
    let app = window.app_handle();
    let (api, snapshot) = {
        let s = state(app);
        let card = s.cards.get(window.label()).ok_or("Unknown window")?;
        let page = card.pages.get(index).ok_or("Unknown answer")?;
        if !path.ends_with(".html") {
            return Err("Expected an HTML page".into());
        }
        (
            s.client.clone().ok_or("Disconnected")?,
            page.snapshot.clone(),
        )
    };
    api.file(&snapshot, &path)
        .await
        .map(|data| STANDARD.encode(data))
        .map_err(|e| e.to_string())
}

#[cfg(windows)]
pub fn bind(app: &AppHandle, _: Option<&Preferences>, prefs: &Preferences) -> Result<()> {
    app.state::<crate::win_input::Hooks>().bind(prefs)
}

#[cfg(not(windows))]
pub fn bind(app: &AppHandle, old: Option<&Preferences>, prefs: &Preferences) -> Result<()> {
    let keys = app.global_shortcut();
    let register = !prefs.shortcut.is_empty();
    let changed = old.is_none_or(|o| o.shortcut != prefs.shortcut);
    if register && (changed || !keys.is_registered(prefs.shortcut.as_str())) {
        let key = prefs
            .shortcut
            .parse::<tauri_plugin_global_shortcut::Shortcut>()?;
        ensure!(
            key.key != tauri_plugin_global_shortcut::Code::Escape,
            "Escape is reserved for canceling"
        );
        keys.register(key).context("Shortcut invalid or in use")?;
    }
    if let Some(prev) = old.filter(|o| changed && !o.shortcut.is_empty()) {
        let _ = keys.unregister(prev.shortcut.as_str());
    }
    Ok(())
}

fn save(app: &AppHandle, prefs: Preferences) -> Result<()> {
    ensure!(
        prefs.feedback_delay <= 250,
        "Feedback delay must be 0–250 ms"
    );
    ensure!(prefs.escape_delay <= 250, "Escape delay must be 0–250 ms");
    let old = {
        let s = state(app);
        ensure!(!s.recording, "Finish recording first");
        ensure!(
            prefs.model.is_empty()
                || prefs.model == s.prefs.model
                || s.catalog.models.iter().any(|m| m.supports(&prefs.model)),
            "Select an available model"
        );
        s.prefs.clone()
    };
    let dir = app.path().app_config_dir()?;
    std::fs::create_dir_all(&dir)?;
    let temp = dir.join("settings.tmp");
    bind(app, Some(&old), &prefs)?;
    let result = std::fs::write(&temp, serde_json::to_vec_pretty(&prefs)?)
        .and_then(|_| std::fs::rename(temp, dir.join("settings.json")));
    if let Err(e) = result {
        let _ = bind(app, Some(&prefs), &old);
        return Err(e.into());
    }
    crate::connection::save_model(app, &prefs.model, false)?;
    let mut s = state(app);
    s.prefs = prefs;
    s.shortcut_error = None;
    Ok(())
}

#[tauri::command]
pub async fn action(
    window: Popup,
    webview: tauri::Webview,
    op: String,
    value: Value,
) -> Result<Value, String> {
    if webview.label() != window.label() {
        return crate::content::event(&webview, &op, value).map_err(|e| e.to_string());
    }
    run(&window, &op, value).await.map_err(|e| format!("{e:#}"))
}

fn clipboard_attachment() -> Result<Value> {
    let mut clipboard = arboard::Clipboard::new()?;
    let (extension, bytes) = if let Ok(image) = clipboard.get_image() {
        let mut bytes = Vec::new();
        let mut encoder = png::Encoder::new(
            &mut bytes,
            image.width.try_into()?,
            image.height.try_into()?,
        );
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.write_header()?.write_image_data(&image.bytes)?;
        ("png", bytes)
    } else {
        let text = clipboard.get_text().unwrap_or_default();
        ensure!(!text.is_empty(), "Copy an image or text first.");
        ("txt", text.into_bytes())
    };
    ensure!(
        bytes.len() <= 64 * 1024 * 1024,
        "Attachment exceeds 64 MiB."
    );
    Ok(json!({
        "name": format!("clipboard-{}.{extension}", Uuid::new_v4().simple()),
        "size": bytes.len(), "data": STANDARD.encode(bytes)
    }))
}

async fn run(window: &Popup, op: &str, value: Value) -> Result<Value> {
    let app = window.app_handle();
    let label = window.label();
    if let Some(owner) = label.strip_prefix("picker-") {
        picker::action(window, owner, op, value)?;
        return Ok(Value::Null);
    }
    if op == "closePicker" {
        picker::close(app, label)?;
        return Ok(Value::Null);
    }
    if label == "tray" {
        window.destroy()?;
        crate::tray::dispatch(app, op, value.as_str().unwrap_or_default());
        return Ok(Value::Null);
    }
    if label == "settings" && op == "cancelConnect" {
        crate::connection::cancel(app);
        return Ok(Value::Null);
    }
    let _activity = if label == "settings"
        && (matches!(op, "devices" | "close" | "escape" | "drag")
            || (op == "autostart" && value.is_null()))
    {
        None
    } else {
        Some(
            crate::update::Activity::begin(app)
                .context("Installing update or switching connections")?,
        )
    };
    #[cfg(windows)]
    if op == "mouseHold" {
        ensure!(
            state(app)
                .cards
                .get(label)
                .is_some_and(|c| c.session.is_some() || c.composing()),
            "Expected voice conversation"
        );
        let (done, ended) = tokio::sync::oneshot::channel();
        app.state::<std::sync::mpsc::Sender<Input>>()
            .send(Input::MouseHold(label.into(), value, done))?;
        ended.await.context("Microphone already in use")?;
        return Ok(Value::Null);
    }
    if op == "clipboard" {
        ensure!(state(app).cards.contains_key(label), "Card closed");
        return tokio::task::spawn_blocking(clipboard_attachment).await?;
    }
    if op == "recentModels" {
        ensure!(
            state(app).cards.get(label).is_some_and(Card::composing),
            "Expected a new conversation"
        );
        return connected(app)?.recent_models().await;
    }
    if matches!(op, "press" | "release" | "attachments") {
        let mut s = state(app);
        let card = s.cards.get_mut(label).context("Card closed")?;
        ensure!(!card.model.is_empty(), "Expected voice conversation");
        if op == "attachments" {
            // A file picker may still have the selection from before an acknowledgement.
            let mut files = crate::client::uploads(value)?;
            files.retain(|f| f.local_id > card.sent_through);
            card.files = files.into();
        } else {
            let input = if op == "press" {
                Input::Button(label.into(), value)
            } else {
                Input::ButtonEnd(label.into(), serde_json::from_value(value)?)
            };
            app.state::<std::sync::mpsc::Sender<Input>>().send(input)?;
        }
        return Ok(Value::Null);
    }
    if matches!(op, "retryUpload" | "discardUpload") {
        let outbox = {
            let mut s = state(app);
            let card = s.cards.get_mut(label).context("Card closed")?;
            card.closing = false;
            card.status.clear();
            card.outbox.clone()
        };
        let host = crate::CardHost::new(app, label);
        if op == "retryUpload" {
            outbox.retry(host);
        } else {
            outbox.discard(host);
        }
        if let Some(card) = state(app).cards.get_mut(label) {
            card.activity(card.voice.busy);
            card.refresh();
        }
        notify(app, label);
        return Ok(Value::Null);
    }
    if op == "tryAgain" {
        crate::try_again(app, label).await?;
        return Ok(Value::Null);
    }
    if op == "reconnect" {
        match value.as_str().context("Missing action")? {
            "retry" => crate::RECONNECT.notify_waiters(),
            page @ ("pair" | "connections") => crate::tray::dispatch(app, page, ""),
            _ => bail!("Unknown action"),
        }
        return Ok(Value::Null);
    }
    if matches!(op, "draft" | "discardTake") {
        let mut s = state(app);
        let card = s.cards.get_mut(label).context("Card closed")?;
        if op == "discardTake" {
            card.takes.discard(&value)?;
        } else {
            card.draft = value;
        }
        return Ok(Value::Null);
    }
    if op == "resize" && label != "settings" {
        if !window.is_maximized()? {
            if let (Some(edge), Some(card)) = (value.as_str(), state(app).cards.get_mut(label)) {
                card.resized_by_user(edge);
            }
            window.start_resize_dragging(serde_json::from_value(value)?)?;
        } else if value.as_str().is_some_and(|edge| edge.starts_with("North")) {
            // Maximized windows cannot be resized. The top edge belongs to the title bar.
            window.start_dragging()?;
        }
        return Ok(Value::Null);
    }
    if op == "answerPreview" {
        return Ok(crate::content::preview(window)
            .await
            .map(|png| Value::String(STANDARD.encode(png)))
            .unwrap_or(Value::Null));
    }
    if op == "display" {
        crate::content::display(window, &value)?;
        return Ok(Value::Null);
    }
    if op == "zoom" {
        crate::content::zoom(window, &value)?;
        return Ok(Value::Null);
    }
    if op == "drag" {
        window.start_dragging()?;
        return Ok(Value::Null);
    }
    // Escape is easily pressed by accident, so it never closes a conversation.
    if op == "escape" {
        return Ok(state(app).cancel_recording(&app.state()).into());
    }
    if op == "close" {
        if !hide_sending(app, label) {
            window.destroy()?;
        }
        return Ok(Value::Null);
    }
    if op == "listeningModel" {
        crate::connection::save_model(
            app,
            value.as_str().context("Missing listening model")?,
            true,
        )?;
        let labels = state(app).cards.keys().cloned().collect::<Vec<_>>();
        for id in labels {
            notify(app, &id);
        }
        notify(app, "settings");
        return Ok(Value::Null);
    }
    if label == "settings" {
        match op {
            "pair" | "select" | "remember" | "sessionOnly" | "forget" | "rename" | "disconnect" => {
                let connected = crate::connection::connect(app, op, &value).await?;
                return Ok(json!(connected));
            }
            "autostart" => {
                if let Some(enable) = value.as_bool() {
                    if enable {
                        app.autolaunch().enable()?
                    } else {
                        app.autolaunch().disable()?
                    }
                }
                return Ok(json!(app.autolaunch().is_enabled()?));
            }
            "devices" => return Ok(json!(audio::devices()?)),
            "clipboardText" => {
                let read = || arboard::Clipboard::new()?.get_text();
                let text = tokio::task::spawn_blocking(read).await?;
                return Ok(json!(text.unwrap_or_default()));
            }
            "releases" => {
                open::that_detached(crate::client::version::RELEASES)
                    .context("Could not open your browser")?;
            }
            "save" => save(app, serde_json::from_value(value)?)?,
            "refresh" => {
                let catalog = connected(app)?.models().await?;
                state(app).catalog = catalog;
            }
            _ => bail!("Unknown setting"),
        }
    } else if matches!(op, "openPicker" | "refreshPicker") {
        picker::anchor(window, serde_json::from_value(value)?, op == "openPicker").await?;
    } else if op == "model" {
        let selection = value.as_str().context("Missing model")?;
        let session = {
            let mut s = state(app);
            s.check(selection)?;
            let card = s.cards.get_mut(label).context("Card closed")?;
            if card.composing() {
                card.outbox.set_model(selection);
                card.model = selection.into();
                return Ok(Value::Null);
            }
            card.session.clone().context("Missing conversation")?
        };
        // OpenCode applies the choice on the next call, even within a turn.
        connected(app)?.set_model(&session, selection).await?;
        if let Some(card) = state(app).cards.get_mut(label) {
            card.model = selection.into();
        }
    } else if op == "pin" {
        let pinned = value.as_bool().context("Missing pin state")?;
        window.set_always_on_top(pinned)?;
        let mut s = state(app);
        let card = s.cards.get_mut(label).context("Card closed")?;
        card.view.pinned = pinned;
        card.view.pin_waiting = false;
        card.view.manual_pin = Some(pinned);
        card.settle_pin();
        drop(s);
        release_pins(app);
    } else if op == "view" {
        let index = value["index"].as_u64().context("Missing index")? as usize;
        let mut s = state(app);
        let card = s.cards.get_mut(label).context("Card closed")?;
        ensure!(index < card.pages.len(), "Unknown answer");
        card.view.index = index;
        card.view
            .scroll
            .insert(index, value["y"].as_u64().unwrap_or_default() as u32);
    } else if op == "layout" {
        crate::content::insets(window, &value)?;
        layout(window, &value)?;
        if value["page"] == true {
            crate::content::settle_width(window)?;
        }
    } else if op == "download" {
        download(window, &value).await?;
    } else if op == "resume" {
        resume(window, value.as_u64().context("Missing index")? as usize).await?;
    } else if op == "stop" {
        if let Some(c) = state(app).cards.get_mut(label) {
            if c.started.is_some() && !std::mem::replace(&mut c.stopping, true) {
                tauri::async_runtime::spawn(crate::stop(app.clone(), label.into()));
            }
        }
        notify(app, label);
    } else if op == "link" {
        let url = tauri::Url::parse(value.as_str().context("Missing URL")?)?;
        ensure!(
            matches!(url.scheme(), "http" | "https")
                && url.host_str().is_some()
                && url.username().is_empty()
                && url.password().is_none(),
            "Expected a web link"
        );
        open::that_detached(url.as_str()).context("Could not open the link in your browser")?;
    } else {
        let session = state(app)
            .cards
            .get(label)
            .and_then(|c| c.session.clone())
            .context("Missing conversation")?;
        match op {
            "answer" => {
                let (question, outbox, files, mut takes) = {
                    let mut s = state(app);
                    let card = s.cards.get(label).context("Card closed")?;
                    let question = card.voice.question.clone();
                    let question = question
                        .filter(|q| value["id"] == q.id)
                        .context("This question is closed")?;
                    let card = s.cards.get_mut(label).context("Card closed")?;
                    let takes = std::mem::take(&mut card.takes);
                    (question, card.outbox.clone(), card.files.clone(), takes)
                };
                let host = crate::CardHost::new(app, label);
                let result = takes
                    .submit(&*host, &outbox, &session, &question, &value, &files)
                    .await;
                if let Some(c) = state(app).cards.get_mut(label) {
                    if result.is_ok() {
                        c.voice.question.take_if(|q| q.id == question.id);
                    } else {
                        c.takes = takes;
                    }
                    c.refresh();
                }
                result.map_err(|e| anyhow::anyhow!(crate::outbox::describe(&e)))?;
            }
            _ => bail!("Unknown action"),
        }
    }
    Ok(Value::Null)
}

#[cfg(test)]
mod registration_tests {
    use super::*;

    #[test]
    fn missing_pin_mode_defaults_to_ready_and_preserves_explicit_choices() {
        let mut settings = json!(Preferences::default());
        assert!(settings["always_on_top"].is_null());
        for pinned in [false, true] {
            settings["always_on_top"] = json!(pinned);
            let prefs: Preferences = serde_json::from_value(settings.clone()).unwrap();
            assert_eq!(prefs.always_on_top, Some(pinned));
        }
        settings.as_object_mut().unwrap().remove("always_on_top");
        assert_eq!(settings["quality"], "medium");
        settings.as_object_mut().unwrap().remove("quality");
        settings.as_object_mut().unwrap().remove("feedback_delay");
        settings.as_object_mut().unwrap().remove("escape_delay");
        settings["delay"] = json!(350);
        settings["tap"] = json!(true);
        settings["forward"] = json!(124);
        let prefs: Preferences = serde_json::from_value(settings).unwrap();
        assert_eq!(prefs.always_on_top, None);
        assert!(matches!(prefs.quality, crate::recording::Quality::Medium));
        assert_eq!(prefs.feedback_delay, 75);
        assert_eq!(prefs.escape_delay, if cfg!(windows) { 50 } else { 100 });
    }

    #[test]
    fn the_clock_continues_from_the_server_and_ends_with_the_request() {
        let update = |elapsed| crate::client::VoiceUpdate {
            elapsed,
            ..Default::default()
        };
        let mut card = Card::default();
        assert_eq!(card.elapsed(), None);
        card.follow(update(Some(3_600_000)), true);
        assert!((3_600_000..3_601_000).contains(&card.elapsed().unwrap()));
        // A recording on its way keeps the clock running.
        card.activity(true);
        assert!(card.elapsed().unwrap() >= 3_600_000);
        // A new request starts over, even if background work has kept the conversation busy.
        card.follow(update(Some(0)), true);
        assert!(card.elapsed().unwrap() < 1000);
        card.follow(update(Some(5000)), true);
        card.activity(false);
        assert_eq!(card.elapsed(), None);
        card.activity(true);
        assert!(card.elapsed().unwrap() < 1000);
    }

    #[test]
    fn new_conversations_stay_on_top_until_the_first_request() {
        let mut card = Card::new_conversation("model".into(), false);
        assert!(card.desired_pin());
        card.busy = true;
        assert!(!card.desired_pin());
        card.busy = false;
        card.view.fixed_pin = Some(false);
        assert!(!card.desired_pin());
    }

    #[test]
    fn an_unreadable_answer_stays_reported_until_something_replaces_it() {
        let changes = |after: &str, busy: bool, text: Option<&str>| {
            let answers =
                text.map(|text| json!({"id":after,"model":"voice","seconds":1,"text":text}));
            crate::conversation::Changes::read(json!({
                "id":"ses_a","state":after,"title":"","model":"voice","after":after,"busy":busy,
                "lastAnswerId":"","answers":answers.into_iter().collect::<Vec<_>>()
            }))
            .unwrap()
        };
        let mut card = Card::default();
        let failure = |card: &Card| card.failed_turn.as_ref().map(|f| f.unreadable);
        card.update(changes("msg_a", true, Some("No view")), vec![]);
        card.update(changes("msg_idle", false, None), vec![]);
        assert_eq!(failure(&card), Some(true));
        card.update(
            changes("msg_b", true, Some("<view title='A'>B</view>")),
            vec![],
        );
        assert_eq!(failure(&card), None);
        // A failed request ends with the next one.
        card.update(changes("msg_c", false, Some("")), vec![]);
        assert_eq!(failure(&card), Some(false));
        card.interrupted = true;
        card.update(changes("msg_c", false, None), vec![]);
        assert_eq!((failure(&card), card.interrupted), (Some(false), false));
        card.update(changes("msg_c", true, None), vec![]);
        assert_eq!(failure(&card), None);
    }

    #[test]
    fn a_manual_pin_lasts_until_the_mode_catches_up() {
        let mut card = Card::new_conversation("model".into(), true);
        card.session = Some("ses_test".into());
        card.failed_turn = Some(crate::conversation::Failure {
            id: "turn".into(),
            unreadable: false,
            reason: None,
        });
        let mut step = |busy, manual: Option<bool>, interrupted| {
            card.busy = busy;
            card.interrupted = interrupted;
            card.view.manual_pin = manual.or(card.view.manual_pin);
            card.settle_pin();
            (card.desired_pin(), card.view.manual_pin.is_some())
        };
        // Pinned while working, it stays on top when ready and then follows the mode.
        assert_eq!(step(true, Some(true), false), (true, true));
        assert_eq!(step(false, None, true), (true, true));
        assert_eq!(step(true, None, false), (true, true));
        assert_eq!(step(false, None, false), (true, false));
        assert_eq!(step(true, None, false), (false, false));
        // Unpinned when ready, the next answer is on top again.
        assert_eq!(step(false, Some(false), false), (false, true));
        assert_eq!(step(true, None, false), (false, false));
        assert_eq!(step(false, None, false), (true, false));
        // A second click returns to the mode immediately.
        assert_eq!(step(false, Some(false), false), (false, true));
        assert_eq!(step(false, Some(true), false), (true, false));
        // Fixed modes never change on their own, so the choice remains.
        card.view.fixed_pin = Some(true);
        card.view.manual_pin = Some(false);
        for busy in [true, false] {
            card.busy = busy;
            card.settle_pin();
            assert!(!card.desired_pin());
        }
    }

    #[test]
    fn finished_cards_stay_behind_the_one_in_use() {
        let mut s = crate::State::default();
        let card = |busy, pinned| {
            let mut card = Card::new_conversation("model".into(), busy);
            card.view.pinned = pinned;
            card
        };
        s.cards.insert("used".into(), card(true, false));
        s.cards.insert("done".into(), card(false, false));
        // A busy card in use is not pinned. Others wait until it is released.
        assert_eq!(s.next_pin("done", Some("used")), Some(false));
        assert_eq!(s.next_pin("done", Some("done")), Some(true));
        assert_eq!(s.next_pin("done", None), Some(true));
        // Behind a pinned card they can be pinned immediately.
        s.cards.insert("used".into(), card(true, true));
        assert_eq!(s.next_pin("done", Some("used")), Some(true));
        // The card in use only loses its pin once the recording ends.
        s.recording_target = Some("used".into());
        assert_eq!(s.next_pin("used", Some("used")), Some(true));
        s.recording_target = None;
        assert_eq!(s.next_pin("used", Some("used")), Some(false));
        // Cards that are already pinned keep their place.
        s.cards.insert("used".into(), card(true, false));
        s.cards.insert("done".into(), card(false, true));
        assert_eq!(s.next_pin("done", Some("used")), Some(true));
    }

    #[test]
    fn only_session_cards_share_a_window() {
        let mut state = crate::State::default();
        let session = || Card {
            session: Some("ses_test".into()),
            ..Default::default()
        };
        assert_eq!(state.register_card("first", session()), None);
        assert_eq!(
            state.register_card("second", session()).as_deref(),
            Some("first")
        );
        assert_eq!(state.register_card("third", Card::default()), None);
        assert_eq!(state.register_card("fourth", Card::default()), None);
        assert_eq!(state.cards.len(), 3);
    }
}
