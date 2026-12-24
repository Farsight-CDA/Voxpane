use tauri::{
    menu::{MenuItem, Submenu},
    AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

pub fn sound(start: bool) {
    let data: &'static [u8] = if start {
        include_bytes!("../assets/RecordingStart.wav")
    } else {
        include_bytes!("../assets/RecordingSend.wav")
    };
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::Media::Audio::*;
        // The asynchronous player retains a pointer to the static WAV.
        PlaySoundW(
            data.as_ptr().cast(),
            std::ptr::null_mut(),
            SND_MEMORY | SND_ASYNC | SND_NODEFAULT,
        );
    }
    #[cfg(not(windows))]
    std::thread::spawn(move || {
        use std::{
            io::Write,
            process::{Command, Stdio},
        };
        let mut cmd = Command::new("paplay");
        cmd.arg("--client-name=Voxpane");
        if let Ok(mut child) = cmd.stdin(Stdio::piped()).stderr(Stdio::null()).spawn() {
            if let Some(mut input) = child.stdin.take() {
                let _ = input.write_all(data);
            }
            let _ = child.wait();
        }
    });
}

pub struct Indicator(Option<WebviewWindow>);
impl Indicator {
    // Construct the webview before a mouse press. Creating it during a hold
    // can interrupt pointer capture in the conversation window on Windows.
    pub fn prepare(app: &AppHandle) -> tauri::Result<WebviewWindow> {
        if let Some(window) = app.get_webview_window("recording") {
            return Ok(window);
        }
        let mut builder =
            WebviewWindowBuilder::new(app, "recording", WebviewUrl::App("recording.html".into()))
                .title("Opening microphone…")
                .inner_size(288., 30.)
                .decorations(false)
                .visible(false)
                .resizable(false)
                .skip_taskbar(true)
                .focusable(false)
                .focused(false)
                .always_on_top(true);
        #[cfg(not(target_os = "macos"))]
        {
            builder = builder.transparent(true);
        }
        builder.build()
    }

    pub fn new(app: &AppHandle) -> Self {
        let window = Self::prepare(app).ok();
        if let Some(w) = &window {
            let _ = w.set_title("Opening microphone…");
            let _ = w.eval("window.started?.('Opening microphone…')");
            if let Ok(Some(m)) = app
                .cursor_position()
                .and_then(|p| app.monitor_from_point(p.x, p.y))
            {
                let area = m.work_area();
                let x = area.position.x
                    + (area.size.width as i32 - (288. * m.scale_factor()) as i32) / 2;
                let y = area.position.y + (12. * m.scale_factor()) as i32;
                let _ = w.set_position(tauri::PhysicalPosition::new(x, y));
            }
            let _ = w.show();
            // GTK needs a mapped native window before setting its input region.
            let _ = w.set_ignore_cursor_events(true);
        }
        Self(window)
    }
    pub fn started(&self, label: &str, cancel: bool) {
        if let Some(w) = &self.0 {
            let hint = if cancel { " · Esc to cancel" } else { "" };
            let _ = w.set_title(&format!("{label}{hint}"));
            let _ = w.eval(format!("window.started?.('{label}{hint}')"));
        }
    }
    // Leave the caption visible for a moment.
    pub fn quiet(mut self) {
        let Some(w) = self.0.take() else { return };
        const CAPTION: &str = "Too short or quiet · Nothing sent";
        let _ = w.set_title(CAPTION);
        let _ = w.eval(format!("window.started?.('{CAPTION}')"));
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(1500));
            if !crate::state(w.app_handle()).recording {
                let _ = w.hide();
            }
        });
    }
}
impl Drop for Indicator {
    fn drop(&mut self) {
        if let Some(w) = self.0.take() {
            let _ = w.hide();
        }
    }
}

pub fn connections(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let menu = handle.state::<Submenu<tauri::Wry>>();
        let entries = {
            let s = crate::state(&handle);
            s.profiles
                .entries
                .iter()
                .map(|p| {
                    (
                        p.id.clone(),
                        p.name.replace('&', "&&"),
                        s.connection.id == p.id && s.connection.active,
                    )
                })
                .collect::<Vec<_>>()
        };
        if let Ok(items) = menu.items() {
            for item in items {
                let _ = menu.remove(&item);
            }
        }
        let _ = menu.set_enabled(!entries.is_empty());
        for (id, title, active) in entries {
            if let Ok(item) = MenuItem::with_id(
                &handle,
                format!("connect:{id}"),
                if active {
                    format!("✓ {title}")
                } else {
                    title
                },
                !active,
                None::<&str>,
            ) {
                let _ = menu.append(&item);
            }
        }
    });
}
