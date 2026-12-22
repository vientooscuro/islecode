//! Which installed provisioning profile signs a target. Pure: the caller decodes the profiles and reads the project.

use serde_json::{Map, Value};

use super::{Platform, ProfileKind};

/// A decoded `.mobileprovision` or `.provisionprofile`.
#[derive(Clone, Debug)]
pub struct InstalledProfile {
    pub name: String,
    /// `UUID`
    pub uuid: String,
    /// `TeamIdentifier`
    pub teams: Vec<String>,
    /// `Platform`: `iOS`, `tvOS`, `OSX`, `xrOS`.
    pub platforms: Vec<String>,
    /// `ProvisionedDevices`, None when the profile has no such list.
    pub devices: Option<Vec<String>>,
    /// `ProvisionsAllDevices`
    pub all_devices: bool,
    /// [`certificate_fingerprint`] of each of `DeveloperCertificates`.
    pub certificates: Vec<String>,
    /// `Entitlements`
    pub entitlements: Map<String, Value>,
    /// `ExpirationDate` in Unix seconds.
    pub expires: i64,
}

/// What a target needs from its profile.
#[derive(Clone, Debug)]
pub struct SigningNeed<'a> {
    pub kind: ProfileKind,
    pub platform: Platform,
    pub team: &'a str,
    pub bundle_id: &'a str,
    /// The UDID of the device to run on. None for a distribution profile, or when any device does.
    pub device: Option<&'a str>,
    /// Fingerprints of the identities in the Keychain, any of which will do.
    pub certificates: &'a [String],
    /// The target's entitlements with their build settings resolved.
    pub entitlements: &'a Map<String, Value>,
    pub now: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Mismatch {
    Kind,
    Platform,
    Team,
    BundleId,
    Expired,
    Device,
    Certificate,
    Entitlement(String),
}

/// SHA-1 of a certificate in DER, in uppercase as `security find-identity` prints it.
pub fn certificate_fingerprint(der: &[u8]) -> String {
    sha1_smol::Sha1::from(der).digest().to_string().to_uppercase()
}

/// The profile that fits. An explicit app id wins over a wildcard, then the one that lasts longest. When none fits, each
/// profile's reasons, in the order of `profiles`.
pub fn choose_profile<'a>(profiles: &'a [InstalledProfile], need: &SigningNeed) -> Result<&'a InstalledProfile, Vec<Vec<Mismatch>>> {
    let reasons: Vec<Vec<Mismatch>> = profiles.iter().map(|profile| mismatches(profile, need)).collect();
    let fitting = profiles.iter().zip(&reasons).filter(|(_, reasons)| reasons.is_empty()).map(|(profile, _)| profile);
    fitting.max_by_key(|profile| (app_id_rank(profile), profile.expires)).ok_or(reasons)
}

fn mismatches(profile: &InstalledProfile, need: &SigningNeed) -> Vec<Mismatch> {
    let same = |left: &str, right: &str| left.eq_ignore_ascii_case(right);
    let mut found = Vec::new();
    let mut check = |fits: bool, mismatch: Mismatch| {
        if !fits {
            found.push(mismatch);
        }
    };
    check(kind(profile) == Some(need.kind), Mismatch::Kind);
    check(profile.platforms.iter().any(|platform| fits_platform(platform, need.platform)), Mismatch::Platform);
    check(profile.teams.iter().any(|team| team == need.team), Mismatch::Team);
    let bundle_id = bundle_id(profile);
    check(bundle_id.is_some_and(|pattern| matches_pattern(pattern, need.bundle_id)), Mismatch::BundleId);
    check(profile.expires > need.now, Mismatch::Expired);
    let device = need.device.is_none_or(|udid| profile.all_devices || profile.devices.iter().flatten().any(|device| same(device, udid)));
    check(device, Mismatch::Device);
    let certificate = profile.certificates.iter().any(|certificate| need.certificates.iter().any(|own| same(own, certificate)));
    check(certificate, Mismatch::Certificate);
    for (name, value) in need.entitlements {
        check(allows(profile, need, name, value), Mismatch::Entitlement(name.clone()));
    }
    found
}

fn is_mac(platform: &str) -> bool {
    platform == "OSX" || platform == "macOS"
}

fn fits_platform(platform: &str, need: Platform) -> bool {
    match need {
        Platform::MacOs => is_mac(platform),
        Platform::TvOs => platform == "tvOS",
        Platform::Ios => !is_mac(platform) && platform != "tvOS",
    }
}

fn kind(profile: &InstalledProfile) -> Option<ProfileKind> {
    let mac = profile.platforms.iter().any(|platform| is_mac(platform));
    let debugged = ["get-task-allow", "com.apple.security.get-task-allow"].into_iter().any(|name| profile.entitlements.get(name) == Some(&Value::Bool(true)));
    match (profile.all_devices, &profile.devices) {
        (true, _) if mac => Some(ProfileKind::DeveloperId),
        // An in-house profile of the Enterprise Program.
        (true, _) => None,
        // The Mac has no ad hoc profile.
        (false, Some(_)) if mac || debugged => Some(ProfileKind::Development),
        (false, Some(_)) => Some(ProfileKind::AdHoc),
        (false, None) => Some(ProfileKind::AppStore),
    }
}

/// The app id without its prefix, `*` at its end for a wildcard.
fn bundle_id(profile: &InstalledProfile) -> Option<&str> {
    let id = ["application-identifier", "com.apple.application-identifier"].into_iter().find_map(|name| profile.entitlements.get(name)?.as_str())?;
    Some(id.split_once('.')?.1)
}

/// The longer the pattern of a wildcard, the closer it is.
fn app_id_rank(profile: &InstalledProfile) -> usize {
    match bundle_id(profile) {
        Some(id) if !id.ends_with('*') => usize::MAX,
        id => id.map_or(0, str::len),
    }
}

fn matches_pattern(pattern: &str, text: &str) -> bool {
    match pattern.strip_suffix('*') {
        Some(prefix) => text.starts_with(prefix),
        None => pattern == text,
    }
}

fn allows(profile: &InstalledProfile, need: &SigningNeed, name: &str, value: &Value) -> bool {
    match name {
        // Signing sets these itself.
        "application-identifier" | "com.apple.application-identifier" | "com.apple.developer.team-identifier" | "get-task-allow" => return true,
        // The sandbox and the hardened runtime of macOS need no profile.
        _ if need.platform == Platform::MacOs && name.starts_with("com.apple.security.") => return true,
        _ => {}
    }
    let Some(allowed) = profile.entitlements.get(name) else {
        return *value == Value::Bool(false);
    };
    // The project asks for `development`, and the export writes `production`.
    if name.ends_with("aps-environment") && need.kind != ProfileKind::Development {
        return true;
    }
    match value {
        Value::Array(values) => values.iter().all(|value| allows_value(allowed, value)),
        value => allows_value(allowed, value),
    }
}

fn allows_value(allowed: &Value, value: &Value) -> bool {
    match (allowed, value) {
        (Value::Array(allowed), value) => allowed.iter().any(|allowed| allows_value(allowed, value)),
        (Value::String(pattern), Value::String(text)) => matches_pattern(pattern, text),
        (allowed, value) => allowed == value || *value == Value::Bool(false),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    const DEVICE: &str = "00008110-000A1C1234E8801E";

    fn map(value: Value) -> Map<String, Value> {
        value.as_object().unwrap().clone()
    }

    fn profile(uuid: &str, app_id: &str) -> InstalledProfile {
        InstalledProfile {
            name: uuid.to_owned(),
            uuid: uuid.to_owned(),
            teams: vec!["TEAM123456".to_owned()],
            platforms: vec!["iOS".to_owned(), "xrOS".to_owned()],
            devices: Some(vec![DEVICE.to_lowercase()]),
            all_devices: false,
            certificates: vec![certificate_fingerprint(b"certificate")],
            entitlements: map(json!({
                "application-identifier": format!("TEAM123456.{app_id}"),
                "get-task-allow": true,
                "keychain-access-groups": ["TEAM123456.*"],
                "com.apple.developer.associated-domains": "*",
                "com.apple.developer.icloud-services": ["CloudKit", "CloudDocuments"],
                "aps-environment": "development",
            })),
            expires: 2_000,
        }
    }

    struct Target {
        certificates: Vec<String>,
        entitlements: Map<String, Value>,
    }

    impl Target {
        fn new(entitlements: Value) -> Self {
            Target { certificates: vec![certificate_fingerprint(b"certificate").to_lowercase()], entitlements: map(entitlements) }
        }

        fn need(&self) -> SigningNeed<'_> {
            SigningNeed {
                kind: ProfileKind::Development,
                platform: Platform::Ios,
                team: "TEAM123456",
                bundle_id: "com.example.app",
                device: Some(DEVICE),
                certificates: &self.certificates,
                entitlements: &self.entitlements,
                now: 1_000,
            }
        }
    }

    #[test]
    fn an_explicit_app_id_wins_over_a_wildcard_that_lasts_longer() {
        let target = Target::new(json!({}));
        let mut profiles = vec![profile("any", "*"), profile("explicit", "com.example.app"), profile("near", "com.example.*")];
        (profiles[0].expires, profiles[2].expires) = (9_000, 8_000);
        assert_eq!(choose_profile(&profiles, &target.need()).unwrap().uuid, "explicit");
        profiles.remove(1);
        assert_eq!(choose_profile(&profiles, &target.need()).unwrap().uuid, "near");
        profiles.push(InstalledProfile { expires: 8_500, ..profile("renewed", "com.example.*") });
        assert_eq!(choose_profile(&profiles, &target.need()).unwrap().uuid, "renewed");
        assert_eq!(choose_profile(&[], &target.need()).unwrap_err(), Vec::<Vec<Mismatch>>::new());
    }

    #[test]
    fn says_why_each_profile_does_not_fit() {
        let target = Target::new(json!({ "com.apple.developer.healthkit": true }));
        let mut other = profile("other", "com.example.application");
        other.teams = vec!["OTHER".to_owned()];
        other.expires = 1_000;
        other.certificates.clear();
        other.devices = Some(Vec::new());
        other.platforms = vec!["tvOS".to_owned()];
        let store = InstalledProfile { devices: None, ..profile("store", "com.example.app") };
        let health = Mismatch::Entitlement("com.apple.developer.healthkit".to_owned());
        assert_eq!(
            choose_profile(&[other, store], &target.need()).unwrap_err(),
            [
                vec![Mismatch::Platform, Mismatch::Team, Mismatch::BundleId, Mismatch::Expired, Mismatch::Device, Mismatch::Certificate, health.clone()],
                vec![Mismatch::Kind, Mismatch::Device, health],
            ]
        );
    }

    #[test]
    fn compares_entitlements_by_value() {
        let profiles = [profile("a", "com.example.app")];
        let fits = |entitlements: Value| choose_profile(&profiles, &Target::new(entitlements).need()).is_ok();
        assert!(fits(json!({
            "keychain-access-groups": ["TEAM123456.shared"],
            "com.apple.developer.associated-domains": ["applinks:example.com"],
            "com.apple.developer.icloud-services": ["CloudKit"],
            "aps-environment": "development",
            "com.apple.developer.healthkit": false,
        })));
        assert!(!fits(json!({ "keychain-access-groups": ["OTHER.shared"] })));
        assert!(!fits(json!({ "com.apple.developer.icloud-services": ["CloudKit", "Other"] })));
        assert!(!fits(json!({ "aps-environment": "production" })));
        assert!(!fits(json!({ "com.apple.security.application-groups": ["group.a"] })));
    }

    #[test]
    fn tells_the_distribution_kinds_apart() {
        let target = Target::new(json!({ "aps-environment": "development" }));
        let mut released = profile("p", "com.example.app");
        released.entitlements.insert("get-task-allow".to_owned(), false.into());
        released.entitlements.insert("aps-environment".to_owned(), "production".into());
        let store = InstalledProfile { devices: None, ..released.clone() };
        let in_house = InstalledProfile { all_devices: true, ..store.clone() };
        let need = SigningNeed { device: None, ..target.need() };
        for (profile, fitting) in [(&released, Some(ProfileKind::AdHoc)), (&store, Some(ProfileKind::AppStore)), (&in_house, None)] {
            for kind in [ProfileKind::Development, ProfileKind::AdHoc, ProfileKind::AppStore, ProfileKind::DeveloperId] {
                let need = SigningNeed { kind, ..need.clone() };
                assert_eq!(choose_profile(std::slice::from_ref(profile), &need).is_ok(), fitting == Some(kind), "{kind:?}");
            }
        }
    }

    #[test]
    fn a_mac_app_needs_no_profile_for_its_sandbox() {
        let target = Target::new(json!({ "com.apple.security.app-sandbox": true, "com.apple.security.application-groups": ["TEAM123456.a"] }));
        let mut mac = profile("mac", "x");
        mac.platforms = vec!["OSX".to_owned()];
        mac.entitlements = map(json!({ "com.apple.application-identifier": "TEAM123456.com.example.app" }));
        let need = SigningNeed { platform: Platform::MacOs, ..target.need() };
        assert_eq!(choose_profile(std::slice::from_ref(&mac), &need).unwrap().uuid, "mac");
        (mac.devices, mac.all_devices) = (None, true);
        assert!(choose_profile(std::slice::from_ref(&mac), &SigningNeed { kind: ProfileKind::DeveloperId, device: None, ..need }).is_ok());
    }

    #[test]
    fn the_fingerprint_is_the_one_of_security_find_identity() {
        // printf abc | shasum
        assert_eq!(certificate_fingerprint(b"abc"), "A9993E364706816ABA3E25717850C26C9CD0D89D");
    }
}
