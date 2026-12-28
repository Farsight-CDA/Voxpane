//! A press keeps its disposition through release, even if the foreground changes.
#[derive(Clone, Copy, Default, PartialEq, Debug)]
pub enum Action {
    #[default]
    Pass,
    Suppress,
    Start,
    Finish,
    Cancel,
    Forward(u8, bool),
}

#[derive(Default, Debug)]
enum Press {
    #[default]
    Idle,
    Passing,
    Waiting(u8),
    Forwarding(u8),
    Recording,
    Canceled,
}

#[derive(Default)]
pub struct Gesture {
    press: Press,
    tap_until: u64,
    armed_until: Option<u64>,
}

impl Gesture {
    // The modifier's delay already filters out taps before recording starts.
    pub fn modifier_started(&mut self) {
        self.tap_until = 0;
    }

    pub fn down(&mut self, now: u64, immediate: bool, forward: u8, delay: u64) -> Action {
        if self.held() {
            return if matches!(self.press, Press::Passing) {
                Action::Pass
            } else {
                Action::Suppress
            };
        }
        let armed = self.armed_until.take().is_some_and(|end| now <= end);
        self.tap_until = now + 220;
        if immediate || armed {
            self.press = Press::Recording;
            Action::Start
        } else if forward == 0 {
            self.press = Press::Passing;
            Action::Pass
        } else {
            self.tap_until = now + delay;
            self.press = Press::Waiting(forward);
            Action::Suppress
        }
    }

    pub fn tick(&mut self, now: u64) -> Action {
        if let Press::Waiting(key) = self.press {
            if now > self.tap_until {
                self.press = Press::Forwarding(key);
                return Action::Forward(key, true);
            }
        }
        Action::Pass
    }

    pub fn up(&mut self, now: u64, double_click: u64) -> Action {
        let tap = now <= self.tap_until;
        let press = std::mem::take(&mut self.press);
        if tap && matches!(press, Press::Passing | Press::Waiting(_)) {
            self.armed_until = Some(now + double_click);
        }
        match press {
            Press::Passing | Press::Idle => Action::Pass,
            Press::Forwarding(key) => Action::Forward(key, false),
            Press::Recording if tap => Action::Cancel,
            Press::Recording => Action::Finish,
            _ => Action::Suppress,
        }
    }
    pub fn held(&self) -> bool {
        !matches!(self.press, Press::Idle)
    }
    pub fn recording(&self) -> bool {
        matches!(self.press, Press::Recording)
    }
    pub fn disarm(&mut self) {
        self.armed_until = None
    }
    pub fn cancel(&mut self) -> Action {
        self.disarm();
        let result = match self.press {
            Press::Recording => Action::Cancel,
            Press::Waiting(_) => Action::Suppress,
            _ => return Action::Pass,
        };
        self.press = Press::Canceled;
        result
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn short_modifier_delay_replaces_tap_threshold() {
        let mut g = super::Gesture::default();
        assert_eq!(g.down(10, true, 0, 220), super::Action::Start);
        g.modifier_started();
        assert_eq!(g.up(110, 500), super::Action::Finish);
        assert_eq!(g.down(200, true, 0, 220), super::Action::Start);
        assert_eq!(g.up(300, 500), super::Action::Cancel);
    }

    use super::{Action::*, Gesture};
    #[test]
    fn escape_during_focused_follow_up_suppresses_release() {
        let mut g = Gesture::default();
        assert_eq!(g.down(0, true, 124, 80), Start);
        assert!(g.recording());
        assert_eq!(g.cancel(), Cancel);
        assert!(!g.recording());
        assert_eq!(g.down(900, true, 124, 80), Suppress);
        assert_eq!(g.up(1000, 400), Suppress);
        assert_eq!(g.down(1100, true, 124, 80), Start);
        assert_eq!(g.up(1500, 400), Finish);
    }

    #[test]
    fn double_click_and_follow_up() {
        let mut g = Gesture::default();
        assert_eq!(g.down(0, false, 0, 220), Pass);
        assert_eq!(g.down(1, true, 0, 220), Pass);
        assert_eq!(g.up(60, 400), Pass);
        assert_eq!(g.down(460, false, 0, 220), Start);
        assert_eq!(g.down(700, false, 0, 220), Suppress);
        assert_eq!(g.up(701, 400), Finish);
        assert_eq!(g.down(800, true, 0, 220), Start);
        assert_eq!(g.up(1020, 400), Cancel);
        g.down(1100, false, 0, 220);
        g.up(1120, 400);
        g.disarm();
        assert_eq!(g.down(1150, false, 0, 220), Pass);
        g.up(1200, 400);
        assert_eq!(g.down(1601, false, 0, 220), Pass);
    }
    #[test]
    fn forwarding_and_escape() {
        let mut g = Gesture::default();
        assert_eq!(g.down(1, false, 124, 80), Suppress);
        assert_eq!(g.tick(81), Pass);
        assert_eq!(g.tick(82), Forward(124, true));
        assert_eq!(g.tick(90), Pass);
        assert_eq!(g.up(100, 300), Forward(124, false));
        g.down(200, false, 124, 80);
        assert_eq!(g.cancel(), Suppress);
        assert_eq!(g.tick(299), Pass);
        assert_eq!(g.up(300, 300), Suppress);
        g.down(400, false, 124, 80);
        g.up(420, 300);
        assert_eq!(g.down(440, false, 124, 80), Start);
        assert_eq!(g.cancel(), Cancel);
        assert_eq!(g.up(1000, 300), Suppress);
    }
}
