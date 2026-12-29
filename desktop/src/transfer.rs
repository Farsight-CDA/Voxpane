//! Resumable uploads. Content travels in parts named after their hash, so a lost connection
//! costs at most the part on its way. OpenCode's file API stores them, the plugin joins them.
use crate::cache::hex;
use ring::digest::{digest, SHA256};
use std::{
    ops::Range,
    sync::{Mutex, MutexGuard},
    time::Duration,
};

pub const SMALLEST: usize = 16 * 1024;
const LARGEST: usize = 8 * 1024 * 1024;
// How long the next part should take at the speed of the previous one.
const TARGET: Duration = Duration::from_secs(4);

pub struct Content {
    pub bytes: Vec<u8>,
    // Everything that was cut so far, from the start and without gaps.
    parts: Mutex<Vec<Part>>,
}

#[derive(Clone)]
pub struct Part {
    pub range: Range<usize>,
    pub hash: String,
    arrived: bool,
}

impl From<Vec<u8>> for Content {
    fn from(bytes: Vec<u8>) -> Self {
        Self {
            bytes,
            parts: Default::default(),
        }
    }
}

impl Content {
    fn parts(&self) -> MutexGuard<'_, Vec<Part>> {
        self.parts.lock().unwrap()
    }

    // A part is only cut for good once it has arrived. After a failure, a smaller one can follow.
    pub fn next(&self, size: usize) -> Option<Part> {
        let parts = self.parts();
        if let Some(part) = parts.iter().find(|part| !part.arrived) {
            return Some(part.clone());
        }
        let start = parts.last().map_or(0, |part| part.range.end);
        let rest = self.bytes.len() - start;
        // A tiny last part would cost more than it saves.
        let size = if rest <= size + size / 2 { rest } else { size };
        let range = start..start + size;
        (rest > 0).then(|| Part {
            hash: hex(digest(&SHA256, &self.bytes[range.clone()])),
            range,
            arrived: false,
        })
    }

    pub fn arrived(&self, part: &Part) {
        let mut parts = self.parts();
        match parts.iter_mut().find(|p| p.range == part.range) {
            Some(part) => part.arrived = true,
            None => parts.push(Part {
                arrived: true,
                ..part.clone()
            }),
        }
    }

    pub fn missing(&self, hashes: &[String]) {
        for part in self.parts().iter_mut() {
            part.arrived &= !hashes.contains(&part.hash);
        }
    }

    pub fn uploaded(&self) -> usize {
        let parts = self.parts();
        let arrived = parts.iter().filter(|part| part.arrived);
        arrived.map(|part| part.range.len()).sum()
    }

    pub fn hashes(&self) -> Vec<String> {
        self.parts().iter().map(|part| part.hash.clone()).collect()
    }
}

// Starts small, because the connection may have changed since the previous upload.
pub struct Size(usize);

impl Default for Size {
    fn default() -> Self {
        Self(SMALLEST)
    }
}

impl Size {
    pub fn get(&self) -> usize {
        self.0
    }

    pub fn measured(&mut self, bytes: usize, time: Duration) {
        // The delay of the connection hides the speed of a small part.
        if bytes >= SMALLEST {
            let size = bytes as f64 * TARGET.as_secs_f64() / time.as_secs_f64().max(0.001);
            self.0 = (size as usize).clamp(SMALLEST, LARGEST);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parts_follow_the_connection_and_only_missing_ones_repeat() {
        let content = Content::from(vec![7; 200_000]);
        let mut size = Size::default();
        let first = content.next(size.get()).unwrap();
        assert_eq!(first.range, 0..SMALLEST);
        content.arrived(&first);
        size.measured(SMALLEST, Duration::from_secs(1));
        let lost = content.next(size.get()).unwrap();
        assert_eq!(lost.range, SMALLEST..SMALLEST * 5);
        // The connection was lost and is slow now.
        let mut size = Size::default();
        size.measured(SMALLEST, Duration::from_secs(20));
        let second = content.next(size.get()).unwrap();
        assert_eq!(second.range, SMALLEST..SMALLEST * 2);
        content.arrived(&second);
        assert_eq!(content.uploaded(), SMALLEST * 2);

        // Equal parts share a file. The server has lost it.
        assert_eq!(first.hash, second.hash);
        content.missing(std::slice::from_ref(&first.hash));
        assert_eq!(content.uploaded(), 0);
        for range in [first.range, second.range] {
            let part = content.next(LARGEST).unwrap();
            assert_eq!(part.range, range);
            content.arrived(&part);
        }
        let last = content.next(LARGEST).unwrap();
        assert_eq!(last.range, SMALLEST * 2..200_000);
        content.arrived(&last);
        assert!(content.next(LARGEST).is_none());
        assert_eq!(content.hashes().len(), 3);
        assert_eq!(content.uploaded(), 200_000);

        // The last part takes a small rest along. Empty files have no parts.
        let content = Content::from(vec![0; SMALLEST + 100]);
        assert_eq!(content.next(SMALLEST).unwrap().range, 0..SMALLEST + 100);
        assert!(Content::from(vec![]).next(SMALLEST).is_none());
        size.measured(LARGEST, Duration::ZERO);
        assert_eq!(size.get(), LARGEST);
        size.measured(100, Duration::from_secs(9));
        assert_eq!(size.get(), LARGEST);
    }
}
