//! Classify presses at the input source, independently of microphone startup.
use crate::Input;
use std::{
    sync::mpsc::Sender,
    time::{Duration, Instant},
};

pub const TAP: Duration = Duration::from_millis(220);

#[derive(Default)]
pub struct Gesture {
    pressed: Option<Instant>,
    canceled: bool,
    last_tap: Option<Instant>,
}

impl Gesture {
    pub fn down(&mut self, now: Instant) -> bool {
        if self.pressed.is_some() {
            return false; // key repeat
        }
        self.pressed = Some(now);
        true
    }

    pub fn disarm(&mut self) {
        self.last_tap = None;
    }

    pub fn cancel(&mut self) -> bool {
        self.disarm();
        self.pressed.is_some() && !std::mem::replace(&mut self.canceled, true)
    }

    pub fn up(
        &mut self,
        now: Instant,
        interval: Duration,
        tx: &Sender<Input>,
        target: Option<String>,
        started: bool,
    ) {
        let Some(press) = self.pressed.take() else {
            return;
        };
        if std::mem::take(&mut self.canceled) {
            return;
        }
        let previous = self.last_tap.take();
        let tap = now.duration_since(press) <= TAP;
        if started {
            let _ = tx.send(if tap { Input::Tap } else { Input::Release });
        }
        if tap {
            if previous.is_some_and(|first| press.duration_since(first) <= interval) {
                // A separate event also works if opening the microphone failed.
                let _ = tx.send(Input::Open(target));
            } else {
                self.last_tap = Some(press);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn two_short_presses_open_once_and_a_hold_always_sends() {
        let (tx, rx) = mpsc::channel();
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        let mut g = Gesture::default();
        for (down, up) in [(0, 40), (300, 410), (450, 480), (500, 800)] {
            assert!(g.down(at(down)));
            assert!(!g.down(at(down + 10)));
            g.up(
                at(up),
                Duration::from_millis(300),
                &tx,
                Some("card".into()),
                true,
            );
        }
        assert!(matches!(rx.try_recv(), Ok(Input::Tap)));
        assert!(matches!(rx.try_recv(), Ok(Input::Tap)));
        assert!(matches!(rx.try_recv(), Ok(Input::Open(Some(id))) if id == "card"));
        assert!(matches!(rx.try_recv(), Ok(Input::Tap)));
        assert!(matches!(rx.try_recv(), Ok(Input::Release)));
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn timeout_intervening_input_and_escape_break_a_pair() {
        let (tx, rx) = mpsc::channel();
        let start = Instant::now();
        let mut g = Gesture::default();
        for ms in [0, 301, 400, 500, 600] {
            let now = start + Duration::from_millis(ms);
            if ms == 400 {
                g.disarm()
            }
            assert!(g.down(now));
            if ms == 500 {
                assert!(g.cancel());
                assert!(!g.cancel());
                assert!(!g.down(now));
            }
            g.up(
                now + Duration::from_millis(40),
                Duration::from_millis(300),
                &tx,
                None,
                false,
            );
        }
        assert!(rx.try_recv().is_err());
    }
}
