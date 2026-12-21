use anyhow::{ensure, Context, Result};
use ring::{
    aead,
    rand::{SecureRandom, SystemRandom},
};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

pub trait PasskeyProvider {
    fn create(&self) -> Result<Vec<u8>>;
    fn derive(&self, id: &[u8], salt: &[u8; 32]) -> Result<Zeroizing<[u8; 32]>>;
}

#[derive(Serialize, Deserialize)]
pub struct Vault {
    id: Vec<u8>,
    salt: [u8; 32],
    nonce: [u8; 12],
    sealed: Vec<u8>,
}

fn random<const N: usize>() -> Result<[u8; N]> {
    let mut bytes = [0; N];
    SystemRandom::new()
        .fill(&mut bytes)
        .ok()
        .context("Random generator unavailable")?;
    Ok(bytes)
}

impl Vault {
    fn key(&self, provider: &impl PasskeyProvider) -> Result<aead::LessSafeKey> {
        ensure!((1..=1024).contains(&self.id.len()), "Invalid credential ID");
        let secret = provider.derive(&self.id, &self.salt)?;
        let key = aead::UnboundKey::new(&aead::AES_256_GCM, secret.as_ref())
            .ok()
            .context("Invalid key")?;
        Ok(aead::LessSafeKey::new(key))
    }

    pub fn seal(provider: &impl PasskeyProvider, server: &str, token: &str) -> Result<Self> {
        let mut vault = Self {
            id: provider.create()?,
            salt: random()?,
            nonce: random()?,
            sealed: vec![],
        };
        let key = vault.key(provider)?;
        let mut data = Zeroizing::new(serde_json::to_vec(&(server, token))?);
        key.seal_in_place_append_tag(
            aead::Nonce::assume_unique_for_key(vault.nonce),
            aead::Aad::from(&vault.id),
            &mut *data,
        )
        .ok()
        .context("Encryption failed")?;
        vault.sealed = std::mem::take(&mut *data);
        Ok(vault)
    }

    pub fn open(mut self, provider: &impl PasskeyProvider) -> Result<(String, Zeroizing<String>)> {
        let key = self.key(provider)?;
        let mut data = Zeroizing::new(std::mem::take(&mut self.sealed));
        let plain = key
            .open_in_place(
                aead::Nonce::assume_unique_for_key(self.nonce),
                aead::Aad::from(&self.id),
                &mut data,
            )
            .ok()
            .context("Cannot unlock connection. Pair again.")?;
        let (server, token): (String, String) = serde_json::from_slice(plain)?;
        Ok((server, Zeroizing::new(token)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Fake(u8);
    impl PasskeyProvider for Fake {
        fn create(&self) -> Result<Vec<u8>> {
            Ok(vec![1])
        }
        fn derive(&self, _: &[u8], salt: &[u8; 32]) -> Result<Zeroizing<[u8; 32]>> {
            Ok(Zeroizing::new(salt.map(|v| v ^ self.0)))
        }
    }
    #[test]
    fn binding_and_tamper_detection() {
        let data = serde_json::to_string(
            &Vault::seal(&Fake(1), "https://example.org", "sensitive").unwrap(),
        )
        .unwrap();
        assert!(!data.contains("sensitive"));
        let load = || serde_json::from_str::<Vault>(&data).unwrap();
        let (server, token) = load().open(&Fake(1)).unwrap();
        assert_eq!(server, "https://example.org");
        assert_eq!(*token, "sensitive");
        assert!(load().open(&Fake(2)).is_err());
        let mut v = load();
        v.id[0] ^= 1;
        assert!(v.open(&Fake(1)).is_err());
        let mut v = load();
        v.sealed[0] ^= 1;
        assert!(v.open(&Fake(1)).is_err());
    }
}
