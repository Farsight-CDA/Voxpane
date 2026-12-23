use crate::{
    gesture::{Action, Gesture},
    Input, Preferences,
};
use anyhow::{ensure, Result};
use std::{cell::RefCell, collections::HashMap, ptr::null_mut, sync::mpsc::Sender, time::Instant};
use windows_sys::Win32::{
    System::LibraryLoader::GetModuleHandleW,
    UI::{
        Input::KeyboardAndMouse::{
            keybd_event, GetAsyncKeyState, GetDoubleClickTime, KEYEVENTF_KEYUP,
        },
        WindowsAndMessaging::*,
    },
};

const MARKER: usize = u32::from_be_bytes(*b"VOXP") as usize;
struct Binding {
    key: u32,
    tap: bool,
    forward: u8,
    delay: u64,
    modifier_delay: u64,
    tx: Sender<Input>,
    clock: Instant,
    gesture: Gesture,
    keyboard: HHOOK,
    mouse: HHOOK,
    timer: usize,
    modified: bool,
    pending: Option<(u64, Option<String>)>,
    escape: bool,
}

// Hooks and timers run exclusively on the installing Win32 event loop. They
// never open devices, wait for a webview, or forward unrelated input to Rust tasks.
thread_local! {
    static BINDING:RefCell<Option<Binding>>=const{RefCell::new(None)};
    static CARDS:RefCell<HashMap<isize,String>>=RefCell::new(HashMap::new());
}

pub fn track(hwnd: isize, label: Option<String>) {
    CARDS.with_borrow_mut(|cards| {
        if let Some(label) = label {
            cards.insert(hwnd, label);
        } else {
            cards.remove(&hwnd);
        }
    });
}

pub fn key(value: &str) -> Option<u32> {
    match value {
        "Middle" => Some(4),
        "Mouse4" => Some(5),
        "Mouse5" => Some(6),
        "ContextMenu" => Some(0x5D),
        "ShiftLeft" => Some(0xA0),
        "ShiftRight" => Some(0xA1),
        "ControlLeft" => Some(0xA2),
        "ControlRight" => Some(0xA3),
        "AltLeft" => Some(0xA4),
        "AltRight" => Some(0xA5),
        _ => value
            .strip_prefix('F')?
            .parse::<u32>()
            .ok()
            .filter(|n| (1..=24).contains(n))
            .map(|n| 111 + n),
    }
}

pub fn install(prefs: &Preferences, tx: Sender<Input>) -> Result<()> {
    ensure!(prefs.modifier_delay <= 1000, "Recording delay must be 0–1000 ms");
    let Some(key) = key(&prefs.shortcut) else {
        ensure!(
            !prefs.tap && prefs.forward == 0,
            "Click then hold requires a mouse button, F-key, context menu key or modifier"
        );
        clear();
        return Ok(());
    };
    ensure!(
        prefs.forward == 0
            || (prefs.tap
                && (124..=135).contains(&prefs.forward)
                && u32::from(prefs.forward) != key),
        "Choose a different forwarding key"
    );
    ensure!(
        (50..=1000).contains(&prefs.delay),
        "Forwarding delay must be 50–1000 ms"
    );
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
            key,
            tap: prefs.tap && !(0xA0..=0xA5).contains(&key),
            forward: prefs.forward,
            delay: prefs.delay,
            modifier_delay: prefs.modifier_delay,
            tx,
            clock: Instant::now(),
            gesture: Gesture::default(),
            keyboard,
            mouse,
            timer: 0,
            modified: false,
            pending: None,
            escape: false,
        }));
    }
    Ok(())
}
pub fn clear() {
    if let Some(mut b) = BINDING.take() {
        unsafe {
            UnhookWindowsHookEx(b.mouse);
            UnhookWindowsHookEx(b.keyboard);
            b.stop_timer();
            b.gesture.cancel();
            if let Action::Forward(k, false) = b.gesture.up(0, 0) {
                forward(k, false)
            }
        }
    }
}
fn forward(key: u8, down: bool) {
    // Tag synthetic F13–F24 events so they cannot activate this binding.
    unsafe { keybd_event(key, 0, if down { 0 } else { KEYEVENTF_KEYUP }, MARKER) }
}
impl Binding {
    fn start_modifier(&mut self, target: Option<String>) {
        if matches!(self.key, 0xA4 | 0xA5) {
            // An unused VK prevents a held Alt from opening the menu.
            forward(0xE8, true);
            forward(0xE8, false);
        }
        self.gesture.modifier_started();
        let _ = self.tx.send(Input::Native(target));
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
        let now = self.clock.elapsed().as_millis() as u64;
        // Let Windows see both edges of a modifier. A second key or mouse
        // button during the initial hold belongs to the foreground app.
        if self.pending.is_some() {
            if key == self.key && down {
                return false;
            }
            if down || key == self.key {
                self.pending = None;
                self.stop_timer();
                self.gesture.cancel();
                self.gesture.up(now, 0);
                self.modified = down;
                return false;
            }
        }
        let mut target = None;
        let action = if key == 27 {
            if self.escape {
                self.escape = down;
                return true;
            }
            if !down {
                return false;
            }
            let a = self.gesture.cancel();
            self.escape = a != Action::Pass;
            a
        } else if key != self.key {
            if down {
                self.gesture.disarm()
            }
            return false;
        } else if self.modified {
            self.modified = down;
            return false;
        } else if down {
            if !self.gesture.held() {
                // Generic VK_MENU/CONTROL/SHIFT also include the bound side.
                if (0xA0..=0xA5).chain([91, 92]).any(|v| {
                    v != key && unsafe { GetAsyncKeyState(v as i32) < 0 }
                })
                {
                    self.modified = true;
                    self.gesture.disarm();
                    return false;
                }
                let hwnd = unsafe { GetForegroundWindow() } as isize;
                target = CARDS.with_borrow(|cards| cards.get(&hwnd).cloned());
                self.timer = unsafe { SetTimer(null_mut(), 0, 20, Some(tick)) };
            }
            self.gesture
                .down(now, !self.tap || target.is_some(), self.forward, self.delay)
        } else {
            self.stop_timer();
            self.gesture.up(now, unsafe { GetDoubleClickTime() } as u64)
        };
        match action {
            Action::Pass => return false,
            Action::Forward(k, down) => forward(k, down),
            Action::Start if (0xA0..=0xA5).contains(&key) => {
                if self.modifier_delay == 0 {
                    self.start_modifier(target);
                } else {
                    self.pending = Some((now + self.modifier_delay, target));
                }
            }
            Action::Start => {
                let _ = self.tx.send(Input::Native(target));
            }
            Action::Finish => {
                let _ = self.tx.send(Input::Release);
            }
            Action::Cancel => {
                let _ = self.tx.send(Input::Cancel);
            }
            Action::Suppress => {}
        }
        !(0xA0..=0xA5).contains(&key)
    }
}
unsafe extern "system" fn tick(_: *mut std::ffi::c_void, _: u32, id: usize, _: u32) {
    BINDING.with_borrow_mut(|b| {
        if let Some(b) = b.as_mut().filter(|b| b.timer == id) {
            let now = b.clock.elapsed().as_millis() as u64;
            if GetForegroundWindow().is_null() {
                b.pending = None;
                // A desktop switch can lose key-up. Discard rather than submit.
                if b.gesture.cancel() == Action::Cancel {
                    let _ = b.tx.send(Input::Cancel);
                }
                if let Action::Forward(k, false) = b.gesture.up(now, 0) {
                    forward(k, false)
                }
                b.gesture.disarm();
                b.stop_timer();
            } else if let Some((_, target)) = b.pending.take_if(|(at, _)| now >= *at) {
                b.start_modifier(target);
            } else if let Action::Forward(k, true) = b.gesture.tick(now) {
                forward(k, true)
            }
        }
    });
}
unsafe extern "system" fn keyboard_proc(code: i32, msg: usize, data: isize) -> isize {
    if code >= 0 {
        let info = &*(data as *const KBDLLHOOKSTRUCT);
        // Some input sources supply an unsided virtual key.
        let extended = u32::from(info.flags & LLKHF_EXTENDED != 0);
        let key = match info.vkCode {
            16 => 0xA0 + u32::from(info.scanCode == 0x36),
            17 => 0xA2 + extended,
            18 => 0xA4 + extended,
            vk => vk,
        };
        if info.dwExtraInfo != MARKER
            && handle(key, matches!(msg as u32, WM_KEYDOWN | WM_SYSKEYDOWN))
        {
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
