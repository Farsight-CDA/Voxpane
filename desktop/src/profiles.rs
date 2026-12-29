//! Connection metadata only. Each platform stores credentials separately by ID.
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Profiles {
    pub entries: Vec<Profile>,
    pub selected: String,
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Profile {
    pub id: String,
    pub name: String,
    pub local: bool,
    pub model: String,
    #[serde(default)]
    pub listening_model: String,
    // The plugin version that the user connected to anyway.
    #[serde(default)]
    pub accepted: String,
}

pub fn name(input: &str, fallback: &str) -> Result<String> {
    let text = input.trim();
    let text = if text.is_empty() { fallback } else { text };
    ensure!(
        !text.is_empty() && text.chars().count() <= 80 && !text.chars().any(char::is_control),
        "Enter a connection name of up to 80 characters"
    );
    Ok(text.to_owned())
}

impl Profiles {
    /// This computer is always available. Returns whether anything changed.
    pub fn include_local(&mut self) -> bool {
        const NAME: &str = "This computer";
        let index = self.entries.iter().position(|p| p.local);
        if index == Some(0) && self.entries[0].name == NAME {
            return false;
        }
        let mut local = index.map_or_else(
            || Profile {
                id: uuid::Uuid::new_v4().to_string(),
                local: true,
                ..Default::default()
            },
            |i| self.entries.remove(i),
        );
        local.name = NAME.into();
        self.entries.insert(0, local);
        true
    }

    pub fn get(&self, id: &str) -> Result<&Profile> {
        self.entries
            .iter()
            .find(|p| p.id == id)
            .context("Unknown connection")
    }

    // Only Windows can keep a remote connection.
    #[cfg(any(windows, test))]
    pub fn add(&mut self, profile: Profile) -> Result<()> {
        ensure!(
            !profile.id.is_empty() && !self.entries.iter().any(|p| p.id == profile.id),
            "Invalid or duplicate connection ID"
        );
        ensure!(!profile.local, "This computer is always available");
        self.entries.push(profile);
        Ok(())
    }

    pub fn select(&mut self, id: Option<&str>) -> Result<()> {
        self.selected = match id {
            Some(id) => self.get(id)?.id.clone(),
            None => String::new(),
        };
        Ok(())
    }

    pub fn rename(&mut self, id: &str, input: &str) -> Result<()> {
        let profile = self
            .entries
            .iter_mut()
            .find(|p| p.id == id)
            .context("Unknown connection")?;
        ensure!(!profile.local, "This computer keeps its name");
        profile.name = name(input, "")?;
        Ok(())
    }

    pub fn remove(&mut self, id: &str) -> Result<()> {
        ensure!(!self.get(id)?.local, "This computer is always available");
        self.entries.retain(|p| p.id != id);
        if self.selected == id {
            self.selected.clear();
        }
        Ok(())
    }

    pub fn accept(&mut self, id: &str, plugin: &str) {
        if let Some(p) = self.entries.iter_mut().find(|p| p.id == id) {
            p.accepted = plugin.to_owned();
        }
    }

    pub fn set_model(&mut self, id: &str, model: &str, listening: bool) -> bool {
        // Unsaved connections have no persistent preferences.
        let Some(p) = self.entries.iter_mut().find(|p| p.id == id) else {
            return false;
        };
        let field = if listening {
            &mut p.listening_model
        } else {
            &mut p.model
        };
        if field == model {
            return false;
        }
        *field = model.to_owned();
        true
    }
}

#[test]
fn profile_changes_are_scoped() {
    let mut profiles = Profiles::default();
    for id in ["one", "two"] {
        profiles
            .add(Profile {
                id: id.into(),
                name: id.into(),
                ..Default::default()
            })
            .unwrap();
    }
    assert!(profiles.include_local());
    assert!(!profiles.include_local());
    let local = profiles.entries[0].id.clone();
    assert!(profiles.entries[0].local && profiles.entries.len() == 3);
    assert!(profiles.rename(&local, "Other").is_err());
    assert!(profiles.remove(&local).is_err());
    profiles.select(Some("one")).unwrap();
    assert!(profiles.select(Some("unknown")).is_err());
    assert!(profiles.add(profiles.get("one").unwrap().clone()).is_err());
    profiles.rename("one", " Work ").unwrap();
    assert!(profiles.rename("one", " ").is_err());
    assert_eq!(profiles.get("one").unwrap().name, "Work");
    assert!(profiles.set_model("one", "audio", true));
    assert!(!profiles.set_model("one", "audio", true));
    assert!(profiles.get("two").unwrap().listening_model.is_empty());
    profiles.remove("two").unwrap();
    assert_eq!(profiles.selected, "one");
    profiles.remove("one").unwrap();
    assert!(profiles.selected.is_empty());
}
