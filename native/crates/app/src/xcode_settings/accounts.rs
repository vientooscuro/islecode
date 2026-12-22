//! API keys of App Store Connect on this Mac: the name and the place of a key's file, and Apple's check of a key. The
//! account itself is `apple_account`.

use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use apple_id::Secret;

use super::Call;

/// The three settings xcodebuild and altool get a key from.
pub const KEY_PATH: &str = "rscode.xcode.distribution.apiKeyPath";
pub const KEY_ID: &str = "rscode.xcode.distribution.apiKeyId";
pub const ISSUER_ID: &str = "rscode.xcode.distribution.apiKeyIssuerId";

#[derive(Clone, Debug, Default, PartialEq)]
pub struct ApiKeyFile {
    pub path: String,
    pub id: String,
    pub issuer: String,
}

impl ApiKeyFile {
    pub fn is_empty(&self) -> bool {
        [&self.path, &self.id, &self.issuer].into_iter().all(String::is_empty)
    }

    /// What a key that is there in part lacks.
    pub fn missing(&self) -> Option<&'static str> {
        [(&self.path, "The path of the key is missing."), (&self.id, "The key ID is missing."), (&self.issuer, "The issuer ID is missing.")].into_iter().find(|(value, _)| value.is_empty()).map(|(_, missing)| missing)
    }

    /// Asks Apple for the teams of the key. altool reads the file, RSCode does not.
    pub fn verify(&self) -> Call {
        Call::new("/usr/bin/xcrun", ["altool", "--list-providers", "--api-key", &self.id, "--api-issuer", &self.issuer, "--p8-file-path", &self.path])
    }
}

pub fn is_key_id(id: &str) -> bool {
    (1..=32).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

/// The issuer is a UUID.
pub fn is_issuer_id(id: &str) -> bool {
    let parts: Vec<&str> = id.split('-').collect();
    parts.iter().map(|part| part.len()).eq([8, 4, 4, 4, 12]) && parts.iter().all(|part| part.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

/// The id in the name Apple gives a key's file, `AuthKey_<id>.p8`.
pub fn key_id_of(path: &Path) -> Option<&str> {
    path.file_name()?.to_str()?.strip_prefix("AuthKey_")?.strip_suffix(".p8").filter(|id| is_key_id(id))
}

/// `~/.appstoreconnect/private_keys`, where altool looks too. Only the user can open a folder made here.
pub fn key_folder(home: &Path) -> io::Result<PathBuf> {
    let folder = home.join(".appstoreconnect/private_keys");
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&folder)?;
    Ok(folder)
}

/// Writes a new key, never over a file or through a link, and readable by the user alone from its first byte. A name
/// that is taken gets a number: Apple serves the key only once.
pub fn write_key(folder: &Path, id: &str, key: &Secret) -> io::Result<PathBuf> {
    let names = std::iter::once(format!("AuthKey_{id}.p8")).chain((2..100).map(|number| format!("AuthKey_{id}-{number}.p8")));
    for name in names {
        let path = folder.join(name);
        let mut file = match std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&path) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        };
        if let Err(error) = file.write_all(key.expose().as_bytes()).and_then(|()| file.sync_all()) {
            // Half a key is none.
            let _ = std::fs::remove_file(&path);
            return Err(error);
        }
        return Ok(path);
    }
    Err(io::ErrorKind::AlreadyExists.into())
}

/// Apple lets these members manage team keys. Without a role the answer is Apple's.
pub fn may_create_keys(roles: &[String]) -> bool {
    roles.is_empty() || roles.iter().any(|role| matches!(role.as_str(), "ADMIN" | "ACCOUNT_HOLDER" | "LEGAL"))
}

/// `APP_MANAGER` as App Manager. App Store Connect still calls the Account Holder by the role's old name, Legal.
pub fn role_label(role: &str) -> String {
    match role {
        "LEGAL" => return "Account Holder".into(),
        "CIPS" => return "Certificates, Identifiers & Profiles".into(),
        _ => {}
    }
    let word = |word: &str| word[..1].to_uppercase() + &word[1..].to_lowercase();
    role.split('_').filter(|part| !part.is_empty() && part.is_ascii()).map(word).collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::PermissionsExt;

    use super::*;

    struct Home(PathBuf);

    impl Home {
        fn new(name: &str) -> Self {
            let home = std::env::temp_dir().join(format!("rscode-api-key-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&home);
            std::fs::create_dir_all(&home).unwrap();
            Home(home)
        }
    }

    impl Drop for Home {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn mode(path: &Path) -> u32 {
        std::fs::metadata(path).unwrap().permissions().mode() & 0o777
    }

    #[test]
    fn a_new_key_is_the_users_alone() {
        let home = Home::new("mode");
        let folder = key_folder(&home.0).unwrap();
        assert_eq!((mode(&folder), mode(folder.parent().unwrap())), (0o700, 0o700));
        let path = write_key(&folder, "ABC123DEF4", &Secret::new("key".into())).unwrap();
        assert_eq!((path.file_name().unwrap().to_str().unwrap(), mode(&path)), ("AuthKey_ABC123DEF4.p8", 0o600));
        assert_eq!(key_id_of(&path), Some("ABC123DEF4"));
        assert_eq!(key_folder(&home.0).unwrap(), folder, "a folder that is there stays");
    }

    #[test]
    fn no_file_and_no_link_is_written_over() {
        let home = Home::new("over");
        let folder = key_folder(&home.0).unwrap();
        std::fs::write(folder.join("AuthKey_A1.p8"), "old").unwrap();
        std::os::unix::fs::symlink(home.0.join("elsewhere"), folder.join("AuthKey_A1-2.p8")).unwrap();
        let path = write_key(&folder, "A1", &Secret::new("new".into())).unwrap();
        assert_eq!(path, folder.join("AuthKey_A1-3.p8"));
        assert_eq!((std::fs::read_to_string(&path).unwrap(), std::fs::read_to_string(folder.join("AuthKey_A1.p8")).unwrap()), ("new".into(), "old".into()));
        assert!(!home.0.join("elsewhere").exists());
        assert!(write_key(&home.0.join("nowhere"), "A1", &Secret::new("new".into())).is_err());
    }

    #[test]
    fn a_key_has_the_shape_apple_gives_it() {
        assert_eq!(key_id_of(Path::new("/x/AuthKey_2X9R4HXF34.p8")), Some("2X9R4HXF34"));
        for name in ["AuthKey_.p8", "AuthKey_A-B.p8", "key.p8", "AuthKey_A.p12"] {
            assert_eq!(key_id_of(Path::new(name)), None, "{name}");
        }
        assert!(is_issuer_id("57246542-96fe-1a63-e053-0824d011072a"));
        assert!(!["", "57246542", "57246542-96fe-1a63-e053-0824d011072g", "57246542-96fe-1a63-e053-0824d011072a-"].into_iter().any(is_issuer_id));
        let key = ApiKeyFile { path: "/a \"b\"/$(c).p8".into(), id: "A1".into(), issuer: String::new() };
        assert_eq!((key.missing(), key.is_empty()), (Some("The issuer ID is missing."), false));
        assert_eq!(key.verify().args, ["altool", "--list-providers", "--api-key", "A1", "--api-issuer", "", "--p8-file-path", "/a \"b\"/$(c).p8"]);
    }

    #[test]
    fn only_admins_create_keys() {
        let may = |roles: &[&str]| may_create_keys(&roles.iter().map(|role| (*role).to_owned()).collect::<Vec<_>>());
        assert!(may(&[]) && may(&["DEVELOPER", "ADMIN"]) && may(&["ACCOUNT_HOLDER"]));
        assert!(!may(&["DEVELOPER"]) && !may(&["APP_MANAGER"]));
        assert_eq!(["APP_MANAGER", "ADMIN", "", "_"].map(role_label), ["App Manager", "Admin", "", ""]);
        assert_eq!(["LEGAL", "CIPS"].map(role_label), ["Account Holder", "Certificates, Identifiers & Profiles"]);
    }
}
