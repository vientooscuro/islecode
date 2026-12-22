//! The app-specific password for Apple's altool, one for each Apple ID, which goes when the user signs out of it.

use apple_id::Secret;
use security_framework::base::Error;
use security_framework::item::{ItemClass, ItemSearchOptions, Limit};
use security_framework::os::macos::keychain::SecKeychain;
use security_framework::passwords;

const ITEM_NOT_FOUND: i32 = -25300;

/// Where the passwords are kept, which the tests replace.
pub trait AppPasswords: Send + Sync {
    /// The password of this Apple ID, and of no other.
    fn read(&self, apple_id: &str) -> Result<Option<Secret>, String>;
    fn write(&self, apple_id: &str, password: &Secret) -> Result<(), String>;
    /// Deletes the password of this Apple ID.
    fn delete(&self, apple_id: &str) -> Result<(), String>;
    /// Deletes the passwords of every Apple ID.
    fn delete_all(&self) -> Result<(), String>;
}

/// The login Keychain: the Apple ID is the account of the item. The service is neither the session's nor the one of the
/// extensions' secrets, which cannot name another.
pub struct KeychainPasswords {
    service: String,
    /// The one of a test, instead of the user's.
    keychain: Option<SecKeychain>,
}

/// More items than anybody has Apple IDs.
const MAX_DELETES: usize = 100;

/// Deletes until the Keychain says that nothing is left: one call can take one item only.
fn delete_until_gone(mut delete: impl FnMut() -> Result<(), Error>) -> Result<(), String> {
    for _ in 0..MAX_DELETES {
        match delete() {
            Ok(()) => {}
            Err(error) if error.code() == ITEM_NOT_FOUND => return Ok(()),
            Err(error) => return Err(error.to_string()),
        }
    }
    Err("the item is still there".into())
}

impl KeychainPasswords {
    /// All items of the service, or the one of an account.
    fn delete_items(&self, account: Option<&str>) -> Result<(), String> {
        let mut options = ItemSearchOptions::new();
        options.class(ItemClass::generic_password()).service(&self.service).limit(Limit::All);
        if let Some(account) = account {
            options.account(account);
        }
        if let Some(keychain) = &self.keychain {
            options.keychains(std::slice::from_ref(keychain));
        }
        delete_until_gone(|| options.delete())
    }

    #[cfg_attr(test, allow(dead_code, reason = "The tests keep out of the login Keychain"))]
    pub fn new(service: String) -> Self {
        KeychainPasswords { service, keychain: None }
    }
}

impl AppPasswords for KeychainPasswords {
    fn read(&self, apple_id: &str) -> Result<Option<Secret>, String> {
        let account = apple_id.to_lowercase();
        let found = match &self.keychain {
            Some(keychain) => keychain.find_generic_password(&self.service, &account).map(|(password, _)| password.to_vec()),
            None => passwords::get_generic_password(&self.service, &account),
        };
        match found {
            Ok(bytes) => Ok(String::from_utf8(bytes).map_err(|error| drop(zeroize::Zeroizing::new(error.into_bytes()))).ok().map(Secret::new)),
            Err(error) if error.code() == ITEM_NOT_FOUND => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    }

    fn write(&self, apple_id: &str, password: &Secret) -> Result<(), String> {
        let (account, password) = (apple_id.to_lowercase(), password.expose().as_bytes());
        let written = match &self.keychain {
            Some(keychain) => keychain.set_generic_password(&self.service, &account, password),
            None => passwords::set_generic_password(&self.service, &account, password),
        };
        written.map_err(|error| error.to_string())
    }

    fn delete(&self, apple_id: &str) -> Result<(), String> {
        self.delete_items(Some(&apple_id.to_lowercase()))
    }

    fn delete_all(&self) -> Result<(), String> {
        self.delete_items(None)
    }
}

#[cfg(test)]
mod tests {
    use security_framework::os::macos::keychain::CreateOptions;

    use super::*;

    /// Over a keychain file of the test: the user's Keychain, search list and default stay out of it.
    #[test]
    fn no_password_is_left_and_other_services_stay() {
        let lists = || ["list-keychains", "default-keychain"].map(|command| std::process::Command::new("/usr/bin/security").arg(command).output().unwrap().stdout);
        let before = lists();
        let folder = std::env::temp_dir().join(format!("rscode-app-passwords-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&folder);
        std::fs::create_dir(&folder).unwrap();
        let _quiet = SecKeychain::disable_user_interaction().unwrap();
        let keychain = CreateOptions::new().password("temporary").create(folder.join("test.keychain-db")).unwrap();
        let of = |service: &str| KeychainPasswords { service: service.into(), keychain: Some(keychain.clone()) };
        let (ours, other) = (of("RSCode Test App-Specific Password"), of("RSCode Test Secret Storage"));
        let password = Secret::new("abcd-efgh-ijkl-mnop".into());
        for owner in ["dev@example.com", "Other@example.com", "third@example.com"] {
            ours.write(owner, &password).unwrap();
            other.write(owner, &password).unwrap();
        }
        assert_eq!(ours.read("other@example.com").unwrap().unwrap().expose(), password.expose());
        ours.delete("OTHER@example.com").unwrap();
        assert!(ours.read("other@example.com").unwrap().is_none() && ours.read("dev@example.com").unwrap().is_some(), "one Apple ID only");
        ours.delete_all().unwrap();
        for owner in ["dev@example.com", "other@example.com", "third@example.com"] {
            assert!(ours.read(owner).unwrap().is_none() && other.read(owner).unwrap().is_some(), "{owner}");
        }
        assert_eq!(ours.delete_all(), Ok(()), "nothing to delete is no error");
        std::fs::remove_dir_all(folder).unwrap();
        assert_eq!(lists(), before);
    }

    #[test]
    fn success_means_that_nothing_is_left() {
        let mut left = 3;
        let mut one = || if left == 0 { Err(Error::from_code(ITEM_NOT_FOUND)) } else { left -= 1; Ok(()) };
        assert_eq!(delete_until_gone(&mut one), Ok(()));
        assert_eq!(left, 0);
        assert!(delete_until_gone(|| Ok(())).is_err(), "an item that never goes");
        assert!(delete_until_gone(|| Err(Error::from_code(-25293))).is_err());
    }
}
