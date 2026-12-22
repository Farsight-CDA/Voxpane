//! Connection metadata only. Each platform stores credentials separately by ID.
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Profiles {
    pub entries: Vec<Profile>,
    pub selected: String,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Profile {
    pub id: String,
    pub name: String,
    pub local: bool,
    pub model: String,
    #[serde(default)]
    pub listening_model: String,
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
    pub fn get(&self, id: &str) -> Result<&Profile> {
        self.entries
            .iter()
            .find(|p| p.id == id)
            .context("Unknown connection")
    }

    pub fn add(&mut self, profile: Profile) -> Result<()> {
        ensure!(
            !profile.id.is_empty() && !self.entries.iter().any(|p| p.id == profile.id),
            "Invalid or duplicate connection ID"
        );
        ensure!(
            !profile.local || !self.entries.iter().any(|p| p.local),
            "Local is already saved"
        );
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
        profile.name = name(input, "")?;
        Ok(())
    }

    pub fn remove(&mut self, id: &str) -> Result<()> {
        self.get(id)?;
        self.entries.retain(|p| p.id != id);
        if self.selected == id {
            self.selected.clear();
        }
        Ok(())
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
                local: false,
                model: String::new(),
                listening_model: String::new(),
            })
            .unwrap();
    }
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
