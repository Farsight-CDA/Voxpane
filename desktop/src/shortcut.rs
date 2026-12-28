use anyhow::{bail, ensure, Result};

#[derive(Debug, PartialEq)]
pub struct Shortcut {
    pub key: u32,
    pub modifiers: u8,
}

// The picker stores DOM codes, stripping Key and Digit prefixes.
pub fn parse(value: &str) -> Result<Shortcut> {
    let mut parts = value.split('+');
    let name = parts.next_back().unwrap();
    let mut modifiers = 0;
    for part in parts {
        let bit = match part {
            "Shift" => 1,
            "Ctrl" | "Control" => 2,
            "Alt" => 4,
            "Super" | "Meta" => 8,
            _ => bail!("Unknown modifier: {part}"),
        };
        ensure!(modifiers & bit == 0, "Duplicate modifier");
        modifiers |= bit;
    }
    let key = match name {
        "Middle" => 4,
        "Mouse4" => 5,
        "Mouse5" => 6,
        "ContextMenu" => 0x5D,
        "ShiftLeft" => 0xA0,
        "ShiftRight" => 0xA1,
        "ControlLeft" => 0xA2,
        "ControlRight" => 0xA3,
        "AltLeft" => 0xA4,
        "AltRight" => 0xA5,
        "Backspace" => 8,
        "Tab" => 9,
        "Enter" | "NumpadEnter" => 13,
        "Pause" | "MediaPause" => 19,
        "CapsLock" => 20,
        "Space" => 32,
        "PageUp" => 33,
        "PageDown" => 34,
        "End" => 35,
        "Home" => 36,
        "ArrowLeft" => 37,
        "ArrowUp" => 38,
        "ArrowRight" => 39,
        "ArrowDown" => 40,
        "PrintScreen" => 44,
        "Insert" => 45,
        "Delete" => 46,
        "NumpadMultiply" => 106,
        "NumpadAdd" => 107,
        "NumpadSubtract" => 109,
        "NumpadDecimal" => 110,
        "NumpadDivide" => 111,
        "NumLock" => 144,
        "ScrollLock" => 145,
        "AudioVolumeMute" => 173,
        "AudioVolumeDown" => 174,
        "AudioVolumeUp" => 175,
        "MediaTrackNext" => 176,
        "MediaTrackPrevious" => 177,
        "MediaStop" => 178,
        "MediaPlayPause" => 179,
        "Semicolon" => 186,
        "Equal" => 187,
        "Comma" => 188,
        "Minus" => 189,
        "Period" => 190,
        "Slash" => 191,
        "Backquote" => 192,
        "BracketLeft" => 219,
        "Backslash" => 220,
        "BracketRight" => 221,
        "Quote" => 222,
        "IntlBackslash" => 226,
        "MediaPlay" => 250,
        _ => match name.as_bytes() {
            [c @ (b'A'..=b'Z' | b'0'..=b'9')] => u32::from(*c),
            _ if name.starts_with("Numpad") && matches!(&name.as_bytes()[6..], [b'0'..=b'9']) => {
                96 + u32::from(name.as_bytes()[6] - b'0')
            }
            _ => name
                .strip_prefix('F')
                .and_then(|n| n.parse::<u32>().ok())
                .filter(|n| (1..=24).contains(n))
                .map(|n| 111 + n)
                .ok_or_else(|| anyhow::anyhow!("Unsupported shortcut: {value}"))?,
        },
    };
    match key {
        4..=6 | 0xA0..=0xA5 => ensure!(modifiers == 0, "Choose a single mouse button or modifier"),
        0x5D | 112..=135 => (),
        _ => ensure!(
            modifiers & 14 != 0,
            "Choose a shortcut with Ctrl, Alt or Super"
        ),
    }
    Ok(Shortcut { key, modifiers })
}

impl Shortcut {
    const MODIFIERS: [[u32; 2]; 4] = [[160, 161], [162, 163], [164, 165], [91, 92]];

    pub fn uses_modifier(&self, key: u32) -> bool {
        Self::MODIFIERS
            .iter()
            .enumerate()
            .any(|(i, sides)| self.modifiers & (1 << i) != 0 && sides.contains(&key))
    }

    pub fn matches(&self, pressed: impl Fn(u32) -> bool) -> bool {
        Self::MODIFIERS.into_iter().enumerate().all(|(i, sides)| {
            sides.into_iter().any(|vk| vk != self.key && pressed(vk))
                == (self.modifiers & (1 << i) != 0)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_modifiers() {
        for (name, vk) in [("F14", 125), ("F20", 131), ("Mouse4", 5), ("F24", 135)] {
            let key = parse(name).unwrap();
            assert_eq!(key.key, vk);
            assert!(key.matches(|_| false));
            assert!(!key.matches(|k| k == 162));
        }
        let ctrl = parse("Ctrl+A").unwrap();
        assert!(ctrl.uses_modifier(162));
        assert!(!ctrl.uses_modifier(160));
        assert_eq!(ctrl.key, 65);
        assert!(ctrl.matches(|k| k == 163));
        assert!(!ctrl.matches(|k| k == 162 || k == 160));
        assert!(!ctrl.matches(|_| false));
        assert!(parse("Ctrl+Shift+Alt+Super+F14")
            .unwrap()
            .matches(|k| [162, 161, 165, 92].contains(&k)));
        assert!(parse("AltRight").unwrap().matches(|k| k == 165));
        for bad in ["A", "Shift+A", "Ctrl+Escape", "F25", "Ctrl+Ctrl+B"] {
            assert!(parse(bad).is_err());
        }
    }
}
