use super::{config, Result};
use keyring::{Entry, Error};
use zeroize::Zeroizing;

const UNAVAILABLE: &str = "无法访问系统凭据存储，请解锁或允许 CodexBei 访问后重试。";

// One entry per desktop profile. Replacing a key also retires the previous gateway.
pub struct KeyStore(Option<Entry>);

impl KeyStore {
    pub fn new(isolated: bool) -> Self {
        if isolated {
            let mock = Box::<keyring::mock::MockCredential>::default();
            return Self(Some(Entry::new_with_credential(mock)));
        }
        #[cfg(any(target_os = "macos", windows))]
        return Self(Entry::new("cn.beiapi.codexbei.claude-desktop", super::PROFILE).ok());
        #[cfg(not(any(target_os = "macos", windows)))]
        Self(None)
    }

    pub(super) fn save(&self, endpoint: &str, key: &str) -> Result<()> {
        // Bound the record size for Windows even when the gateway URL is long.
        let scope = config::digest(Some(endpoint.as_bytes()));
        let record = Zeroizing::new(format!("{scope}\n{key}"));
        self.0
            .as_ref()
            .ok_or(UNAVAILABLE)?
            .set_password(&record)
            .map_err(|_| UNAVAILABLE.to_owned())
    }

    pub(super) fn load(&self, endpoint: &str) -> Result<Option<String>> {
        let record = match self.0.as_ref().ok_or(UNAVAILABLE)?.get_password() {
            Ok(record) => Zeroizing::new(record),
            Err(Error::NoEntry) => return Ok(None),
            Err(_) => return Err(UNAVAILABLE.into()),
        };
        let (scope, key) = record.split_once('\n').ok_or(UNAVAILABLE)?;
        if scope != config::digest(Some(endpoint.as_bytes())) {
            return Ok(None);
        }
        config::key(key).map(Some)
    }

    #[cfg(test)]
    pub(super) fn fail_next_access(&self) {
        self.0
            .as_ref()
            .unwrap()
            .get_credential()
            .downcast_ref::<keyring::mock::MockCredential>()
            .unwrap()
            .set_error(Error::Invalid("fixture".into(), "denied".into()));
    }
}

#[cfg(all(test, any(target_os = "macos", windows)))]
#[test]
#[ignore = "creates and removes an isolated synthetic entry in the native credential store"]
fn native_credential_round_trip() {
    let service = format!("cn.beiapi.codexbei.test.{}", uuid::Uuid::new_v4());
    let open = || Entry::new(&service, "desktop-fixture").unwrap();
    let first = KeyStore(Some(open()));
    let url = "https://example.invalid";
    assert!(first.load(url).unwrap().is_none());
    first.save(url, "sk-synthetic-first-key").unwrap();
    let reopened = KeyStore(Some(open()));
    let loaded = reopened.load(url);
    let mismatch = reopened.load("https://other.invalid");
    let replaced = reopened.save(url, "sk-synthetic-second-key");
    let updated = first.load(url);
    open().delete_credential().unwrap();
    assert!(first.load(url).unwrap().is_none());
    assert_eq!(loaded.unwrap().as_deref(), Some("sk-synthetic-first-key"));
    assert!(mismatch.unwrap().is_none());
    replaced.unwrap();
    assert_eq!(updated.unwrap().as_deref(), Some("sk-synthetic-second-key"));
}
