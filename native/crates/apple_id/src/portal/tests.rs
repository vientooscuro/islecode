//! The answers have the shapes of spaceship/spec/portal/fixtures, with invented ids.

use std::sync::Arc;

use serde_json::json;

use super::*;
use crate::test_support::{Script, body, session};

const TEAM: &str = "TEAM123456";
const UUID: &str = "ad2281da-76c0-4698-80ac-c16c430e1a9a";
const REQUEST: &str = "-----BEGIN CERTIFICATE REQUEST-----\nMIIB+/8=\n-----END CERTIFICATE REQUEST-----";

type Step = (&'static str, String, Response);

fn post(path: &str, answer: Value) -> Step {
    let mut full = json!({ "resultCode": 0, "protocolVersion": "QH65B2" });
    full.as_object_mut().unwrap().extend(answer.as_object().unwrap().clone());
    ("POST", format!("{BASE}/{path}"), body(200, full).with("csrf", "token").with("csrf_ts", "time"))
}

fn run<T>(steps: Vec<Step>, call: impl FnOnce(&mut Portal) -> Result<T>) -> (Arc<Script>, Result<T>) {
    let (script, mut session) = session();
    steps.into_iter().for_each(|step| script.push(step));
    let result = call(&mut session.portal(TEAM));
    (script, result)
}

fn reason<T: std::fmt::Debug>(result: Result<T>) -> RefusalReason {
    match result.unwrap_err() {
        Error::Portal(refusal) => refusal.reason,
        error => panic!("{error:?}"),
    }
}

fn app_id() -> Value {
    json!({ "appIdId": "APP1", "name": "App", "prefix": TEAM, "identifier": "com.example.app", "isWildCard": false })
}

fn certificate() -> Certificate {
    let answer: CertificateAnswer =
        serde_json::from_value(json!({ "certificateId": "CERT1", "certificateTypeDisplayId": "83Q87W3TGH", "statusString": "Issued" })).unwrap();
    answer.read(CertificateKind::Development)
}

fn device(id: &str) -> Value {
    json!({ "deviceId": id, "name": "Phone", "deviceNumber": format!("udid-{id}"), "status": "c", "deviceClass": "iphone" })
}

#[test]
fn lists_the_teams_with_roles_and_rights() {
    let (script, mut session) = session();
    let member = json!({ "roles": ["MEMBER"], "privileges": { "certificates": true, "keys": false } });
    script.push(post("listTeams.action", json!({ "teams": [
        { "teamId": TEAM, "name": "Example", "type": "Company/Organization", "status": "active", "currentTeamMember": member },
        { "teamId": "OLD", "name": "Old", "status": "expired" },
    ] })));
    let teams = session.portal_teams().unwrap();
    assert_eq!((teams[0].id.as_str(), teams[0].active, &teams[0].roles[..], &teams[0].rights[..]), (TEAM, true, &["MEMBER".to_owned()][..], &["certificates".to_owned()][..]));
    assert!(!teams[1].active);
    // The cookie of App Store Connect's own host does not go to the portal.
    assert_eq!(script.finish()[0].header("Cookie"), None);
}

#[test]
fn makes_a_certificate_after_reading_the_tokens() {
    let created = json!({ "certRequest": { "certificateId": "CERT1", "statusString": "Issued", "expirationDate": "2027-12-22T10:00:00Z",
        "certificateTypeDisplayId": "83Q87W3TGH", "certificate": { "serialNumber": "7C4B29A2" } } });
    let steps = vec![post("ios/certificate/listCertRequests.action", json!({ "certRequests": [] })), post("ios/certificate/submitCertificateRequest.action", created)];
    let (script, certificate) = run(steps, |portal| portal.create_certificate(CertificateKind::Development, REQUEST));
    let certificate = certificate.unwrap();
    assert_eq!((certificate.id.as_str(), certificate.serial.as_str(), certificate.issued), ("CERT1", "7C4B29A2", true));
    assert_eq!(certificate.expires, parse_iso("2027-12-22").map(|day| day + 36_000));
    let requests = script.finish();
    assert_eq!(requests[0].header("csrf"), None);
    assert_eq!((requests[1].header("csrf"), requests[1].header("csrf_ts")), (Some("token"), Some("time")));
    assert_eq!(
        requests[1].text(),
        "teamId=TEAM123456&type=83Q87W3TGH&csrContent=-----BEGIN%20CERTIFICATE%20REQUEST-----%0AMIIB%2B%2F8%3D%0A-----END%20CERTIFICATE%20REQUEST-----"
    );
}

#[test]
fn a_certificate_request_never_carries_a_key() {
    for text in ["", "-----BEGIN PRIVATE KEY-----\nAA==\n-----END PRIVATE KEY-----"] {
        let (script, result) = run(vec![], |portal| portal.create_certificate(CertificateKind::Development, text));
        assert!(result.is_err());
        assert!(script.finish().is_empty());
    }
}

#[test]
fn a_distribution_certificate_and_a_developer_id_have_their_own_types() {
    for (kind, platform, kind_id) in [(CertificateKind::Distribution, "ios", "WXV89964HE"), (CertificateKind::DeveloperId, "mac", "W0EURJRMC5")] {
        let steps = vec![
            post(&format!("{platform}/certificate/listCertRequests.action"), json!({ "certRequests": [] })),
            post(&format!("{platform}/certificate/submitCertificateRequest.action"), json!({ "certRequest": { "certificateId": "C" } })),
        ];
        let (script, result) = run(steps, |portal| portal.create_certificate(kind, REQUEST));
        assert!(!result.unwrap().issued);
        assert!(script.finish()[1].text().contains(&format!("type={kind_id}")));
    }
}

#[test]
fn downloads_only_a_certificate() {
    let url = format!("{BASE}/ios/certificate/downloadCertificateContent.action?teamId={TEAM}&certificateId=CERT1&type=83Q87W3TGH");
    let answer = |bytes: &[u8]| Response { status: 200, headers: Vec::new(), body: bytes.to_vec().into() };
    let (_, der) = run(vec![("GET", url.clone(), answer(b"\x30\x82 Apple Inc. \xff"))], |portal| portal.download_certificate(&certificate()));
    assert_eq!(der.unwrap(), b"\x30\x82 Apple Inc. \xff");
    let (_, html) = run(vec![("GET", url, answer(b"<html>Apple Inc</html>"))], |portal| portal.download_certificate(&certificate()));
    assert_eq!(html.unwrap_err(), Error::ProtocolChanged { step: "certificate download", status: Some(200) });
}

#[test]
fn reads_every_page() {
    let page = |count: usize| json!({ "devices": (0..count).map(|index| device(&index.to_string())).collect::<Vec<_>>() });
    let path = "ios/device/listDevices.action";
    let (script, devices) = run(vec![post(path, page(PAGE_SIZE)), post(path, page(3))], |portal| portal.devices(Platform::Ios));
    assert_eq!(devices.unwrap().len(), PAGE_SIZE + 3);
    let requests = script.finish();
    assert_eq!(requests[1].text(), "teamId=TEAM123456&pageNumber=2&pageSize=500&sort=name%3Dasc&includeRemovedDevices=true");
}

#[test]
fn registers_a_device_once() {
    let list = || post("ios/device/listDevices.action", json!({ "devices": [device("D1")] }));
    let (script, known) = run(vec![list()], |portal| portal.register_device(Platform::Ios, "Phone", "UDID-d1"));
    assert!(known.unwrap().enabled());
    script.finish();

    let added = post("ios/device/addDevices.action", json!({ "devices": [device("D2")], "validationMessages": [] }));
    let (script, device) = run(vec![list(), added], |portal| portal.register_device(Platform::Ios, &"n".repeat(60), "udid-D2"));
    assert_eq!(device.unwrap().id, "D2");
    let name = "n".repeat(50);
    assert_eq!(script.finish()[1].text(), format!("teamId=TEAM123456&deviceClasses=iphone&deviceNumbers=udid-D2&deviceNames={name}&register=single"));

    let refused = json!({ "devices": [], "validationMessages": [{ "validationKey": "deviceNumber", "validationUserMessage": "An invalid value '1234' was provided." }] });
    let (_, refused) = run(vec![list(), post("ios/device/addDevices.action", refused)], |portal| portal.register_device(Platform::Ios, "Phone", "1234"));
    assert_eq!(refused.unwrap_err().to_string(), "Apple refused the device registration: An invalid value '1234' was provided.");
}

#[test]
fn finds_makes_and_extends_an_app_id() {
    let mut wildcard = app_id();
    wildcard["identifier"] = "com.example.*".into();
    wildcard["isWildCard"] = true.into();
    let steps = vec![post("mac/identifiers/listAppIds.action", json!({ "appIds": [wildcard] })), post("ios/identifiers/listAppIds.action", json!({ "appIds": [app_id()] }))];
    let (_, found) = run(steps, |portal| portal.find_app_id(Platform::MacOs, "COM.example.app"));
    assert_eq!(found.unwrap().unwrap().id, "APP1");

    let icloud = Capability::for_entitlement("com.apple.developer.icloud-services").unwrap();
    let push = Capability::for_entitlement("aps-environment").unwrap();
    let service = "ios/identifiers/updateService.action";
    let steps = vec![
        post("ios/identifiers/listAppIds.action", json!({ "appIds": [] })),
        post("ios/identifiers/addAppId.action", json!({ "appId": app_id() })),
        post(service, json!({})),
        post(service, json!({})),
        post("ios/identifiers/updatePushService.action", json!({})),
    ];
    let (script, result) = run(steps, |portal| {
        let app_id = portal.create_app_id(Platform::Ios, "My \"App\"!", "com.example.app")?;
        portal.enable_capability(&app_id, icloud)?;
        portal.enable_capability(&app_id, push)
    });
    result.unwrap();
    let requests = script.finish();
    assert_eq!(requests[1].text(), "teamId=TEAM123456&name=My%20App&type=explicit&identifier=com.example.app&inAppPurchase=on&gameCenter=on");
    assert_eq!(requests[2].text(), "teamId=TEAM123456&displayId=APP1&featureType=iCloud&featureValue=true");
    assert_eq!(requests[4].text(), "teamId=TEAM123456&displayId=APP1&featureType=push&featureValue=true");
    assert_eq!(Capability::for_entitlement("keychain-access-groups"), None);
    assert!(run(vec![], |portal| portal.create_app_id(Platform::Ios, "App", "com.example.*")).1.is_err());
}

fn profile() -> Value {
    json!({ "provisioningProfileId": "P1", "name": "App Development", "status": "Active", "distributionMethod": "limited", "dateExpire": "2027-04-06",
        "managingApp": null, "UUID": UUID, "appId": app_id(), "certificates": [{ "certificateId": "CERT1" }], "devices": [device("D1")] })
}

#[test]
fn lists_reads_makes_and_downloads_a_profile() {
    let mut tv = profile();
    tv["subPlatform"] = "tvOS".into();
    let list = || post("ios/profile/listProvisioningProfiles.action", json!({ "provisioningProfiles": [profile(), tv.clone()] }));
    let (_, profiles) = run(vec![list(), post("ios/profile/getProvisioningProfile.action", json!({ "provisioningProfile": profile() }))], |portal| {
        let profiles = portal.profiles(Platform::Ios)?;
        assert_eq!(profiles.len(), 1);
        portal.profile_content(&profiles[0])
    });
    let content = profiles.unwrap();
    assert_eq!((content.app_id.bundle_id.as_str(), &content.certificate_ids[..], &content.device_ids[..]), ("com.example.app", &["CERT1".to_owned()][..], &["D1".to_owned()][..]));

    let (app, certificates): (AppId, _) = (serde_json::from_value(app_id()).unwrap(), [certificate()]);
    let devices: Vec<Device> = serde_json::from_value(json!([device("D1"), device("D2")])).unwrap();
    for (kind, platform, method, rest) in [
        (ProfileKind::Development, Platform::Ios, "limited", "&deviceIds=D1&deviceIds=D2"),
        (ProfileKind::Development, Platform::TvOs, "limited", "&deviceIds=D1&deviceIds=D2&subPlatform=tvOS"),
        (ProfileKind::AdHoc, Platform::Ios, "adhoc", "&deviceIds=D1&deviceIds=D2"),
        (ProfileKind::AppStore, Platform::Ios, "store", "&deviceIds="),
        (ProfileKind::DeveloperId, Platform::MacOs, "direct", "&deviceIds="),
    ] {
        let slug = platform.slug();
        let url = format!("{BASE}/{slug}/profile/downloadProfileContent?teamId={TEAM}&provisioningProfileId=P1");
        let steps = vec![
            post(&format!("{slug}/profile/listProvisioningProfiles.action"), json!({ "provisioningProfiles": [] })),
            post(&format!("{slug}/profile/createProvisioningProfile.action"), json!({ "provisioningProfile": profile() })),
            ("GET", url, Response { status: 200, headers: Vec::new(), body: b"\x30 <!DOCTYPE plist PUBLIC \xff".to_vec().into() }),
        ];
        let new = NewProfile { name: "App", kind, platform, app_id: &app, certificates: &certificates, devices: &devices };
        let (script, file) = run(steps, |portal| {
            let profile = portal.create_profile(&new)?;
            assert_eq!((profile.uuid.as_str(), profile.active, profile.platform), (UUID, true, platform));
            portal.download_profile(&profile)
        });
        assert_eq!(file.unwrap(), b"\x30 <!DOCTYPE plist PUBLIC \xff");
        let requests = script.finish();
        assert_eq!(requests[1].header("csrf"), Some("token"));
        assert_eq!(requests[1].text(), format!("teamId=TEAM123456&provisioningProfileName=App&appIdId=APP1&distributionType={method}&certificateIds=CERT1{rest}"));
    }
}

#[test]
fn a_profile_without_a_uuid_is_none() {
    let list = |profiles: Value| post("ios/profile/listProvisioningProfiles.action", json!({ "provisioningProfiles": profiles }));
    let named = |uuid: Value| {
        let mut profile = profile();
        profile["UUID"] = uuid;
        profile
    };
    let app: AppId = serde_json::from_value(app_id()).unwrap();
    for uuid in [json!("../../../evil"), json!("ad2281da-76c0-4698-80ac-c16c430e1a9/"), json!("ad2281da076c0046980080ac0c16c430e1a9"), json!(""), Value::Null] {
        let (_, profiles) = run(vec![list(json!([named(uuid.clone()), profile()]))], |portal| portal.profiles(Platform::Ios));
        assert_eq!(profiles.unwrap().iter().map(|profile| profile.uuid.as_str()).collect::<Vec<_>>(), [UUID]);
        let new = NewProfile { name: "App", kind: ProfileKind::AppStore, platform: Platform::Ios, app_id: &app, certificates: &[], devices: &[] };
        let steps = vec![list(json!([])), post("ios/profile/createProvisioningProfile.action", json!({ "provisioningProfile": named(uuid) }))];
        let (_, created) = run(steps, |portal| portal.create_profile(&new));
        assert_eq!(created.unwrap_err(), Error::ProtocolChanged { step: "profile creation", status: Some(200) });
    }
}

fn refused(answer: Response) -> Result<Vec<Device>> {
    run(vec![("POST", format!("{BASE}/ios/device/listDevices.action"), answer)], |portal| portal.devices(Platform::Ios)).1
}

#[test]
fn an_expired_session_comes_with_http_200() {
    let expired = json!({ "resultCode": 1100, "resultString": "Your session has expired. Please log in.", "httpCode": 200 });
    let away = body(302, json!({})).with("Location", "https://idmsa.apple.com/IDMSWebAuth/signin?appIdKey=1");
    for answer in [body(200, expired), body(401, json!({})), away] {
        assert_eq!(refused(answer).unwrap_err(), Error::SessionExpired);
    }
    let elsewhere = body(302, json!({})).with("Location", "https://example.com/");
    assert_eq!(refused(elsewhere).unwrap_err(), Error::ProtocolChanged { step: "device list", status: Some(302) });
}

#[test]
fn names_each_refusal_and_keeps_apple_s_words() {
    let refusal = |code: i64, text: &str| body(200, json!({ "resultCode": code, "userString": text, "resultString": "webservice.x" }));
    for (answer, expected) in [
        (refusal(1200, "You are not permitted to register a device."), RefusalReason::MissingRight(Right::View)),
        (refusal(1, "The Program License Agreement has been updated."), RefusalReason::AgreementToAccept),
        (refusal(1, "Your membership has expired."), RefusalReason::MembershipExpired),
        (refusal(1, "You have registered the maximum number of iPhone devices."), RefusalReason::DeviceLimit),
        (refusal(7460, "x"), RefusalReason::CertificateLimit),
        (refusal(1, "You already have a current Apple Development certificate or a pending certificate request."), RefusalReason::CertificateLimit),
        (refusal(9401, "x"), RefusalReason::BundleIdTaken),
        (refusal(35, "An App ID with Identifier 'com.example.app' is not available. Please enter a different string."), RefusalReason::BundleIdTaken),
        (refusal(35, "There were errors in the data supplied."), RefusalReason::Other),
        (body(403, json!({})), RefusalReason::MissingRight(Right::View)),
        (body(200, json!({ "resultCode": 1200, "resultString": "webservice.certificate.downloadNotAllowed" })), RefusalReason::MissingRight(Right::View)),
        (Response { status: 200, headers: Vec::new(), body: b"Multiple profiles found with the name &#x27;A&#x27;.\\nRemove one.".to_vec().into() }, RefusalReason::Other),
    ] {
        assert_eq!(reason(refused(answer)), expected);
    }
    assert_eq!(refused(body(503, json!({}))).unwrap_err(), Error::ServiceUnavailable { step: "device list", status: 503 });
    assert_eq!(refused(body(200, json!({}))).unwrap_err(), Error::ProtocolChanged { step: "device list", status: Some(200) });

    let error = refused(refusal(9401, "An App ID\r\nwith <b>Identifier</b> &quot;a&quot;")).unwrap_err();
    assert!(error.to_string().ends_with("Apple's answer: An App ID with Identifier \"a\" (9401)"), "{error}");
}

#[test]
fn a_missing_right_names_who_has_it() {
    let list = post("mac/certificate/listCertRequests.action", json!({ "certRequests": [] }));
    let submit = ("POST", format!("{BASE}/mac/certificate/submitCertificateRequest.action"), body(403, json!({})));
    let (_, result) = run(vec![list, submit], |portal| portal.create_certificate(CertificateKind::DeveloperId, REQUEST));
    let error = result.unwrap_err();
    assert_eq!(error.to_string(), "Only the Account Holder of the team can create a Developer ID certificate.");
}
