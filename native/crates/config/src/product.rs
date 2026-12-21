//! The port's product values come from port/product.json, with port/product.darwin.json over it on macOS.
//! A null disables an inherited key. The app reads this overlay in app/src/product.rs and the packagers and the
//! extension host merge the same files in port/tools/lib/product.ts.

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
    text(match std::env::consts::OS {
        "macos" => "darwinBundleIdentifier",
        "windows" => "win32AppUserModelId",
        _ => "linuxDesktopName",
    })
}

/// Keep extension secrets and proxy credentials separate from other editors on every OS.
pub fn credential_service(kind: &str) -> String {
    format!("{} {kind}", name_long())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn the_binary_and_its_system_services_keep_a_separate_identity() {
        for darwin in [false, true] {
            let product = for_platform(darwin);
            let names = ["nameShort", "nameLong", "applicationName", "urlProtocol", "dataFolderName", "sharedDataFolderName"].map(|key| product[key].as_str().unwrap());
            assert_eq!(names, ["IsleCode", "IsleCode", "islecode", "islecode", ".islecode", ".islecode-shared"]);
        }
        assert_eq!(bundle_identifier(), "com.vientooscuro.islecode");
        assert_eq!(credential_service("Secret Storage"), "IsleCode Secret Storage");
        assert_eq!(credential_service("Proxy Credentials"), "IsleCode Proxy Credentials");
    }

    /// abstractUpdateService.ts and update.contribution.ts: the checkout must also discard inherited URLs.
    #[test]
    fn no_build_inherits_a_feed_download_or_release_notes() {
        for darwin in [false, true] {
            let mut product = json!({ "updateUrl": "old", "downloadUrl": "old", "releaseNotesUrl": "old" });
            merge(&mut product, &for_platform(darwin));
            if darwin {
                assert_eq!(product["updateUrl"], "https://github.com/vientooscuro/islecode/releases");
            } else {
                assert!(product["updateUrl"].is_null());
            }
            for key in ["downloadUrl", "releaseNotesUrl"] {
                assert!(product[key].is_null(), "{key}");
            }
            assert!(product["extensionStores"].as_array().is_some_and(|stores| !stores.is_empty()));
        }
    }
}
