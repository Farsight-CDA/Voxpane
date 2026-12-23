//! Only IDs, newest first. Remote lists are readable after unlocking the profile.
use anyhow::{ensure, Context, Result};
use ring::{
    aead, hkdf,
    rand::{SecureRandom, SystemRandom},
};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager};

#[derive(Default)]
pub struct Sessions {
    pub ids: Vec<String>,
    file: Option<PathBuf>,
    key: Option<aead::LessSafeKey>,
}

fn path(app: &AppHandle, profile: &str) -> Result<PathBuf> {
    ensure!(crate::response::id(profile, ""), "Invalid profile ID");
    Ok(app
        .path()
        .app_local_data_dir()?
        .join("sessions")
        .join(format!("{profile}.json")))
}

pub fn forget(app: &AppHandle, profile: &str) -> Result<()> {
    let file = path(app, profile)?;
    if file.try_exists()? {
        fs::remove_file(file)?;
    }
    Ok(())
}

impl Sessions {
    pub fn load(app: &AppHandle, profile: &str, token: Option<&str>, saved: bool) -> Result<Self> {
        let mut list = Self::new(profile, token)?;
        if saved {
            let file = path(app, profile)?;
            if file.try_exists()? {
                match list.read(&file) {
                    Ok(ids) => list.ids = ids,
                    Err(e) => {
                        // Keep a damaged or unreadable list intact. It must not block login.
                        eprintln!("Cannot restore open sessions: {e}");
                        return Ok(list);
                    }
                }
            }
            list.file = Some(file);
        }
        Ok(list)
    }

    fn new(profile: &str, token: Option<&str>) -> Result<Self> {
        let mut list = Self::default();
        if let Some(token) = token {
            let salt = hkdf::Salt::new(hkdf::HKDF_SHA256, profile.as_bytes());
            let secret = salt.extract(token.as_bytes());
            let key = secret
                .expand(&[b"Voxpane open sessions v1"], &aead::AES_256_GCM)
                .ok()
                .context("Cannot derive session key")?;
            list.key = Some(aead::LessSafeKey::new(key.into()));
        }
        Ok(list)
    }

    fn read(&self, file: &Path) -> Result<Vec<String>> {
        let mut bytes = fs::read(file)?;
        let plain = if let Some(key) = &self.key {
            ensure!(bytes.len() >= 12, "Invalid session list");
            let (nonce, data) = bytes.split_at_mut(12);
            key.open_in_place(
                aead::Nonce::try_assume_unique_for_key(nonce).unwrap(),
                aead::Aad::empty(),
                data,
            )
            .ok()
            .context("Cannot unlock session list")?
        } else {
            &mut bytes[..]
        };
        let ids: Vec<String> = serde_json::from_slice(plain)?;
        ensure!(
            ids.iter().all(|id| crate::response::id(id, "ses_")),
            "Invalid session ID"
        );
        Ok(ids)
    }

    #[cfg(any(windows, target_os = "android"))]
    pub fn enable(&mut self, app: &AppHandle, profile: &str) -> Result<()> {
        self.file = Some(path(app, profile)?);
        self.save()
    }

    #[cfg(target_os = "android")]
    pub fn disable(&mut self) {
        self.file = None;
    }

    pub fn save(&self) -> Result<()> {
        let Some(file) = &self.file else {
            return Ok(());
        };
        let dir = file.parent().context("Missing session directory")?;
        fs::create_dir_all(dir)?;
        let mut temp = tempfile::NamedTempFile::new_in(dir)?;
        let mut data = serde_json::to_vec(&self.ids)?;
        if let Some(key) = &self.key {
            let mut nonce = [0; 12];
            SystemRandom::new()
                .fill(&mut nonce)
                .ok()
                .context("No random source")?;
            key.seal_in_place_append_tag(
                aead::Nonce::assume_unique_for_key(nonce),
                aead::Aad::empty(),
                &mut data,
            )
            .ok()
            .context("Cannot protect session list")?;
            temp.write_all(&nonce)?;
        }
        temp.write_all(&data)?;
        temp.persist(file)?;
        Ok(())
    }

    #[cfg(any(test, not(target_os = "android")))]
    pub fn set_open(&mut self, id: &str, open: bool) {
        let index = self.ids.iter().position(|s| s == id);
        if !crate::response::id(id, "ses_") || index == open.then_some(0) {
            return;
        }
        self.ids.retain(|s| s != id);
        if open {
            self.ids.insert(0, id.to_owned());
        }
        if let Err(e) = self.save() {
            eprintln!("Cannot save open sessions: {e}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_open_ids_survive_in_last_used_order() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("local.json");
        let mut list = Sessions {
            file: Some(path.clone()),
            ..Default::default()
        };
        for id in ["ses_a", "ses_b", "ses_c", "ses_a", "ses_a", "invalid"] {
            list.set_open(id, true);
        }
        list.set_open("ses_b", false);
        assert_eq!(list.read(&path)?, ["ses_a", "ses_c"]);
        assert_eq!(fs::read_to_string(&path)?, r#"["ses_a","ses_c"]"#);
        assert_eq!(dir.path().read_dir()?.count(), 1);
        Ok(())
    }

    #[test]
    fn remote_lists_require_the_unlocked_profile() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let file = dir.path().join("saved");
        let mut list = Sessions::new("one", Some("test"))?;
        list.set_open("ses_private", true);
        assert_eq!(dir.path().read_dir()?.count(), 0);
        list.file = Some(file.clone());
        list.save()?;
        assert!(!String::from_utf8_lossy(&fs::read(&file)?).contains("ses_private"));
        assert_eq!(
            Sessions::new("one", Some("test"))?.read(&file)?,
            ["ses_private"]
        );
        assert!(Sessions::new("two", Some("test"))?.read(&file).is_err());
        assert!(Sessions::new("one", Some("other"))?.read(&file).is_err());
        Ok(())
    }
}
