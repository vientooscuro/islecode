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
use crate::apple_account::tests::{Memory, Passwords};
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
    /// What the portal lists as on, if it says so.
    pub(crate) enabled: Option<Vec<String>>,
    /// Name and bundle id.
    pub(crate) profiles: Vec<(String, String)>,
    /// Every call that makes or changes something.
    pub(crate) made: Vec<String>,
    /// The call that Apple refuses, with its answer.
    pub(crate) refuse: Option<(&'static str, Value)>,
    pub(crate) entitlements: Vec<(&'static str, Value)>,
    pub(crate) calls: usize,
    /// App Store Connect: the bytes it has, the commits it took, and the uploads it lists.
    pub(crate) parts: Vec<u8>,
    pub(crate) commits: usize,
    pub(crate) uploads: Vec<Value>,
    pub(crate) reservations: usize,
    pub(crate) email: Option<&'static str>,
    /// The developer team instead of [`TEAM`], and the member's role in it.
    pub(crate) member: Option<(&'static str, &'static str)>,
    /// Runs while the file is on its way.
    pub(crate) meanwhile: Option<Box<dyn FnOnce() + Send>>,
    pub(crate) no_uploads: bool,
    /// The session ends once the file is there.
    pub(crate) expires_after_parts: bool,
    /// App Store Connect is down once the file is there.
    pub(crate) down_after_parts: bool,
    /// The connection breaks at the commit.
    pub(crate) breaks_at_commit: bool,
}

const CONNECT: &str = "https://appstoreconnect.apple.com";

impl Portal {
    fn connect(&mut self, method: &str, path: &str) -> Result<(u16, Value), TransportError> {
        let upload = |state: &str| json!({ "type": "buildUploads", "id": "U1", "attributes": { "cfBundleShortVersionString": "1.2", "cfBundleVersion": "7", "state": { "state": state, "errors": [], "warnings": [] } } });
        let operation = json!({ "method": "PUT", "url": "https://store.apple.com/part?sig=x", "offset": 0, "length": self.reservations, "requestHeaders": [] });
        Ok(match (method, path) {
            ("GET", "/olympus/v1/session") if self.expires_after_parts && !self.parts.is_empty() => (401, json!({})),
            ("GET", "/olympus/v1/session") if self.down_after_parts && !self.parts.is_empty() => (503, json!({})),
            ("GET", "/logout") => (500, json!({})),
            ("GET", "/olympus/v1/session") => {
                let team = json!({ "providerId": 4321, "publicProviderId": "12345678-1234-1234-1234-123456789012", "name": "Example Team" });
                (200, json!({ "user": { "fullName": "Dev Example", "emailAddress": self.email.unwrap_or("dev@example.com") }, "provider": team, "availableProviders": [team], "roles": ["DEVELOPER"] }))
            }
            ("GET", path) if path.starts_with("/iris/v1/apps?") => (200, json!({ "data": [{ "type": "apps", "id": "1234", "attributes": { "name": "Example \"App\"", "bundleId": APP } }] })),
            ("GET", path) if path.starts_with("/iris/v1/apps/1234/buildUploads") => (200, json!({ "data": self.uploads })),
            ("POST", "/iris/v1/buildUploads") if self.no_uploads => (405, json!({ "errors": [{ "status": "405", "code": "METHOD_NOT_ALLOWED", "title": "", "detail": "" }] })),
            ("POST", "/iris/v1/buildUploads") => (201, json!({ "data": upload("AWAITING_UPLOAD") })),
            ("POST", "/iris/v1/buildUploadFiles") => (201, json!({ "data": { "type": "buildUploadFiles", "id": "F1", "attributes": { "uploadOperations": [operation] } } })),
            ("PATCH", "/iris/v1/buildUploadFiles/F1") => {
                self.commits += 1;
                self.uploads = vec![upload("PROCESSING")];
                if self.breaks_at_commit {
                    return Err(TransportError::Interrupted);
                }
                (200, json!({ "data": {} }))
            }
            ("GET", "/iris/v1/buildUploads/U1") => (200, json!({ "data": upload("COMPLETE") })),
            other => panic!("unexpected call {other:?}"),
        })
    }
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

/// The same profile as Xcode makes it for itself.
pub(crate) fn managed(file: Vec<u8>) -> Vec<u8> {
    let text = String::from_utf8_lossy(&file[file.windows(5).position(|part| part == b"<?xml").unwrap()..]).into_owned();
    text.replacen("<dict>", "<dict><key>IsXcodeManaged</key><true/>", 1).into_bytes()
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
        let enabled = self.enabled.clone();
        let app_id = |id: &String| json!({ "appIdId": format!("A-{id}"), "name": id, "identifier": id, "prefix": TEAM, "isWildCard": false, "enabledFeatures": enabled });
        let provisioning = |(index, (name, _)): (usize, &(String, String))| {
            let method = match kind_of(name) { ProfileKind::Development => "limited", ProfileKind::AdHoc => "adhoc", _ => "store" };
            json!({ "provisioningProfileId": index.to_string(), "name": name, "UUID": uuid(index), "status": "Active", "distributionMethod": method, "dateExpire": "2030-01-01T00:00:00Z" })
        };
        match path {
            "listTeams.action" => {
                let (team, role) = self.member.unwrap_or((TEAM, "XCODE_TEAM_MEMBER"));
                json!({ "resultCode": 0, "teams": [{ "teamId": team, "name": "Example \"Team\"", "type": "Individual", "status": "active", "currentTeamMember": { "roles": [role] } }] })
            }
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
        if let Some(path) = request.url.strip_prefix(CONNECT) {
            if path == "/iris/v1/buildUploadFiles" {
                let body: Value = serde_json::from_slice(request.body.as_ref().unwrap()).unwrap();
                portal.reservations = body["data"]["attributes"]["fileSize"].as_u64().unwrap() as usize;
            }
            return portal.connect(request.method, path).map(|(status, body)| Response { status, headers: Vec::new(), body: body.to_string().into_bytes().into() });
        }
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

    fn send_part(&self, request: &apple_id::Request, body: &mut (dyn Read + Send), _: u64, _: &AtomicBool) -> Result<Response, TransportError> {
        assert!(request.headers.is_empty(), "no cookie goes to the storage");
        let mut portal = self.0.lock().unwrap();
        body.read_to_end(&mut portal.parts).unwrap();
        if let Some(meanwhile) = portal.meanwhile.take() {
            meanwhile();
        }
        Ok(Response { status: 200, headers: Vec::new(), body: Vec::new().into() })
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
    /// What altool was asked, and its answer when it fails.
    pub(crate) altool: Arc<Mutex<Vec<Call>>>,
    pub(crate) altool_error: Arc<Mutex<Option<String>>>,
    /// The build is replaced while altool runs.
    pub(crate) altool_meets_change: Arc<Mutex<bool>>,
    /// altool ends only by a cancel.
    pub(crate) altool_waits: Arc<Mutex<bool>>,
    /// The next copy fails with these words.
    pub(crate) copy_error: Arc<Mutex<Option<String>>>,
    /// The options of each export, and the error of the next.
    pub(crate) exports: Arc<Mutex<Vec<plist::Dictionary>>>,
    pub(crate) export_error: Arc<Mutex<Option<String>>>,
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
        match call.program {
            "/bin/cp" => return self.copy_error.lock().unwrap().take().map_or_else(|| SystemTools.run(call), Err),
            "/usr/bin/defaults" => return Err("does not exist".into()),
            // `entitlements.xml` beside the Info.plist of the bundle stands for its signature.
            "/usr/bin/codesign" => return Ok(std::fs::read_to_string(Path::new(call.args.last().unwrap()).join("entitlements.xml")).unwrap_or_default()),
            "/usr/bin/xcrun" => {
                self.altool.lock().unwrap().push(call.clone());
                if *self.altool_meets_change.lock().unwrap() {
                    std::fs::write(&call.args[2], "another build").unwrap();
                }
                return self.altool_error.lock().unwrap().clone().map_or(Ok(String::new()), |error| Err(format!("{error}: {}", call.args[2])));
            }
            _ => {}
        }
        assert_eq!((call.program, call.args.join(" ").as_str()), ("/usr/bin/security", "find-identity -v -p codesigning"));
        Ok(self.identities.lock().unwrap().iter().map(|identity| format!("  1) {} \"Apple Development\"\n", identity.fingerprint)).collect())
    }

    /// altool, until the cancel when it is slow.
    fn run_until(&self, call: &Call, cancel: AbortHandle) -> Result<String, String> {
        if *self.altool_waits.lock().unwrap() {
            self.altool.lock().unwrap().push(call.clone());
            wait_for(|| cancel.is_aborted());
            return Err("xcrun canceled.".into());
        }
        self.run(call)
    }

    /// xcodebuild, which exports the version of the archive it was given.
    fn follow(&self, call: Call, _: AbortHandle) -> UnboundedReceiver<Event> {
        assert_eq!((call.program, call.args[0].as_str()), ("/usr/bin/xcodebuild", "-exportArchive"));
        assert_ne!(call.developer, crate::xcode_settings::Developer::Inherited);
        let value = |name: &str| PathBuf::from(&call.args[call.args.iter().position(|arg| arg == name).unwrap() + 1]);
        let (archive, folder) = (value("-archivePath"), value("-exportPath"));
        self.exports.lock().unwrap().push(plist::from_file::<_, plist::Value>(value("-exportOptionsPlist")).unwrap().into_dictionary().unwrap());
        let (sender, receiver) = futures::channel::mpsc::unbounded();
        sender.unbounded_send(Event::Line(format!("Exported App to: {}", folder.display()))).unwrap();
        if let Some(error) = self.export_error.lock().unwrap().take() {
            sender.unbounded_send(Event::Line(error)).unwrap();
            sender.unbounded_send(Event::Done(Err("** EXPORT FAILED **".into()))).unwrap();
            return receiver;
        }
        let app = std::fs::read(archive.join("Products/Applications/App.app/Info.plist")).unwrap();
        std::fs::create_dir(&folder).unwrap();
        let files: [(&str, &[u8]); 2] = [("Payload/App.app/Watch/W.app/Info.plist", b"watch"), ("Payload/App.app/Info.plist", &app)];
        std::fs::write(folder.join("App.ipa"), exthost::zip::write_stored(&files)).unwrap();
        sender.unbounded_send(Event::Done(Ok(()))).unwrap();
        receiver
    }

    fn applications(&self) -> Vec<PathBuf> {
        Vec::new()
    }
}

/// Waits for what another thread does.
pub(crate) fn wait_for(done: impl Fn() -> bool) {
    let started = std::time::Instant::now();
    while !done() {
        assert!(started.elapsed().as_secs() < 10, "it did not happen");
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
}

pub(crate) fn account(apple: &Apple, passwords: &Passwords) -> AppleAccount {
    AppleAccount::new(Arc::new(apple.clone()), Box::new(Memory::with_session(&["DEVELOPER"])), Arc::new(passwords.clone()))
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
    std::fs::write(folder.0.join("ws/App.entitlements"), info(&[("aps-environment", "development")])).unwrap();
    std::fs::write(folder.0.join("outside.entitlements"), info(&[("aps-environment", "development")])).unwrap();
    std::os::unix::fs::symlink(folder.0.join("outside.entitlements"), folder.0.join("ws/link.entitlements")).unwrap();
    let parse = |change: &dyn Fn(&mut Value)| {
        let mut value = build();
        change(&mut value);
        Request::of_build(&value, &workspace)
    };
    let request = parse(&|value| value["targets"][0]["entitlements"] = json!(folder.0.join("ws/App.entitlements"))).unwrap();
    assert_eq!(request.targets[0].entitlements.len(), 1);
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
    // The same profile again is no error, and another file under its name is.
    let third = profile(3, APP, ProfileKind::Development, &serials(&["A", "B"]), &devices, &[]);
    let path = profile::folders(&folder.0)[0].join(format!("{}.mobileprovision", uuid(3)));
    std::fs::write(&path, &third).unwrap();
    assert!(install(&folder.0, &third, Platform::Ios).is_ok());
    std::fs::write(&path, "planted").unwrap();
    assert!(install(&folder.0, &third, Platform::Ios).unwrap_err().contains("Another file"));
    std::fs::write(&path, &third).unwrap();
    let [new, old] = profile::folders(&folder.0);
    std::fs::create_dir_all(&old).unwrap();
    std::fs::write(old.join("broken.mobileprovision"), "<?xml no profile </plist>").unwrap();
    assert!(new.join(format!("{}.mobileprovision", uuid(3))).is_file());
    let (found, _) = profile::installed(&folder.0);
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
    let entitlements = || profile::fill_entitlements(&profile::read_entitlements(&file).unwrap(), TEAM, APP);
    assert_eq!(Value::Object(entitlements().unwrap()), json!({ "keychain-access-groups": [format!("{TEAM}.{APP}")] }));
    write("$(MY_GROUP)");
    assert!(entitlements().unwrap_err().contains("build setting"));
}

#[test]
fn a_profile_with_a_path_for_a_uuid_is_not_written() {
    let folder = Folder::new("uuid");
    let file = String::from_utf8_lossy(&profile(1, APP, ProfileKind::Development, &[], &[], &[])).replace(&uuid(1), "../../../../../escape");
    assert!(install(&folder.0, file.as_bytes(), Platform::Ios).is_err());
    assert!(!folder.0.join("Library").exists());
}

pub(crate) fn info(entries: &[(&str, &str)]) -> Vec<u8> {
    let entries: String = entries.iter().map(|(name, value)| format!("<key>{name}</key><string>{value}</string>")).collect();
    format!("<?xml version=\"1.0\"?><plist version=\"1.0\"><dict>{entries}</dict></plist>").into_bytes()
}

/// An archive with a widget, a share extension and a watch app with an extension of its own.
pub(crate) fn archive(folder: &Path, platform: &str) -> PathBuf {
    let archive = folder.join("App.xcarchive");
    let app = archive.join("Products/Applications/App.app");
    for (bundle, id) in [("", APP), ("PlugIns/Share.appex", "com.example.app.share"), ("PlugIns/Widget.appex", "com.example.app.widget"), ("Watch/Watch.app", "com.example.app.watch"), ("Watch/Watch.app/PlugIns/Face.appex", "com.example.app.watch.face")] {
        let bundle = app.join(bundle);
        std::fs::create_dir_all(&bundle).unwrap();
        std::fs::write(bundle.join("Info.plist"), info(&[("CFBundleIdentifier", id), ("CFBundleName", "Example"), ("CFBundleShortVersionString", "1.2"), ("CFBundleVersion", "7"), ("DTPlatformName", platform)])).unwrap();
    }
    std::fs::write(app.join("entitlements.xml"), info(&[("application-identifier", "TEAM123456.com.example.app"), ("com.apple.developer.icloud-container-environment", "Development")])).unwrap();
    let properties = String::from_utf8(info(&[("ApplicationPath", "Applications/App.app"), ("Team", TEAM)])).unwrap();
    let properties = &properties[properties.find("<dict>").unwrap()..properties.find("</plist>").unwrap()];
    std::fs::write(archive.join("Info.plist"), format!("<?xml version=\"1.0\"?><plist version=\"1.0\"><dict><key>ApplicationProperties</key>{properties}</dict></plist>")).unwrap();
    archive
}

pub(crate) fn kit(folder: &Folder) -> Kit {
    let mac = Mac::default();
    Kit::new(Arc::new(mac.clone()), Arc::new(mac), folder.0.clone())
}

#[test]
fn an_archive_needs_a_profile_for_every_bundle_in_it() {
    use distribution::{Export, export_options, find_archive};
    let folder = Folder::new("archive");
    let (kit, workspace) = (kit(&folder), [folder.0.join("ws")]);
    let path = archive(&workspace[0], "iphoneos");
    let export = Export::read(&kit, &path, "app-store-connect").unwrap();
    let ids: Vec<&str> = export.request.targets.iter().map(|target| target.bundle_id.as_str()).collect();
    assert_eq!(ids, [APP, "com.example.app.share", "com.example.app.widget", "com.example.app.watch", "com.example.app.watch.face"]);
    assert_eq!((export.request.kind, export.request.team.as_deref(), export.cloud_kit), (ProfileKind::AppStore, Some(TEAM), true));
    assert_eq!(Value::Object(export.request.targets[0].entitlements.clone()), json!({ "application-identifier": "TEAM123456.com.example.app" }));
    let signing = Signing { team: TEAM.into(), certificate: own("A").fingerprint, profiles: ids.iter().enumerate().map(|(index, id)| (id.to_string(), id.to_string(), uuid(index))).collect() };
    let options = plist::from_bytes::<plist::Value>(&export_options("app-store-connect", &signing, true)).unwrap().into_dictionary().unwrap();
    let text = |name: &str| options[name].as_string().unwrap().to_owned();
    assert_eq!(["method", "destination", "signingStyle", "teamID", "signingCertificate", "iCloudContainerEnvironment"].map(text), ["app-store-connect", "export", "manual", TEAM, &own("A").fingerprint, "Production"].map(str::to_owned));
    let profiles = options["provisioningProfiles"].as_dictionary().unwrap();
    assert_eq!((profiles.len(), profiles["com.example.app.watch.face"].as_string()), (5, Some(uuid(4).as_str())));

    assert!(Export::read(&kit, &path, "enterprise").unwrap_err().contains("method"));
    assert!(Export::read(&kit, &archive(&workspace[0], "macosx"), "app-store-connect").unwrap_err().contains("only"));
    let find = |path: &Path, workspace: &[PathBuf]| find_archive(&kit, path.to_str().unwrap(), workspace);
    let outside = archive(&folder.0, "iphoneos");
    std::os::unix::fs::symlink(&outside, workspace[0].join("Link.xcarchive")).unwrap();
    for refused in [path.join("Products"), outside, workspace[0].join("Link.xcarchive"), workspace[0].join("../App.xcarchive")] {
        assert!(find(&refused, &workspace).unwrap_err().contains("neither"), "{}", refused.display());
    }
    // Xcode's own folder counts without a workspace.
    let xcode = folder.0.join("Library/Developer/Xcode/Archives/2026-12-22");
    std::fs::create_dir_all(&xcode).unwrap();
    assert!(find(&path, &workspace).is_ok() && find(&archive(&xcode, "iphoneos"), &[]).is_ok());
}

#[test]
fn altool_gets_the_password_only_on_its_input() {
    use distribution::{Altool, altool, is_app_specific};
    let password = apple_id::Secret::new("abcd-efgh-ijkl-mnop".into());
    let call = altool(Altool::Upload, Path::new("/e/App.ipa"), "dev@example.com", Some("P1"), &password, crate::xcode_settings::Developer::Selected);
    assert_eq!((call.program, call.args.join(" ").as_str()), ("/usr/bin/xcrun", "altool --upload-package /e/App.ipa --username dev@example.com --provider-public-id P1"));
    assert_eq!(call.input, "abcd-efgh-ijkl-mnop\n");
    assert!(is_app_specific(password.expose()));
    for other in ["correct horse", "abcd-efgh-ijkl", "ABCD-efgh-ijkl-mnop", "abcd-efgh-ijkl-mno1", ""] {
        assert!(!is_app_specific(other), "{other}");
    }
}

#[test]
fn a_profile_that_xcode_manages_is_no_choice() {
    let folder = Folder::new("managed");
    let file = managed(profile(1, APP, ProfileKind::Development, &["A".into()], &[UDID.into()], &[]));
    assert!(profile::decode(&file).is_none());
    let place = &profile::folders(&folder.0)[0];
    std::fs::create_dir_all(place).unwrap();
    std::fs::write(place.join("a.mobileprovision"), &file).unwrap();
    let (own_ones, managed_ones) = profile::installed(&folder.0);
    assert_eq!((own_ones.len(), managed_ones.len()), (0, 1));
}

#[test]
fn what_the_portal_has_to_do_for_an_entitlement() {
    let kind = |name: &str| grant(name, &json!(["x"]));
    for name in ["com.apple.developer.applesignin", "com.apple.developer.weatherkit", "com.apple.developer.devicecheck.appattest-environment", "com.apple.developer.usernotifications.time-sensitive"] {
        assert_eq!(kind(name), Grant::Unknown, "{name}");
    }
    assert!(matches!(kind("inter-app-audio"), Grant::Toggle(_)) && matches!(kind("com.apple.developer.healthkit"), Grant::Toggle(_)));
    assert_eq!([kind("com.apple.security.application-groups"), kind("com.apple.developer.icloud-container-identifiers"), kind("com.apple.developer.in-app-payments")], [Grant::Assign("app group"), Grant::Assign("iCloud container"), Grant::Assign("merchant ID")]);
    for free in ["keychain-access-groups", "application-identifier", "com.apple.developer.game-center"] {
        assert_eq!(kind(free), Grant::Free, "{free}");
    }
    assert_eq!((grant("com.apple.security.application-groups", &json!([])), grant("com.apple.developer.weatherkit", &json!(false))), (Grant::Free, Grant::Free));

    let need = |entitlements: Value| Need { bundle_id: APP.into(), setting: APP.into(), entitlements: entitlements.as_object().unwrap().clone() };
    let message = check_entitlements(&need(json!({ "com.apple.developer.weatherkit": true, "com.apple.security.application-groups": ["group.example\nPress"] })), None).unwrap_err();
    assert!(message.contains("turn on the capabilities for \"com.apple.developer.weatherkit\", and assign the app group \"group.examplePress\"") && message.contains("App Manager"), "{message}");
    assert!(!message.contains("turn on the capabilities for \"com.apple.security"));
    assert_eq!(check_entitlements(&need(json!({ "com.apple.developer.healthkit": true })), None), Ok(()));
}

#[test]
fn a_no_rests_for_a_moment_that_grows_and_is_forgotten() {
    let (mut pause, start) = (Pause::default(), Instant::now());
    let after = |seconds| start + Duration::from_secs(seconds);
    assert!(pause.is_over(start));
    let mut now = 0;
    for rest in [1, 2, 4, 8, 8] {
        pause.answered(true, after(now));
        assert!(!pause.is_over(after(now) + Duration::from_millis(rest * 1000 - 1)) && pause.is_over(after(now + rest)), "{rest}");
        now += rest;
    }
    assert!(pause.is_over(after(now + 60)));
    pause.answered(true, after(now + 60));
    assert!(pause.is_over(after(now + 61)), "the count starts again");
    pause.answered(false, after(now + 61));
    assert!(pause.is_over(after(now + 61)));
}

/// A tool that would run for a minute, with a child of its own.
#[test]
fn a_cancel_ends_a_tool_and_its_children() {
    let folder = Folder::new("cancel");
    let script = folder.0.join("tool");
    std::fs::write(&script, "read word; echo $$ > pid; sleep 60 & echo $! > child; wait").unwrap();
    let mut call = Call::new("/bin/sh", ["-c".to_owned(), format!("cd '{}' && . ./tool", folder.0.display())]).unlimited();
    call.input = "word\n".into();
    let (abort, _) = AbortHandle::new_pair();
    let running = std::thread::spawn({
        let abort = abort.clone();
        move || SystemTools.run_until(&call, abort)
    });
    wait_for(|| std::fs::read_to_string(folder.0.join("child")).is_ok_and(|child| child.ends_with('\n')));
    let child = std::fs::read_to_string(folder.0.join("child")).unwrap().trim().to_owned();
    let alive = || std::process::Command::new("/bin/kill").args(["-0", &child]).output().unwrap().status.success();
    assert!(alive());
    abort.abort();
    assert!(running.join().unwrap().is_err());
    wait_for(|| !alive());
}
