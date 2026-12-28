//! A transient window overlaps the native answer view without resizing it.
use super::{builder, emit, get, notify, set_card_focus, state, Popup};
use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalRect, PhysicalSize, WindowEvent};

const WIDTH: f64 = 372.;

#[derive(Clone, Copy, serde::Deserialize)]
pub struct Anchor {
    // Logical distances from the left and bottom edges of the card.
    left: f64,
    above: f64,
    below: f64,
    #[serde(skip)]
    height: u32,
    #[serde(skip)]
    margin: u32,
    #[serde(skip)]
    return_focus: bool,
}

impl Anchor {
    fn bounds(
        &self,
        card: PhysicalRect<i32, u32>,
        area: PhysicalRect<i32, u32>,
        scale: f64,
    ) -> PhysicalRect<i32, u32> {
        let px = |n: f64| (n * scale).round() as i32;
        // Anchor the visible card, leaving room for its shadow on all sides.
        let margin = self.margin as f64;
        let width = px(WIDTH + 2. * margin).min(area.size.width as i32);
        let height = px(self.height as f64 + 2. * margin).min(area.size.height as i32);
        let x = card.position.x + px(self.left - margin);
        let bottom = card.position.y + card.size.height as i32;
        let above = bottom - px(self.above - margin) - height;
        let below = bottom - px(self.below + margin);
        let right = area.position.x + area.size.width as i32;
        let end = area.position.y + area.size.height as i32;
        let y = if above < area.position.y && below + height <= end {
            below
        } else {
            above
        };
        PhysicalRect {
            position: PhysicalPosition::new(
                x.clamp(area.position.x, right - width),
                y.clamp(area.position.y, end - height),
            ),
            size: PhysicalSize::new(width as u32, height as u32),
        }
    }
}

pub fn position(owner: &Popup) -> Result<()> {
    let anchor = state(owner.app_handle())
        .cards
        .get(owner.label())
        .and_then(|c| c.view.picker);
    let Some(anchor) = anchor.filter(|a| a.height > 0) else {
        return Ok(());
    };
    let Some(popup) = owner.get_window(&format!("picker-{}", owner.label())) else {
        return Ok(());
    };
    let Some(monitor) = owner.current_monitor()? else {
        return Ok(());
    };
    let card = PhysicalRect {
        position: owner.inner_position()?,
        size: owner.inner_size()?,
    };
    let bounds = anchor.bounds(card, *monitor.work_area(), monitor.scale_factor());
    popup.set_position(bounds.position)?;
    popup.set_size(bounds.size)?;
    Ok(())
}

pub fn close(app: &AppHandle, owner: &str) -> Result<()> {
    if let Some(popup) = get(app, &format!("picker-{owner}")) {
        popup.destroy()?;
    }
    Ok(())
}

pub async fn anchor(owner: &Popup, mut anchor: Anchor, open: bool) -> Result<()> {
    let app = owner.app_handle();
    let label = owner.label();
    let id = format!("picker-{label}");
    {
        let mut s = state(app);
        let card = s.cards.get_mut(label).context("Card closed")?;
        ensure!(
            (card.session.is_some() || card.composing()) && !card.hidden,
            "Missing conversation"
        );
        if let Some(previous) = card.view.picker {
            if open {
                return Ok(());
            }
            anchor.height = previous.height;
            anchor.margin = previous.margin;
            anchor.return_focus = previous.return_focus;
        } else if !open {
            return Ok(());
        }
        card.view.picker = Some(anchor);
    }
    if !open {
        notify(app, &id);
        return position(owner);
    }
    // GTK's transient_for must run on the GUI thread.
    let (tx, rx) = tokio::sync::oneshot::channel();
    let parent = owner.clone();
    app.run_on_main_thread(move || {
        let _ = tx.send(create(&parent, &id));
    })?;
    if let Err(e) = rx.await? {
        if let Some(card) = state(app).cards.get_mut(label) {
            card.view.picker = None;
        }
        return Err(e);
    }
    Ok(())
}

fn create(owner: &Popup, id: &str) -> Result<()> {
    let app = owner.app_handle();
    #[cfg(target_os = "linux")]
    let transparent = gdk::Screen::default().is_some_and(|screen| screen.is_composited());
    #[cfg(not(target_os = "linux"))]
    let transparent = true;
    let popup = builder(app, id, "picker.html")
        .title("Voxpane — Model")
        .decorations(false)
        // GTK ignores programmatic size changes on fixed-size windows.
        .resizable(cfg!(target_os = "linux"))
        .skip_taskbar(true)
        .transparent(transparent)
        .initialization_script(format!("window.opaquePicker={}", !transparent))
        .shadow(false)
        .visible(false)
        .inner_size(WIDTH, 240.);
    // Cards have two webviews, so WebviewWindowBuilder::parent cannot take them.
    #[cfg(windows)]
    let popup = popup.owner_raw(owner.hwnd()?).focused(false);
    #[cfg(target_os = "linux")]
    let popup = popup.transient_for_raw(&owner.gtk_window()?);
    let popup = popup.build()?;
    let label = owner.label().to_owned();
    let handle = app.clone();
    #[cfg(windows)]
    let hwnd = popup.hwnd()?.0 as isize;
    #[cfg(windows)]
    app.state::<crate::win_input::Hooks>()
        .track(hwnd, Some(label.clone()));
    popup.on_window_event(move |event| match event {
        WindowEvent::Focused(false) => {
            let _ = close(&handle, &label);
        }
        WindowEvent::Destroyed => {
            #[cfg(windows)]
            handle.state::<crate::win_input::Hooks>().track(hwnd, None);
            let picker = state(&handle)
                .cards
                .get_mut(&label)
                .and_then(|card| card.view.picker.take());
            if let Some(owner) = get(&handle, &label) {
                let restore = picker.is_some_and(|p| p.return_focus);
                if restore {
                    let _ = owner.set_focus();
                }
                let focused = owner.is_focused().unwrap_or(false);
                for view in owner.webviews() {
                    set_card_focus(&view, focused);
                }
                emit(&handle, &label, "picker-closed", &Value::Bool(restore));
            }
        }
        _ => {}
    });
    Ok(())
}

pub fn action(popup: &Popup, label: &str, op: &str, value: Value) -> Result<()> {
    let app = popup.app_handle();
    let owner = get(app, label).context("Card closed")?;
    match op {
        "pickerSize" => {
            let first = {
                let mut s = state(app);
                let anchor = s
                    .cards
                    .get_mut(label)
                    .and_then(|c| c.view.picker.as_mut())
                    .context("Picker closed")?;
                anchor.margin = value["margin"].as_u64().unwrap_or_default().min(6) as u32;
                let height = value["height"]
                    .as_u64()
                    .context("Missing picker height")?
                    .clamp(1, 600) as u32;
                std::mem::replace(&mut anchor.height, height) == 0
            };
            position(&owner)?;
            if first {
                if !owner.is_focused()? {
                    return close(app, label);
                }
                popup.show()?;
                popup.set_focus()?;
                #[cfg(windows)]
                if let Some(view) = app.get_webview(popup.label()) {
                    view.set_focus()?;
                }
            }
        }
        "closePicker" => close(app, label)?,
        "escape" => {
            if state(app).cancel_recording(&app.state()) {
                return Ok(());
            }
            if let Some(anchor) = state(app)
                .cards
                .get_mut(label)
                .and_then(|c| c.view.picker.as_mut())
            {
                anchor.return_focus = true;
            }
            close(app, label)?;
        }
        "model" | "listeningModel" => {
            let listening = op == "listeningModel";
            // Each opening gets a fresh webview. Remember the level for each
            // model on this card, separately for answering and listening.
            {
                let mut s = state(app);
                let listener = s.listening_choice();
                let card = s.cards.get_mut(label).context("Card closed")?;
                let previous = if listening { &listener } else { &card.model };
                let selected = value.as_str().context("Missing model")?;
                for choice in [previous.as_str(), selected] {
                    let (id, level) = choice.split_once('#').unwrap_or((choice, ""));
                    card.view.levels[listening as usize].insert(id.into(), level.into());
                }
            }
            emit(
                app,
                label,
                "picker-choice",
                &json!({"model":value, "listening":listening}),
            );
        }
        _ => bail!("Unknown picker action"),
    }
    Ok(())
}

#[test]
fn picker_follows_the_button_and_stays_inside_the_monitor_work_area() {
    let rect = |x, y, w, h| PhysicalRect {
        position: PhysicalPosition::new(x, y),
        size: PhysicalSize::new(w, h),
    };
    let mut anchor = Anchor {
        left: 16.,
        above: 44.,
        below: 4.,
        height: 68,
        margin: 6,
        return_focus: false,
    };
    let area = rect(-1920, 40, 1920, 1040);
    let card = rect(-1800, 400, 900, 252);
    let small = anchor.bounds(card, area, 1.5);
    assert_eq!(small.position, PhysicalPosition::new(-1785, 475));
    assert_eq!(small.size, PhysicalSize::new(576, 120));
    anchor.height = 238;
    let expanded = anchor.bounds(card, area, 1.5);
    assert_eq!(expanded.position, PhysicalPosition::new(-1785, 220));
    // At the top right the picker can extend beyond the card, below the button.
    let flipped = anchor.bounds(rect(-320, 40, 320, 100), area, 1.);
    assert_eq!(flipped.position, PhysicalPosition::new(-384, 130));
}
