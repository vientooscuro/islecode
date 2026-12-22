//! Provisioning profiles and entitlements as files, in the shape `apple_id::portal::choose_profile` compares.

use std::path::{Path, PathBuf};

use apple_id::portal::{InstalledProfile, certificate_fingerprint};
use plist::Value as Plist;
use serde_json::{Map, Value};

/// Where Xcode 16 and later keeps profiles, then the older folder.
pub fn folders(home: &Path) -> [PathBuf; 2] {
    ["Library/Developer/Xcode/UserData/Provisioning Profiles", "Library/MobileDevice/Provisioning Profiles"].map(|folder| home.join(folder))
}

/// The profiles installed on this Mac: the ones a build can name, then the ones Xcode manages, which xcodebuild refuses
/// for manual signing. One that cannot be read signs nothing.
pub fn installed(home: &Path) -> (Vec<InstalledProfile>, Vec<InstalledProfile>) {
    let files = folders(home).into_iter().filter_map(|folder| std::fs::read_dir(folder).ok()).flatten().flatten().map(|entry| entry.path());
    let profiles = files.filter(|path| path.extension().is_some_and(|extension| extension == "mobileprovision" || extension == "provisionprofile"));
    let (managed, own): (Vec<_>, Vec<_>) = profiles.filter_map(|path| read(&std::fs::read(path).ok()?)).partition(|(_, managed)| *managed);
    let plain = |profiles: Vec<(InstalledProfile, bool)>| profiles.into_iter().map(|(profile, _)| profile).collect();
    (plain(own), plain(managed))
}

/// A profile for manual signing. None also for one that Xcode manages.
pub fn decode(file: &[u8]) -> Option<InstalledProfile> {
    read(file).filter(|(_, managed)| !managed).map(|(profile, _)| profile)
}

/// A profile is a signed message around a property list in XML. The signature is Xcode's to check. True when Xcode
/// manages it.
fn read(file: &[u8]) -> Option<(InstalledProfile, bool)> {
    let find = |text: &[u8]| file.windows(text.len()).position(|part| part == text);
    let (start, end) = (find(b"<?xml")?, find(b"</plist>")? + b"</plist>".len());
    let document = plist::from_bytes::<Plist>(file.get(start..end)?).ok()?.into_dictionary()?;
    let text = |name: &str| document.get(name).and_then(Plist::as_string).map(str::to_owned);
    let list = |name: &str| document.get(name).and_then(Plist::as_array);
    let texts = |name: &str| list(name).map(|items| items.iter().filter_map(|item| item.as_string().map(str::to_owned)).collect::<Vec<_>>());
    let managed = document.get("IsXcodeManaged").and_then(Plist::as_boolean).unwrap_or(false);
    let profile = InstalledProfile {
        name: text("Name")?,
        uuid: text("UUID")?,
        teams: texts("TeamIdentifier")?,
        platforms: texts("Platform")?,
        devices: texts("ProvisionedDevices"),
        all_devices: document.get("ProvisionsAllDevices").and_then(Plist::as_boolean).unwrap_or(false),
        certificates: list("DeveloperCertificates")?.iter().filter_map(|item| item.as_data().map(certificate_fingerprint)).collect(),
        entitlements: json(document.get("Entitlements")?).as_object()?.clone(),
        expires: std::time::SystemTime::from(document.get("ExpirationDate")?.as_date()?).duration_since(std::time::UNIX_EPOCH).ok()?.as_secs() as i64,
    };
    Some((profile, managed))
}

/// Dates and data, which no entitlement has, become null and match nothing.
pub(super) fn json(value: &Plist) -> Value {
    match value {
        Plist::String(text) => Value::from(text.as_str()),
        Plist::Boolean(flag) => Value::from(*flag),
        Plist::Integer(number) => number.as_signed().map_or(Value::Null, Value::from),
        Plist::Real(number) => Value::from(*number),
        Plist::Array(items) => items.iter().map(json).collect(),
        Plist::Dictionary(entries) => Value::Object(entries.iter().map(|(name, value)| (name.clone(), json(value))).collect()),
        _ => Value::Null,
    }
}

/// An entitlements file as it is.
pub fn read_entitlements(file: &Path) -> Result<Map<String, Value>, String> {
    let name = || super::quoted(&file.file_name().unwrap_or_default().to_string_lossy());
    let value = plist::from_file::<_, Plist>(file).map_err(|_| format!("The entitlements {} cannot be read.", name()))?;
    let Value::Object(entries) = json(&value) else { return Err(format!("The entitlements {} are no dictionary.", name())) };
    Ok(entries)
}

/// The entitlements with the build settings Xcode's templates use filled in.
pub fn fill_entitlements(entries: &Map<String, Value>, team: &str, bundle_id: &str) -> Result<Map<String, Value>, String> {
    let filled = |(key, value): (&String, &Value)| Ok((key.clone(), fill(value.clone(), team, bundle_id).ok_or_else(|| format!("The entitlement {} uses a build setting that is not known here.", super::quoted(key)))?));
    entries.iter().map(filled).collect()
}

fn fill(value: Value, team: &str, bundle_id: &str) -> Option<Value> {
    Some(match value {
        Value::String(text) => {
            let mut text = text.replace("${", "$(").replace('}', ")");
            for (setting, value) in [("AppIdentifierPrefix", format!("{team}.")), ("TeamIdentifierPrefix", format!("{team}.")), ("DEVELOPMENT_TEAM", team.into()), ("CFBundleIdentifier", bundle_id.into()), ("PRODUCT_BUNDLE_IDENTIFIER", bundle_id.into())] {
                text = text.replace(&format!("$({setting})"), &value);
            }
            if text.contains("$(") {
                return None;
            }
            Value::String(text)
        }
        Value::Array(items) => Value::Array(items.into_iter().map(|item| fill(item, team, bundle_id)).collect::<Option<_>>()?),
        value => value,
    })
}
