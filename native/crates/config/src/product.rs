//! The port's product values: port/product.json and, on macOS, port/product.darwin.json over it, whose null stands for
//! a key the product does not have. Every crate reads the names from here, the app through `app/src/product.rs` with
//! upstream's product.json below; port/tools/lib/product.ts merges the same files for the packagers.

use std::sync::LazyLock;

use serde_json::Value;

const BASE: &str = include_str!("../../../../port/product.json");
const DARWIN: &str = include_str!("../../../../port/product.darwin.json");

static OVERLAY: LazyLock<Value> = LazyLock::new(|| for_platform(cfg!(target_os = "macos")));

/// The overlay of a macOS build (`darwin`) or of the other platforms' builds.
pub fn for_platform(darwin: bool) -> Value {
    let mut product = serde_json::from_str(BASE).expect("port/product.json is JSON");
    if darwin {
        merge(&mut product, &serde_json::from_str(DARWIN).expect("port/product.darwin.json is JSON"));
    }
    product
}

/// Puts the keys of `overlay` over those of `product`.
pub fn merge(product: &mut Value, overlay: &Value) {
    for (key, value) in overlay.as_object().expect("a product is a JSON object") {
        product[key] = value.clone();
    }
}

/// The running platform's overlay.
pub fn overlay() -> &'static Value {
    &OVERLAY
}

/// A key every product has.
fn text(key: &str) -> &'static str {
    OVERLAY[key].as_str().unwrap_or_else(|| panic!("port/product.json has {key}"))
}

pub fn name_long() -> &'static str {
    text("nameLong")
}

pub fn url_protocol() -> &'static str {
    text("urlProtocol")
}

pub fn bundle_identifier() -> &'static str {
    text("darwinBundleIdentifier")
}

/// The service name of the app's items in the system's credential store. The macOS app keeps its own, so it never
/// changes the items of an RSCode beside it; elsewhere the name stays the one existing installs wrote.
pub fn credential_service(kind: &str) -> String {
    let owner = if cfg!(target_os = "macos") { name_long() } else { "Code - OSS" };
    format!("{owner} {kind}")
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::for_platform;

    const IDENTITY: [&str; 7] = ["nameShort", "nameLong", "applicationName", "dataFolderName", "sharedDataFolderName", "darwinBundleIdentifier", "urlProtocol"];

    #[test]
    fn macos_has_an_identity_of_its_own_and_the_other_platforms_keep_theirs() {
        let (base, darwin) = (for_platform(false), for_platform(true));
        for key in IDENTITY {
            assert!(darwin[key].as_str().is_some_and(|value| !value.is_empty()), "{key}");
            assert_ne!(darwin[key], base[key], "{key} would be shared with an RSCode on the same Mac");
        }
        let names = ["nameShort", "nameLong", "applicationName", "dataFolderName", "darwinBundleIdentifier", "urlProtocol"].map(|key| base[key].as_str().unwrap());
        assert_eq!(names, ["RSCode", "RSCode", "rscode", ".rscode", "com.rokartur.rscode", "rscode"]);
    }

    #[test]
    fn macos_has_its_own_update_feed_and_offers_no_rscode_download() {
        let (base, darwin) = (for_platform(false), for_platform(true));
        let repository = darwin["applicationName"].as_str().unwrap();
        assert_eq!(darwin["updateUrl"], format!("https://github.com/vientooscuro/{repository}/releases"));
        assert_ne!(base["updateUrl"], darwin["updateUrl"]);
        for key in ["downloadUrl", "releaseNotesUrl"] {
            assert!(base[key].is_string() && darwin[key].is_null(), "{key}");
        }
    }

    #[test]
    fn every_other_value_is_the_same_on_all_platforms() {
        let (mut base, mut darwin) = (for_platform(false), for_platform(true));
        for product in [&mut base, &mut darwin] {
            let product = product.as_object_mut().unwrap();
            product.retain(|key, _| !IDENTITY.contains(&key.as_str()) && !["updateUrl", "downloadUrl", "releaseNotesUrl"].contains(&key.as_str()));
        }
        assert_eq!(base, darwin);
        assert!(matches!(&base["extensionStores"], Value::Array(stores) if !stores.is_empty()));
    }
}
