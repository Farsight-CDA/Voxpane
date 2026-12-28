use crate::{gesture::Gesture, Input, Preferences};
use anyhow::{ensure, Result};
use std::{
    cell::RefCell,
    collections::HashMap,
    ptr::null_mut,
    sync::mpsc::{self, Sender},
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    System::LibraryLoader::GetModuleHandleW,
    System::Threading::GetCurrentThreadId,
    UI::{
        Input::KeyboardAndMouse::{
            keybd_event, GetAsyncKeyState, GetDoubleClickTime, KEYEVENTF_KEYUP, VK_ESCAPE,
        },
        WindowsAndMessaging::*,
    },
};

const MARKER: usize = u32::from_be_bytes(*b"VOXP") as usize;

fn escape_down() -> bool {
    unsafe { GetAsyncKeyState(VK_ESCAPE.into()) < 0 }
}

// WebView2 can lose pointer capture while the recording overlay is shown.
// Only inspect the physical primary button for the duration of a mic hold.
pub fn microphone_end() -> Option<Input> {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{VK_LBUTTON, VK_RBUTTON};
    unsafe {
        if escape_down() {
            return Some(Input::Cancel);
        }
        let primary = if GetSystemMetrics(SM_SWAPBUTTON) != 0 {
            VK_RBUTTON
        } else {
            VK_LBUTTON
        };
        if GetAsyncKeyState(primary.into()) < 0 {
            return None;
        }
        // A secure desktop switch also makes the button appear released.
        Some(if GetForegroundWindow().is_null() {
            Input::Cancel
        } else {
            Input::Release
        })
    }
}

struct Binding {
    shortcut: crate::shortcut::Shortcut,
    modifier_delay: Duration,
    escape_delay: Duration,
    tx: Sender<Input>,
    gesture: Gesture,
    target: Option<String>,
    keyboard: HHOOK,
    mouse: HHOOK,
    timer: usize,
    modified: bool,
    pending: Option<Instant>,
    released: Option<Instant>,
    escape: bool,
}

// Hooks and timers run exclusively on the installing Win32 event loop. They
// never open devices, wait for a webview, or forward unrelated input to Rust tasks.
thread_local! {
    static BINDING:RefCell<Option<Binding>>=const{RefCell::new(None)};
    static CARDS:RefCell<HashMap<isize,String>>=RefCell::new(HashMap::new());
}

enum Command {
    Bind(Preferences, Sender<Result<()>>),
    Track(isize, Option<String>),
    Stop(Sender<()>),
}

pub struct Hooks {
    thread: u32,
    commands: Sender<Command>,
}

impl Hooks {
    // Windows silently removes low-level hooks if their message pump stalls.
    // Keep webview creation and all other UI work off this thread.
    pub fn start(tx: Sender<Input>) -> Result<Self> {
        let (ready, id) = mpsc::channel();
        let (commands, rx) = mpsc::channel();
        std::thread::Builder::new()
            .name("voxpane-input".into())
            .spawn(move || unsafe {
                let mut msg = MSG::default();
                PeekMessageW(&mut msg, null_mut(), 0, 0, PM_NOREMOVE);
                if ready.send(GetCurrentThreadId()).is_err() {
                    return;
                }
                while GetMessageW(&mut msg, null_mut(), 0, 0) > 0 {
                    if msg.message == WM_APP {
                        for command in rx.try_iter() {
                            match command {
                                Command::Bind(prefs, reply) => {
                                    let _ = reply.send(install(&prefs, tx.clone()));
                                }
                                Command::Track(hwnd, label) => track(hwnd, label),
                                Command::Stop(reply) => {
                                    clear();
                                    let _ = reply.send(());
                                    return;
                                }
                            }
                        }
                    } else {
                        DispatchMessageW(&msg);
                    }
                }
                clear();
            })?;
        Ok(Self {
            thread: id.recv()?,
            commands,
        })
    }

    fn send(&self, command: Command) -> Result<()> {
        self.commands
            .send(command)
            .map_err(|_| anyhow::anyhow!("Input thread stopped"))?;
        ensure!(
            unsafe { PostThreadMessageW(self.thread, WM_APP, 0, 0) } != 0,
            "Cannot wake input thread"
        );
        Ok(())
    }

    pub fn bind(&self, prefs: &Preferences) -> Result<()> {
        let (reply, result) = mpsc::channel();
        self.send(Command::Bind(prefs.clone(), reply))?;
        result.recv()?
    }

    pub fn track(&self, hwnd: isize, label: Option<String>) {
        let _ = self.send(Command::Track(hwnd, label));
    }

    pub fn stop(&self) {
        let (reply, done) = mpsc::channel();
        if self.send(Command::Stop(reply)).is_ok() {
            let _ = done.recv();
        }
    }
}

fn track(hwnd: isize, label: Option<String>) {
    CARDS.with_borrow_mut(|cards| {
        if let Some(label) = label {
            cards.insert(hwnd, label);
        } else {
            cards.remove(&hwnd);
        }
    });
}

fn install(prefs: &Preferences, tx: Sender<Input>) -> Result<()> {
    ensure!(
        prefs.modifier_delay <= 1000,
        "Recording delay must be 0–1000 ms"
    );
    if prefs.shortcut.is_empty() {
        clear();
        return Ok(());
    }
    let shortcut = crate::shortcut::parse(&prefs.shortcut)?;
    // Both hooks use this executable's module and are removed together on rebind/exit.
    unsafe {
        let module = GetModuleHandleW(std::ptr::null());
        let keyboard = SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_proc), module, 0);
        ensure!(!keyboard.is_null(), "Cannot register keyboard shortcut");
        let mouse = SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_proc), module, 0);
        if mouse.is_null() {
            UnhookWindowsHookEx(keyboard);
            anyhow::bail!("Cannot register mouse shortcut")
        }
        clear();
        BINDING.set(Some(Binding {
            shortcut,
            modifier_delay: Duration::from_millis(prefs.modifier_delay),
            escape_delay: Duration::from_millis(prefs.escape_delay),
            tx,
            gesture: Gesture::default(),
            target: None,
            keyboard,
            mouse,
            timer: 0,
            modified: false,
            pending: None,
            released: None,
            escape: false,
        }));
    }
    Ok(())
}
fn clear() {
    if let Some(mut b) = BINDING.take() {
        unsafe {
            UnhookWindowsHookEx(b.mouse);
            UnhookWindowsHookEx(b.keyboard);
            b.stop_timer();
            b.cancel();
        }
    }
}
impl Binding {
    fn cancel(&mut self) -> bool {
        if self.gesture.cancel() {
            if self.pending.is_none() {
                let _ = self.tx.send(Input::Cancel);
            }
            return true;
        }
        false
    }

    // The worker still holds back a take whose release arrived just before Escape.
    fn cancel_released(&mut self, now: Instant) -> bool {
        let late = self
            .released
            .take()
            .is_some_and(|at| now.duration_since(at) <= self.escape_delay);
        if late {
            let _ = self.tx.send(Input::Cancel);
        }
        late
    }

    // A focused webview can receive Escape without a keyboard hook callback.
    // Check during the hold and once more before accepting the shortcut's key-up.
    fn check_escape(&mut self) {
        if escape_down() {
            self.cancel();
        }
    }

    fn start(&mut self, pressed: Instant) {
        if matches!(self.shortcut.key, 0xA4 | 0xA5) {
            // An unused VK prevents a held Alt from opening the menu.
            unsafe {
                keybd_event(0xE8, 0, 0, MARKER);
                keybd_event(0xE8, 0, KEYEVENTF_KEYUP, MARKER);
            }
        }
        let _ = self.tx.send(Input::Press(pressed, self.target.clone()));
    }
    fn stop_timer(&mut self) {
        if self.timer != 0 {
            unsafe {
                KillTimer(null_mut(), self.timer);
            }
            self.timer = 0
        }
    }
    fn event(&mut self, key: u32, down: bool) -> bool {
        let now = Instant::now();
        // Let Windows see both edges of a modifier. A second key or mouse
        // button during the initial hold belongs to the foreground app.
        if self.pending.is_some() && down && key != self.shortcut.key {
            self.pending = None;
            self.stop_timer();
            self.gesture = Gesture::default();
            self.modified = true;
            return false;
        }
        if key == u32::from(VK_ESCAPE) {
            if !down {
                return std::mem::take(&mut self.escape);
            }
            self.escape |= self.cancel() || self.cancel_released(now);
            return self.escape;
        } else if key != self.shortcut.key {
            // Pressing a chord twice can include releasing and pressing Ctrl again.
            if down && !self.shortcut.uses_modifier(key) {
                self.gesture.disarm()
            }
            return false;
        } else if self.modified {
            self.modified = down;
            return false;
        }
        let modifier = (0xA0..=0xA5).contains(&key);
        if down {
            if self.gesture.down(now) {
                if !self
                    .shortcut
                    .matches(|v| unsafe { GetAsyncKeyState(v as i32) < 0 })
                {
                    self.modified = true;
                    self.gesture = Gesture::default();
                    return false;
                }
                let hwnd = unsafe { GetForegroundWindow() } as isize;
                self.target = CARDS.with_borrow(|cards| cards.get(&hwnd).cloned());
                self.timer = unsafe { SetTimer(null_mut(), 0, 20, Some(tick)) };
                if modifier && !self.modifier_delay.is_zero() {
                    self.pending = Some(now);
                } else {
                    self.start(now);
                }
            }
        } else {
            self.stop_timer();
            self.check_escape();
            let started = self.pending.take().is_none();
            self.released = started.then_some(now);
            self.gesture.up(
                now,
                Duration::from_millis(unsafe { GetDoubleClickTime() }.into()),
                &self.tx,
                self.target.take(),
                started,
            );
        }
        !modifier
    }
}
unsafe extern "system" fn tick(_: *mut std::ffi::c_void, _: u32, id: usize, _: u32) {
    BINDING.with_borrow_mut(|b| {
        if let Some(b) = b.as_mut().filter(|b| b.timer == id) {
            if GetForegroundWindow().is_null() {
                // A desktop switch can lose key-up. Discard rather than submit.
                b.cancel();
                b.pending = None;
                b.gesture = Gesture::default();
                b.stop_timer();
            } else if let Some(press) = b.pending {
                if press.elapsed() >= b.modifier_delay {
                    b.pending = None;
                    b.start(press);
                }
            } else {
                b.check_escape();
            }
        }
    });
}
unsafe extern "system" fn keyboard_proc(code: i32, msg: usize, data: isize) -> isize {
    if code >= 0 {
        let info = &*(data as *const KBDLLHOOKSTRUCT);
        let down = matches!(msg as u32, WM_KEYDOWN | WM_SYSKEYDOWN);
        // Some input sources supply an unsided virtual key.
        let extended = u32::from(info.flags & LLKHF_EXTENDED != 0);
        let key = match info.vkCode {
            16 => 0xA0 + u32::from(info.scanCode == 0x36),
            17 => 0xA2 + extended,
            18 => 0xA4 + extended,
            vk => vk,
        };
        if info.dwExtraInfo != MARKER && handle(key, down) {
            return 1;
        }
    }
    CallNextHookEx(null_mut(), code, msg, data)
}
unsafe extern "system" fn mouse_proc(code: i32, msg: usize, data: isize) -> isize {
    if code >= 0 {
        let key = match msg as u32 {
            WM_MBUTTONDOWN | WM_MBUTTONUP => 4,
            WM_XBUTTONDOWN | WM_XBUTTONUP => {
                4 + ((*(data as *const MSLLHOOKSTRUCT)).mouseData >> 16)
            }
            WM_LBUTTONDOWN | WM_RBUTTONDOWN => 0,
            _ => return CallNextHookEx(null_mut(), code, msg, data),
        };
        if handle(key, !matches!(msg as u32, WM_MBUTTONUP | WM_XBUTTONUP)) {
            return 1;
        }
    }
    CallNextHookEx(null_mut(), code, msg, data)
}
fn handle(key: u32, down: bool) -> bool {
    BINDING.with(|slot| {
        slot.try_borrow_mut()
            .ok()
            .and_then(|mut b| b.as_mut().map(|b| b.event(key, down)))
            .unwrap_or(false)
    })
}

#[test]
#[ignore = "Injects system-wide keys; run on an unlocked, idle Windows desktop with Voxpane closed"]
fn windows_hold_and_rebind() {
    use std::time::Duration;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{VK_F14, VK_LCONTROL};

    let (tx, rx) = mpsc::channel();
    let hooks = Hooks::start(tx).unwrap();
    for (name, ctrl) in [("F14", false), ("Ctrl+F14", true)] {
        hooks
            .bind(&Preferences {
                shortcut: name.into(),
                ..Default::default()
            })
            .unwrap();
        let send = |key: u16, down| unsafe {
            keybd_event(key as u8, 0, if down { 0 } else { KEYEVENTF_KEYUP }, 0)
        };
        if ctrl {
            send(VK_LCONTROL, true);
        }
        send(VK_F14, true);
        let start = rx.recv_timeout(Duration::from_secs(2));
        if ctrl {
            // Releasing the modifier first must still finish on F14 up.
            send(VK_LCONTROL, false);
        }
        std::thread::sleep(Duration::from_millis(300));
        send(VK_F14, false);
        assert!(matches!(start, Ok(Input::Press(_, None))), "{name} down");
        assert!(
            matches!(rx.recv_timeout(Duration::from_secs(2)), Ok(Input::Release)),
            "{name} up"
        );
    }
    hooks.stop();
}
