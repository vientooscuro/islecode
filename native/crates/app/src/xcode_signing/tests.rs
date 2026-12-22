//! A developer portal, a Keychain and tools in memory, and the cases that need no window.

use std::io::Read;
use std::sync::Mutex;

use apple_id::portal::certificate_fingerprint;
use apple_id::{Response, Transport, TransportError};
use futures::channel::mpsc::UnboundedReceiver;
use futures::future::AbortHandle;

use super::keychain::PendingKey;
use super::*;
use crate::apple_account::AppleAccount;
use crate::apple_account::tests::Memory;
use crate::xcode_settings::Event;

pub(crate) const TEAM: &str = "TEAM123456";
pub(crate) const UDID: &str = "00008110-000A1C1234E8801E";
pub(crate) const APP: &str = "com.example.app";
const BASE: &str = "https://developer.apple.com/services-account/QH65B2/account/";

/// The portal of one team, which keeps what it is asked to make.
#[derive(Default)]
pub(crate) struct Portal {
    pub(crate) certificates: Vec<String>,
    pub(crate) devices: Vec<Value>,
    pub(crate) app_ids: Vec<String>,
    /// Name and bundle id.
    pub(crate) profiles: Vec<(String, String)>,
    /// Every call that makes or changes something.
    pub(crate) made: Vec<String>,
    /// The call that Apple refuses, with its answer.
    pub(crate) refuse: Option<(&'static str, Value)>,
    pub(crate) entitlements: Vec<(&'static str, Value)>,
    pub(crate) calls: usize,
}

#[derive(Clone, Default)]
pub(crate) struct Apple(pub(crate) Arc<Mutex<Portal>>);

/// What codesign's certificate looks like to the portal client.
pub(crate) fn certificate(serial: &str) -> Vec<u8> {
    format!("0 Apple Inc {serial}").into_bytes()
}

pub(crate) fn uuid(index: usize) -> String {
    format!("{index:08}-1111-2222-3333-444444444444")
}

/// A profile as Apple signs it: a property list inside other bytes.
pub(crate) fn profile(index: usize, app_id: &str, kind: ProfileKind, serials: &[String], devices: &[String], entitlements: &[(&str, Value)]) -> Vec<u8> {
    use plist::{Dictionary, Value as Plist};
    let texts = |items: &[String]| Plist::Array(items.iter().map(|item| Plist::from(item.as_str())).collect());
    let mut granted = Dictionary::new();
    granted.insert("application-identifier".into(), format!("{TEAM}.{app_id}").into());
    granted.insert("get-task-allow".into(), (kind == ProfileKind::Development).into());
    for (name, value) in entitlements {
        granted.insert((*name).into(), plist::to_value(value).unwrap());
    }
    let mut document = Dictionary::new();
    document.insert("Name".into(), format!("Profile {index}").into());
    document.insert("UUID".into(), uuid(index).into());
    document.insert("TeamIdentifier".into(), texts(&[TEAM.into()]));
    document.insert("Platform".into(), texts(&["iOS".into()]));
    if matches!(kind, ProfileKind::Development | ProfileKind::AdHoc) {
        document.insert("ProvisionedDevices".into(), texts(devices));
    }
    document.insert("DeveloperCertificates".into(), Plist::Array(serials.iter().map(|serial| Plist::Data(certificate(serial))).collect()));
    document.insert("ExpirationDate".into(), Plist::Date((SystemTime::now() + std::time::Duration::from_secs(86400)).into()));
    document.insert("Entitlements".into(), granted.into());
    let mut file = b"\x30\x80signature".to_vec();
    Plist::from(document).to_writer_xml(&mut file).unwrap();
    file.extend(b"\0more");
    file
}

fn kind_of(name: &str) -> ProfileKind {
    [ProfileKind::Development, ProfileKind::AdHoc, ProfileKind::AppStore].into_iter().find(|kind| name.contains(kind_name(*kind))).unwrap()
}

impl Portal {
    fn answer(&mut self, path: &str, field: &dyn Fn(&str) -> String) -> Value {
        let page = |name: &str, items: Vec<Value>| json!({ "resultCode": 0, name: items });
        let cert = |serial: &String| json!({ "certificateId": format!("C{serial}"), "name": "Dev", "statusString": "Issued", "certificateTypeDisplayId": "83Q87W3TGH", "serialNum": format!("00{serial}") });
        let app_id = |id: &String| json!({ "appIdId": format!("A-{id}"), "name": id, "identifier": id, "prefix": TEAM, "isWildCard": false });
        let provisioning = |(index, (name, _)): (usize, &(String, String))| {
            let method = match kind_of(name) { ProfileKind::Development => "limited", ProfileKind::AdHoc => "adhoc", _ => "store" };
            json!({ "provisioningProfileId": index.to_string(), "name": name, "UUID": uuid(index), "status": "Active", "distributionMethod": method, "dateExpire": "2030-01-01T00:00:00Z" })
        };
        match path {
            "listTeams.action" => json!({ "resultCode": 0, "teams": [{ "teamId": TEAM, "name": "Example \"Team\"", "status": "active", "currentTeamMember": { "roles": ["XCODE_TEAM_MEMBER"] } }] }),
            "ios/certificate/listCertRequests.action" => page("certRequests", self.certificates.iter().map(cert).collect()),
            "ios/device/listDevices.action" => page("devices", self.devices.clone()),
            "ios/identifiers/listAppIds.action" => page("appIds", self.app_ids.iter().map(app_id).collect()),
            "ios/profile/listProvisioningProfiles.action" => page("provisioningProfiles", self.profiles.iter().enumerate().map(provisioning).collect()),
            "ios/certificate/submitCertificateRequest.action" => {
                assert_eq!(field("csrContent"), "-----BEGIN CERTIFICATE REQUEST-----\nnew\n-----END CERTIFICATE REQUEST-----");
                self.certificates.push("ABC1".into());
                json!({ "resultCode": 0, "certRequest": cert(&"ABC1".to_owned()) })
            }
            "ios/device/addDevices.action" => {
                self.made.push(format!("device {}", field("deviceNames")));
                let device = json!({ "deviceId": "D9", "name": field("deviceNames"), "deviceNumber": field("deviceNumbers"), "deviceClass": "iphone", "status": "c" });
                self.devices.push(device.clone());
                json!({ "resultCode": 0, "devices": [device] })
            }
            "ios/identifiers/addAppId.action" => {
                self.app_ids.push(field("identifier"));
                json!({ "resultCode": 0, "appId": app_id(&field("identifier")) })
            }
            "ios/identifiers/updateService.action" | "ios/identifiers/updatePushService.action" => json!({ "resultCode": 0 }),
            "ios/profile/createProvisioningProfile.action" => {
                self.profiles.push((field("provisioningProfileName"), field("appIdId").trim_start_matches("A-").to_owned()));
                let created = provisioning((self.profiles.len() - 1, self.profiles.last().unwrap()));
                json!({ "resultCode": 0, "provisioningProfile": created })
            }
            other => panic!("unexpected call {other}"),
        }
    }
}

impl Transport for Apple {
    fn send(&self, request: &apple_id::Request) -> Result<Response, TransportError> {
        let mut portal = self.0.lock().unwrap();
        portal.calls += 1;
        let (path, query) = request.url.strip_prefix(BASE).expect("only the portal is asked").split_once('?').unwrap_or((&request.url[BASE.len()..], ""));
        let body = String::from_utf8(request.body.as_ref().map(|body| body.to_vec()).unwrap_or_default()).unwrap();
        let fields: Vec<(String, String)> = url::form_urlencoded::parse(format!("{query}&{body}").as_bytes()).into_owned().collect();
        let field = |name: &str| fields.iter().find(|(field, _)| field == name).map(|(_, value)| value.clone()).unwrap_or_default();
        let writes = ["submit", "add", "create", "update"].iter().any(|word| path.rsplit('/').next().unwrap().starts_with(word));
        if writes && !path.contains("addDevices") {
            let what = ["identifier", "featureType", "provisioningProfileName"].iter().map(|name| field(name)).find(|value| !value.is_empty()).unwrap_or_default();
            portal.made.push(format!("{} {}", path.rsplit('/').next().unwrap().trim_end_matches(".action"), what.trim_end_matches(|character: char| character.is_ascii_hexdigit())).trim().to_owned());
        }
        let raw = |body: Vec<u8>| Ok(Response { status: 200, headers: vec![("csrf".into(), "t".into()), ("csrf_ts".into(), "1".into())], body: body.into() });
        if let Some((call, answer)) = portal.refuse.clone()
            && path.contains(call)
        {
            return raw(answer.to_string().into_bytes());
        }
        if path.ends_with("downloadCertificateContent.action") {
            return raw(certificate(field("certificateId").trim_start_matches('C')));
        }
        if path.ends_with("downloadProfileContent") {
            let index: usize = field("provisioningProfileId").parse().unwrap();
            let (name, app_id) = portal.profiles[index].clone();
            let devices: Vec<String> = portal.devices.iter().filter_map(|device| device["deviceNumber"].as_str().map(str::to_owned)).collect();
            return raw(profile(index, &app_id, kind_of(&name), &portal.certificates, &devices, &portal.entitlements));
        }
        raw(portal.answer(path, &field).to_string().into_bytes())
    }

    fn send_part(&self, _: &apple_id::Request, _: &mut (dyn Read + Send), _: u64, _: &AtomicBool) -> Result<Response, TransportError> {
        panic!("signing uploads nothing")
    }
}

pub(crate) fn device(udid: &str, status: &str) -> Value {
    json!({ "deviceId": "D1", "name": "Phone", "deviceNumber": udid, "deviceClass": "iphone", "status": status })
}

/// The Keychain as a list, and `security find-identity` over it.
#[derive(Clone, Default)]
pub(crate) struct Mac {
    pub(crate) identities: Arc<Mutex<Vec<Identity>>>,
    pub(crate) discarded: Arc<Mutex<usize>>,
}

pub(crate) fn own(serial: &str) -> Identity {
    Identity { fingerprint: certificate_fingerprint(&certificate(serial)), serial: serial.into() }
}

struct Pending(Mac);

impl PendingKey for Pending {
    fn csr(&self) -> &str {
        "-----BEGIN CERTIFICATE REQUEST-----\nnew\n-----END CERTIFICATE REQUEST-----"
    }

    fn install(self: Box<Self>, file: &[u8]) -> Result<Identity, String> {
        let identity = own(std::str::from_utf8(file).unwrap().rsplit(' ').next().unwrap());
        self.0.identities.lock().unwrap().push(identity.clone());
        Ok(identity)
    }

    fn discard(self: Box<Self>) {
        *self.0.discarded.lock().unwrap() += 1;
    }
}

impl Keys for Mac {
    fn identities(&self) -> Result<Vec<Identity>, String> {
        Ok(self.identities.lock().unwrap().clone())
    }

    fn request(&self, _: &str) -> Result<Box<dyn PendingKey>, String> {
        Ok(Box::new(Pending(self.clone())))
    }
}

impl Tools for Mac {
    fn run(&self, call: &Call) -> Result<String, String> {
        assert_eq!((call.program, call.args.join(" ").as_str()), ("/usr/bin/security", "find-identity -v -p codesigning"));
        Ok(self.identities.lock().unwrap().iter().map(|identity| format!("  1) {} \"Apple Development\"\n", identity.fingerprint)).collect())
    }

    fn follow(&self, _: Call, _: AbortHandle) -> UnboundedReceiver<Event> {
        panic!("signing follows no tool")
    }

    fn applications(&self) -> Vec<PathBuf> {
        Vec::new()
    }
}

pub(crate) fn account(apple: &Apple) -> AppleAccount {
    AppleAccount::new(Arc::new(apple.clone()), Box::new(Memory::with_session(&["DEVELOPER"])))
}

pub(crate) struct Folder(pub(crate) PathBuf);

impl Folder {
    pub(crate) fn new(name: &str) -> Self {
        let folder = std::env::temp_dir().join(format!("rscode-signing-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&folder);
        std::fs::create_dir_all(folder.join("ws")).unwrap();
        Folder(std::fs::canonicalize(folder).unwrap())
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub(crate) fn build() -> Value {
    json!({ "team": TEAM, "platform": "iphoneos", "device": { "name": "Phone", "udid": UDID }, "targets": [{ "bundleId": APP, "setting": APP }] })
}

#[test]
fn a_request_takes_only_plain_values_and_files_of_the_workspace() {
    let folder = Folder::new("request");
    let workspace = [folder.0.join("ws")];
    std::fs::write(folder.0.join("ws/App.entitlements"), "").unwrap();
    std::fs::write(folder.0.join("outside.entitlements"), "").unwrap();
    std::os::unix::fs::symlink(folder.0.join("outside.entitlements"), folder.0.join("ws/link.entitlements")).unwrap();
    let parse = |change: &dyn Fn(&mut Value)| {
        let mut value = build();
        change(&mut value);
        Request::of_build(&value, &workspace)
    };
    let request = parse(&|value| value["targets"][0]["entitlements"] = json!(folder.0.join("ws/App.entitlements"))).unwrap();
    assert_eq!(request.targets[0].entitlements, Entitlements::File(Some(folder.0.join("ws/App.entitlements"))));
    assert_eq!(parse(&|value| value["team"] = json!("")).unwrap().team, None);
    let refused: [&dyn Fn(&mut Value); 11] = [
        &|value| value["device"]["udid"] = json!("A1B2C3D4-1111-2222-3333-444455556666"),
        &|value| value["team"] = json!("TEAM\n123456"),
        &|value| value["platform"] = json!("macosx"),
        &|value| value["device"]["udid"] = json!("x&register=1"),
        &|value| value["targets"] = json!([]),
        &|value| value["targets"] = json!(vec![value["targets"][0].clone(); 65]),
        &|value| value["targets"][0]["bundleId"] = json!("com.example\n.app"),
        &|value| value["targets"][0]["setting"] = Value::Null,
        &|value| value["targets"][0]["entitlements"] = json!(folder.0.join("ws/../outside.entitlements")),
        &|value| value["targets"][0]["entitlements"] = json!(folder.0.join("ws/link.entitlements")),
        &|value| value["targets"][0]["entitlements"] = json!("App.entitlements"),
    ];
    for (index, change) in refused.iter().enumerate() {
        assert!(parse(change).is_err(), "{index}");
    }
}

#[test]
fn a_foreign_name_stays_one_short_quoted_line() {
    assert_eq!(quoted("My \"Phone\"\n\nPress Register\u{202e}"), "\"My PhonePress Register\"");
    assert_eq!(quoted(&"é".repeat(200)).chars().count(), 82);
}

#[test]
fn profiles_are_read_from_disk_and_one_certificate_signs_all_targets() {
    let folder = Folder::new("profiles");
    let devices = [UDID.to_owned()];
    let serials = |list: &[&str]| list.iter().map(|serial| (*serial).to_owned()).collect::<Vec<_>>();
    let install_one = |index, bundle_id: &str, own: &[&str]| install(&folder.0, &profile(index, bundle_id, ProfileKind::Development, &serials(own), &devices, &[]), Platform::Ios).unwrap();
    install_one(1, APP, &["A"]);
    install_one(2, "com.example.app.widget", &["B"]);
    install_one(3, APP, &["A", "B"]);
    // The same profile again is no error.
    install_one(3, APP, &["A", "B"]);
    let [new, old] = profile::folders(&folder.0);
    std::fs::create_dir_all(&old).unwrap();
    std::fs::write(old.join("broken.mobileprovision"), "<?xml no profile </plist>").unwrap();
    assert!(new.join(format!("{}.mobileprovision", uuid(3))).is_file());
    let found = profile::installed(&folder.0);
    assert_eq!(found.len(), 3);
    let mut value = build();
    value["targets"].as_array_mut().unwrap().push(json!({ "bundleId": "com.example.app.widget", "setting": "com.example.app.widget" }));
    let request = Request::of_build(&value, &[]).unwrap();
    let needs = request.needs(TEAM).unwrap();
    let signing = request.sign(&found, TEAM, &needs, &[own("A"), own("B")]).unwrap();
    assert_eq!((signing.certificate, signing.profiles[0].2.clone(), signing.profiles[1].2.clone()), (own("B").fingerprint, uuid(3), uuid(2)));
    assert_eq!(request.sign(&found, TEAM, &needs, &[own("A")]), None);
}

#[test]
fn entitlements_fill_in_the_settings_of_the_templates_and_refuse_others() {
    let folder = Folder::new("entitlements");
    let file = folder.0.join("App.entitlements");
    let write = |value: &str| std::fs::write(&file, format!("<?xml version=\"1.0\"?><plist version=\"1.0\"><dict><key>keychain-access-groups</key><array><string>{value}</string></array></dict></plist>")).unwrap();
    write("$(AppIdentifierPrefix)${PRODUCT_BUNDLE_IDENTIFIER}");
    assert_eq!(Value::Object(profile::entitlements(&file, TEAM, APP).unwrap()), json!({ "keychain-access-groups": [format!("{TEAM}.{APP}")] }));
    write("$(MY_GROUP)");
    assert!(profile::entitlements(&file, TEAM, APP).unwrap_err().contains("build setting"));
}

#[test]
fn a_profile_with_a_path_for_a_uuid_is_not_written() {
    let folder = Folder::new("uuid");
    let file = String::from_utf8_lossy(&profile(1, APP, ProfileKind::Development, &[], &[], &[])).replace(&uuid(1), "../../../../../escape");
    assert!(install(&folder.0, file.as_bytes(), Platform::Ios).is_err());
    assert!(!folder.0.join("Library").exists());
}
