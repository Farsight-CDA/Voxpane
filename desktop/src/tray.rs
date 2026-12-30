use crate::{connection, state, windows, State};
use serde::Serialize;
use tauri::{
    image::Image,
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager,
};

#[derive(Serialize)]
pub struct Status<'a> {
    id: &'a str,
    name: &'a str,
    kind: &'static str,
    text: String,
    command: &'static str,
    action: &'static str,
    switching: bool,
    recording: bool,
    failure: Option<&'a connection::Failure>,
}

pub fn status(s: &State) -> Status<'_> {
    let p = &s.progress;
    let pending = p.pending.as_ref();
    let failed = p.failure.as_ref();
    let id = if let Some(attempt) = pending {
        &attempt.id
    } else if s.connection.active {
        &s.connection.id
    } else if let Some(f) = failed {
        &f.id
    } else if !s.profiles.selected.is_empty() {
        &s.profiles.selected
    } else if !p.last.is_empty() {
        &p.last
    } else {
        // This computer is always the first connection.
        s.profiles.entries.first().map_or("", |p| p.id.as_str())
    };
    let profile = s.profiles.get(id).ok();
    let name = profile.map(|p| p.name.as_str()).unwrap_or_else(|| {
        if s.connection.active {
            s.connection.server.as_deref().unwrap_or("OpenCode")
        } else {
            "Voxpane"
        }
    });
    let retry = pending.map_or(p.retry, |a| a.retry);
    let kind = if s.recording {
        "recording"
    } else if pending.is_none() && s.client.is_some() {
        "ready"
    } else if pending.is_some() || s.connection.active {
        if retry.is_some() {
            "retry"
        } else {
            "connecting"
        }
    } else if let Some(f) = failed {
        f.kind
    } else if profile.is_some_and(|p| !p.local) && !s.profiles.selected.is_empty() {
        "locked"
    } else {
        "disconnected"
    };
    let (text, command, action) = match kind {
        "recording" => ("Recording", "", ""),
        "ready" => ("Connected", "disconnect", "Disconnect"),
        "retry" | "connecting" => {
            let cmd = if pending.is_none() {
                "disconnect"
            } else if pending.is_some_and(|a| a.cancel.is_some()) {
                "cancel"
            } else {
                ""
            };
            (
                "Connecting…",
                cmd,
                if cmd.is_empty() {
                    ""
                } else if retry.is_some() {
                    "Stop retrying"
                } else {
                    "Cancel"
                },
            )
        }
        "locked" => ("Unlock required", "select", "Unlock & connect…"),
        "local" => (
            "OpenCode isn’t running",
            "connections",
            "Connection settings…",
        ),
        "missing" => (
            "Voxpane plugin missing",
            "connections",
            "Connection settings…",
        ),
        "version" => {
            let versions = failed.and_then(|f| f.models.as_ref()?.versions.as_ref());
            let text = if versions.is_some_and(|v| v.older == "app") {
                "Update Voxpane"
            } else {
                "Update the plugin"
            };
            (text, "connections", "Connection settings…")
        }
        "offline" => ("Server unreachable", "connections", "Connection settings…"),
        "denied" if profile.is_some_and(|p| !p.local) => ("Access denied", "pair", "Pair again…"),
        "denied" => ("Access denied", "connections", "Connection settings…"),
        "models" => ("Models unavailable", "connections", "Connection settings…"),
        _ if profile.is_some() => ("Disconnected", "select", "Connect…"),
        _ => ("Disconnected", "connections", "Choose connection…"),
    };
    let text = if let Some(until) = retry.filter(|_| kind == "retry") {
        format!(
            "Retrying in {:.0} s",
            until
                .saturating_duration_since(std::time::Instant::now())
                .as_secs_f32()
                .ceil()
                .max(1.)
        )
    } else {
        text.to_owned()
    };
    Status {
        id,
        name,
        kind,
        text,
        command,
        action,
        switching: s.switching,
        recording: s.recording,
        failure: failed,
    }
}

// What the open windows say while the connection is down, and what helps.
#[derive(Serialize)]
pub struct Outage {
    pub text: String,
    pub fix: Option<&'static str>,
    // Milliseconds until the next attempt
    pub retry: Option<u64>,
}

pub fn outage(s: &State) -> Option<Outage> {
    if s.client.is_some() {
        return None;
    }
    let p = &s.progress;
    let profile = s.profiles.get(&s.connection.id).ok();
    let name = if s.connection.local {
        "OpenCode"
    } else if let Some(profile) = profile {
        &profile.name
    } else {
        let server = s.connection.server.as_deref().unwrap_or("OpenCode");
        server.trim_start_matches("https://")
    };
    let (text, fix) = if s.connection.active && p.retry.is_none()
        || p.pending.as_ref().is_some_and(|a| a.id == s.connection.id)
    {
        (format!("Reconnecting to {name}…"), None)
    } else if s.connection.active {
        (format!("Can’t reach {name}"), Some("retry"))
    } else if !s.connection.local && p.failure.as_ref().is_some_and(|f| f.kind == "denied") {
        (format!("{name} needs a new link"), Some("pair"))
    } else {
        (format!("Not connected to {name}"), Some("connections"))
    };
    let left = |until: std::time::Instant| {
        until
            .saturating_duration_since(std::time::Instant::now())
            .as_millis() as u64
    };
    Some(Outage {
        text,
        fix,
        retry: p.retry.filter(|_| fix == Some("retry")).map(left),
    })
}

// Keep the tooltip and an open menu in sync without starting a permanent timer.
pub fn countdown(app: &AppHandle, until: std::time::Instant) {
    refresh(app);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        while until.saturating_duration_since(std::time::Instant::now())
            > std::time::Duration::from_secs(1)
        {
            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
            {
                let s = state(&app);
                let p = &s.progress;
                if p.pending.as_ref().map_or(p.retry, |a| a.retry) != Some(until) {
                    break;
                }
            }
            refresh(&app);
        }
    });
}

// Draw a small high-contrast badge on the application icon, retaining its
// silhouette even on a 16px taskbar. Recording takes priority over networking.
fn icon(base: &Image<'_>, kind: &str) -> Image<'static> {
    let (color, glyph) = match kind {
        "ready" => return base.clone().to_owned(),
        "recording" => ([255, 75, 96, 255], [0; 7]),
        "connecting" | "retry" => ([145, 231, 255, 255], [8, 8, 8, 12, 2, 0, 0]),
        "denied" => ([255, 147, 152, 255], [0, 34, 20, 8, 20, 34, 0]),
        "locked" => ([194, 163, 255, 255], [28, 34, 34, 127, 119, 119, 127]),
        "disconnected" => ([193, 203, 219, 255], [0, 0, 0, 62, 62, 0, 0]),
        _ => ([255, 186, 115, 255], [8, 8, 8, 8, 0, 8, 0]),
    };
    let mut pixels = Vec::with_capacity(32 * 32 * 4);
    for y in 0..32i32 {
        for x in 0..32i32 {
            let index = ((y as u32 * base.height() / 32 * base.width()
                + x as u32 * base.width() / 32)
                * 4) as usize;
            let mut px: [u8; 4] = base.rgba()[index..index + 4].try_into().unwrap();
            if kind == "disconnected" {
                px = [px[0], px[0], px[0], px[3]];
            }
            let dist = (x - 23).pow(2) + (y - 23).pow(2);
            if kind == "recording" {
                px = if (x - 16).pow(2) + (y - 16).pow(2) <= 196 {
                    color
                } else {
                    [0; 4]
                };
            } else if dist <= 100 {
                let ink = (16..30).contains(&x)
                    && (16..30).contains(&y)
                    && glyph[((y - 16) / 2) as usize] & (64 >> ((x - 16) / 2)) != 0;
                px = if ink || dist > 72 {
                    [24, 26, 34, 255]
                } else {
                    color
                };
            }
            pixels.extend_from_slice(&px);
        }
    }
    Image::new_owned(pixels, 32, 32)
}

pub fn refresh(app: &AppHandle) {
    windows::notify(app, "settings");
    windows::notify(app, "tray");
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(tray) = handle.tray_by_id("voxpane") else {
            return;
        };
        let (kind, caption) = {
            let s = state(&handle);
            let view = status(&s);
            let mut caption = if view.name == "Voxpane" {
                "Voxpane".to_owned()
            } else {
                format!("Voxpane · {}", view.name)
            };
            caption.push_str(" · ");
            caption.push_str(s.notice.as_deref().unwrap_or(&view.text));
            (view.kind, caption)
        };
        let _ = tray.set_tooltip(Some(&caption));
        if let Some(base) = handle.default_window_icon() {
            let _ = tray.set_icon(Some(icon(base, kind)));
        }
        #[cfg(not(windows))]
        let _ = native::update(&handle, &caption);
    });
}

// Remote connections go through Settings. It owns the passkey dialog and
// shows why a connection failed.
pub fn dispatch(app: &AppHandle, op: &str, id: &str) {
    match op {
        "switch" => {
            let local = match state(app).profiles.get(id) {
                Ok(p) => p.local,
                Err(_) => return,
            };
            if local {
                connection::select(app, id.into());
            } else {
                state(app).settings_switch = Some(id.into());
                windows::settings_page(app, "connections");
            }
        }
        "quit" => app.exit(0),
        "settings" => windows::settings(app),
        "connections" | "select" => windows::settings_page(app, "connections"),
        "pair" => windows::settings_page(app, "pair"),
        "disconnect" => connection::select(app, String::new()),
        "cancel" => connection::cancel(app),
        _ => {}
    }
}

pub fn install(app: &AppHandle) -> tauri::Result<()> {
    let builder = TrayIconBuilder::with_id("voxpane")
        .icon(app.default_window_icon().unwrap().clone())
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button,
                button_state: MouseButtonState::Up,
                position: _position,
                ..
            } = event
            {
                match button {
                    MouseButton::Left => windows::settings(tray.app_handle()),
                    #[cfg(windows)]
                    MouseButton::Right => popup(tray.app_handle(), _position),
                    _ => {}
                }
            }
        });
    #[cfg(not(windows))]
    let builder = native::attach(app, builder)?;
    builder.build(app)?;
    Ok(())
}

// Linux tray backends only expose a native menu and do not deliver clicks.
#[cfg(not(windows))]
mod native {
    use super::*;
    use tauri::menu::{MenuBuilder, MenuItem};
    struct Items {
        title: MenuItem<tauri::Wry>,
        quick: MenuItem<tauri::Wry>,
    }
    pub fn attach(
        app: &AppHandle,
        builder: TrayIconBuilder<tauri::Wry>,
    ) -> tauri::Result<TrayIconBuilder<tauri::Wry>> {
        let title = MenuItem::new(app, "Voxpane", false, None::<&str>)?;
        let quick = MenuItem::with_id(app, "quick", "Connecting…", false, None::<&str>)?;
        let menu = MenuBuilder::new(app)
            .item(&title)
            .separator()
            .item(&quick)
            .text("settings", "Settings…")
            .separator()
            .text("quit", "Quit")
            .build()?;
        app.manage(Items { title, quick });
        Ok(builder.menu(&menu).on_menu_event(|app, event| {
            let key = event.id.as_ref();
            if key == "quick" {
                let op = status(&state(app)).command;
                dispatch(app, op, "")
            } else {
                dispatch(app, key, "")
            }
        }))
    }
    pub fn update(app: &AppHandle, caption: &str) -> tauri::Result<()> {
        let items = app.state::<Items>();
        let action = status(&state(app)).action;
        items.title.set_text(caption.replace('&', "&&"))?;
        items.quick.set_enabled(!action.is_empty())?;
        items.quick.set_text(if action.is_empty() {
            "Please wait…".into()
        } else {
            action.replace('&', "&&")
        })?;
        Ok(())
    }
}

#[cfg(windows)]
fn popup(app: &AppHandle, position: tauri::PhysicalPosition<f64>) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = show_menu(&app, position) {
            crate::notice(&app, &e.to_string());
        }
    });
}

#[cfg(windows)]
fn show_menu(app: &AppHandle, pos: tauri::PhysicalPosition<f64>) -> anyhow::Result<()> {
    let Some(monitor) = app.monitor_from_point(pos.x, pos.y)? else {
        return Ok(());
    };
    let area = monitor.work_area();
    let scale = monitor.scale_factor();
    // Every other connection has a row. The list scrolls after eight.
    let others = {
        let s = state(app);
        let shown = status(&s).id;
        s.profiles.entries.iter().filter(|p| p.id != shown).count()
    };
    let (w, h) = (264., 231. + 33. * others.min(8) as f64);
    let left = area.position.x as f64;
    let top = area.position.y as f64;
    let right = left + area.size.width as f64;
    let bottom = top + area.size.height as f64;
    let x = pos.x - w / 2. * scale;
    let y = if pos.y - top < h * scale {
        pos.y
    } else {
        pos.y - h * scale
    };
    let location = tauri::PhysicalPosition::new(
        x.clamp(left, (right - w * scale).max(left)) as i32,
        y.clamp(top, (bottom - h * scale).max(top)) as i32,
    );
    if let Some(old) = app.get_webview_window("tray") {
        old.destroy()?;
        return Ok(());
    }
    let window =
        tauri::WebviewWindowBuilder::new(app, "tray", tauri::WebviewUrl::App("tray.html".into()))
            .title("Voxpane")
            .decorations(false)
            .visible(false)
            .always_on_top(true)
            .resizable(false)
            .skip_taskbar(true)
            .transparent(true)
            .shadow(false)
            .inner_size(w, h)
            .on_navigation(|url| {
                url.host_str() == Some("tauri.localhost")
                    && matches!(url.scheme(), "http" | "https")
            })
            .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
            .build()?;
    window.set_position(location)?;
    window.show()?;
    window.set_focus()?;
    let handle = window.clone();
    window.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Focused(false)) {
            let _ = handle.destroy();
        }
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        connection::{Attempt, Failure},
        profiles::Profile,
    };

    fn saved() -> State {
        let mut s = State::default();
        s.profiles
            .add(Profile {
                id: "one".into(),
                name: "Devbox".into(),
                ..Default::default()
            })
            .unwrap();
        s.profiles.select(Some("one")).unwrap();
        s
    }

    #[test]
    fn an_outage_names_the_connection_and_what_helps() {
        let mut s = State::default();
        s.connection.server = Some("https://example.test".into());
        s.connection.active = true;
        let shown = |s: &State| outage(s).map(|o| (o.text, o.fix)).unwrap();
        assert_eq!(shown(&s), ("Reconnecting to example.test…".into(), None));
        s.progress.retry = Some(std::time::Instant::now() + std::time::Duration::from_secs(4));
        assert_eq!(
            shown(&s),
            ("Can’t reach example.test".into(), Some("retry"))
        );
        assert!((3000..=4000).contains(&outage(&s).unwrap().retry.unwrap()));
        s.connection.active = false;
        s.progress.retry = None;
        assert_eq!(shown(&s).1, Some("connections"));
        s.progress.failure = Some(connection::Failure {
            id: String::new(),
            kind: "denied",
            detail: "401".into(),
            server: None,
            models: None,
        });
        assert_eq!(
            shown(&s),
            ("example.test needs a new link".into(), Some("pair"))
        );
        s.connection.local = true;
        assert_eq!(
            shown(&s),
            ("Not connected to OpenCode".into(), Some("connections"))
        );
    }

    #[test]
    fn locked_profiles_and_explicit_disconnect() {
        let mut s = saved();
        let v = status(&s);
        assert_eq!((v.name, v.kind, v.command), ("Devbox", "locked", "select"));
        s.profiles.select(None).unwrap();
        s.progress.last = "one".into();
        let v = status(&s);
        assert_eq!(
            (v.name, v.kind, v.command),
            ("Devbox", "disconnected", "select")
        );
        // Without any choice yet, this computer is ready to connect.
        s.progress.last.clear();
        s.profiles.include_local();
        let v = status(&s);
        assert_eq!(
            (v.name, v.kind, v.command),
            ("This computer", "disconnected", "select")
        );
    }

    #[test]
    fn only_a_cancellable_request_offers_cancel() {
        let mut s = saved();
        s.progress.pending = Some(Attempt {
            id: "one".into(),
            retry: None,
            cancel: None,
        });
        assert_eq!(status(&s).command, "");
        let (tx, _rx) = tokio::sync::oneshot::channel();
        let p = s.progress.pending.as_mut().unwrap();
        p.cancel = Some(tx);
        p.retry = Some(std::time::Instant::now() + std::time::Duration::from_secs(4));
        let v = status(&s);
        assert_eq!((v.kind, v.command), ("retry", "cancel"));
        assert_eq!(v.text, "Retrying in 4 s");
        s.recording = true;
        let v = status(&s);
        assert_eq!((v.kind, v.command), ("recording", ""));
    }

    #[test]
    fn failed_switch_does_not_replace_the_active_session() {
        let mut s = saved();
        s.progress.failure = Some(Failure {
            id: "one".into(),
            kind: "denied",
            detail: "403".into(),
            server: None,
            models: None,
        });
        assert_eq!(status(&s).command, "pair");
        s.connection.active = true;
        s.connection.id = "two".into();
        let v = status(&s);
        assert_eq!(v.id, "two");
        assert_ne!(v.kind, "denied");
        assert_eq!(v.failure.unwrap().id, "one");
    }

    #[test]
    fn badges_and_recording_are_distinct() {
        let base = Image::new_owned([90, 45, 135, 255].repeat(16 * 16), 16, 16);
        let mut icons = std::collections::HashSet::new();
        for kind in [
            "ready",
            "retry",
            "locked",
            "disconnected",
            "offline",
            "denied",
            "recording",
        ] {
            assert!(icons.insert(icon(&base, kind).rgba().to_vec()));
        }
    }
}
