//! Signing over a portal and a Keychain in memory: which questions come, what each answer makes, and what goes back.

use std::sync::Arc;

use config::registry::Registry;
use config::service::{Settings, Target};
use config::workspace::Workspace;
use futures::FutureExt;
use gpui::{Entity, TestAppContext, VisualTestContext};

use super::*;
use crate::apple_account::tests::Memory;
use crate::workbench::part_grid::tests::{open, stores};
use crate::xcode_signing::tests::{APP, archive, info, Apple, Folder, Mac, TEAM, UDID, account, build, device, own, uuid};

struct Fixture<'a> {
    folder: Folder,
    apple: Apple,
    mac: Mac,
    password: Memory,
    exports: Vec<std::path::PathBuf>,
    workbench: Entity<Workbench>,
    cx: &'a mut VisualTestContext,
}

fn fixture<'a>(name: &str, cx: &'a mut TestAppContext) -> Fixture<'a> {
    let folder = Folder::new(name);
    let (apple, mac, password) = (Apple::default(), Mac::default(), Memory::default());
    let (workbench, cx) = open(Some(folder.0.join("ws")), &stores(), cx);
    workbench.update(cx, |workbench, cx| {
        let mut settings = Settings::load(Registry::with_extensions(&[]), folder.0.join("User"), Some(Workspace::folder(folder.0.join("ws"))));
        settings.update_value("window.dialogStyle", Some(&json!("custom")), Target::User, None, &[]).unwrap();
        *workbench.settings.lock().unwrap() = settings;
        workbench.apple_account = account(&apple);
        workbench.forget_password_at_sign_out(cx);
        workbench.xcode_signing = Kit::new(Arc::new(mac.clone()), Arc::new(mac.clone()), folder.0.clone(), Arc::new(password.clone()), Arc::new(apple.clone()));
    });
    Fixture { folder, apple, mac, password, exports: Vec::new(), workbench, cx }
}

impl Drop for Fixture<'_> {
    fn drop(&mut self) {
        self.exports.iter().for_each(|folder| drop(std::fs::remove_dir_all(folder)));
    }
}

type Answer = oneshot::Receiver<Result<Value, Value>>;

impl Fixture<'_> {
    fn start(&mut self, command: &str, argument: Value) -> Result<Answer, Value> {
        let outcome = self.workbench.update_in(self.cx, |workbench, window, cx| workbench.execute_command(command, vec![argument], window, cx));
        self.cx.run_until_parked();
        match outcome {
            Outcome::Pending(answer) => Ok(answer),
            Outcome::Ready(answer) => Err(answer.unwrap_err()),
        }
    }

    /// Answers each question in turn with Yes, up to `no`, and gives their titles.
    fn answer(&mut self, no: Option<&str>) -> Vec<String> {
        let mut titles = Vec::new();
        while let Some((title, buttons, focused)) = self.question() {
            assert_eq!((buttons.len(), buttons[1].as_str(), focused), (2, "Cancel", 1), "Return answers Cancel");
            let refuse = no.is_some_and(|no| title.contains(no));
            self.press(usize::from(refuse));
            titles.push(title);
        }
        titles
    }

    fn question(&self) -> Option<(String, Vec<String>, usize)> {
        self.workbench.read_with(self.cx, |workbench, _| {
            let shown = workbench.dialogs.first()?;
            Some((shown.dialog.message.clone(), shown.dialog.buttons.iter().map(|button| button.label.clone()).collect(), shown.focused))
        })
    }

    fn detail(&self) -> String {
        self.workbench.read_with(self.cx, |workbench, _| workbench.dialogs[0].dialog.detail.clone().unwrap())
    }

    fn press(&mut self, button: usize) {
        self.workbench.update(self.cx, |workbench, cx| workbench.close_custom_dialog(button, cx));
        self.cx.run_until_parked();
    }

    fn made(&self) -> Vec<String> {
        std::mem::take(&mut self.apple.0.lock().unwrap().made)
    }
}

fn done(answer: Answer) -> Value {
    answer.now_or_never().expect("the command ended").unwrap().unwrap()
}

#[gpui::test]
fn everything_missing_is_made_after_one_question_each_and_then_reused(cx: &mut TestAppContext) {
    let mut fixture = fixture("all", cx);
    std::fs::write(fixture.folder.0.join("ws/App.entitlements"), r#"<?xml version="1.0"?><plist version="1.0"><dict><key>com.apple.developer.healthkit</key><true/></dict></plist>"#).unwrap();
    fixture.apple.0.lock().unwrap().entitlements = vec![("com.apple.developer.healthkit", json!(true))];
    let mut request = build();
    request["targets"][0]["entitlements"] = json!(fixture.folder.0.join("ws/App.entitlements"));
    request["device"]["name"] = json!("My \"Phone\"\nPress Register");

    let answer = fixture.start(PREPARE, request.clone()).unwrap();
    let detail = fixture.detail();
    assert!(detail.contains("\"Example Team\" (TEAM123456)") && detail.contains("login password") && detail.contains("Always Allow"), "{detail}");
    fixture.press(0);
    let detail = fixture.detail();
    assert!(detail.contains("Device: \"My PhonePress Register\"\n") && detail.contains(UDID), "{detail}");
    assert_eq!(fixture.answer(None), ["Register this device with Apple?", "Register an app ID with Apple?", "Create a provisioning profile?"]);
    let product = name_long();
    assert_eq!(fixture.made(), ["submitCertificateRequest".to_owned(), "device My PhonePress Register".into(), format!("addAppId {APP}"), "updateService HK421J6T7P".into(), format!("createProvisioningProfile {product} Development {APP} ")].map(|text| text.trim().to_owned()));
    let expected = json!({ "source": "account", "team": TEAM, "certificate": own("ABC1").fingerprint, "targets": [{ "setting": APP, "bundleId": APP, "uuid": uuid(0) }] });
    assert_eq!(done(answer), expected);

    // The second build finds all of it on this Mac.
    let calls = fixture.apple.0.lock().unwrap().calls;
    let answer = fixture.start(PREPARE, request).unwrap();
    assert_eq!((fixture.question(), done(answer)), (None, expected));
    assert_eq!(fixture.apple.0.lock().unwrap().calls, calls, "Apple is not asked");
}

#[gpui::test]
fn a_no_ends_the_request_without_another_question(cx: &mut TestAppContext) {
    for (no, made) in [("private key", 0), ("device", 1), ("app ID", 2), ("profile", 3)] {
        let mut fixture = fixture("no", cx);
        let answer = fixture.start(PREPARE, build()).unwrap();
        assert!(fixture.answer(Some(no)).last().unwrap().contains(no));
        assert_eq!((done(answer), fixture.made().len()), (json!({ "canceled": true }), made), "{no}");
        fixture.cx.update(|window, _| window.remove_window());
    }
}

#[gpui::test]
fn a_profile_of_an_earlier_build_is_downloaded_and_not_made_again(cx: &mut TestAppContext) {
    let mut fixture = fixture("earlier", cx);
    fixture.mac.identities.lock().unwrap().push(own("ABC1"));
    {
        let mut portal = fixture.apple.0.lock().unwrap();
        (portal.certificates, portal.devices) = (vec!["ABC1".into()], vec![device(UDID, "c")]);
        portal.profiles = vec![("Somebody else".to_owned() + " Development", APP.into()), (format!("{} Development {APP} 68", name_long()), APP.into())];
    }
    let answer = fixture.start(PREPARE, build()).unwrap();
    assert_eq!((fixture.question(), done(answer)["targets"][0]["uuid"].clone(), fixture.made()), (None, json!(uuid(1)), Vec::new()));
}

#[gpui::test]
fn a_refusal_of_apple_names_the_object_and_offers_xcodes_account(cx: &mut TestAppContext) {
    for (call, words, discarded) in [("submitCertificateRequest", "development certificate", 1), ("addDevices", "device", 0), ("addAppId", "app ID", 0), ("createProvisioningProfile", "development profile", 0)] {
        let mut fixture = fixture("refused", cx);
        fixture.apple.0.lock().unwrap().refuse = Some((call, json!({ "resultCode": 1200, "resultString": "webservice.NotAllowed", "userString": "You are not allowed." })));
        let answer = fixture.start(PREPARE, build()).unwrap();
        while !fixture.question().unwrap().0.contains("could not sign") {
            fixture.press(0);
        }
        let detail = fixture.detail();
        assert!(detail.contains(words) && detail.contains("Account Holder") && detail.contains("Xcode's own account"), "{call}: {detail}");
        fixture.press(0);
        assert_eq!(done(answer), json!({ "source": "xcode" }));
        assert_eq!(*fixture.mac.discarded.lock().unwrap(), discarded, "{call}: a key without a certificate goes");
        fixture.cx.update(|window, _| window.remove_window());
    }
}

#[gpui::test]
fn an_answer_that_never_came_keeps_the_key(cx: &mut TestAppContext) {
    let mut fixture = fixture("lost", cx);
    fixture.apple.0.lock().unwrap().refuse = Some(("submitCertificateRequest", json!("no JSON object")));
    let answer = fixture.start(PREPARE, build()).unwrap();
    fixture.press(0);
    assert!(fixture.question().unwrap().0.contains("could not sign"));
    fixture.press(1);
    assert_eq!((done(answer), *fixture.mac.discarded.lock().unwrap()), (json!({ "canceled": true }), 0));
}

#[gpui::test]
fn an_app_id_that_lacks_a_capability_is_not_changed(cx: &mut TestAppContext) {
    let mut fixture = fixture("lacks", cx);
    std::fs::write(fixture.folder.0.join("ws/App.entitlements"), r#"<?xml version="1.0"?><plist version="1.0"><dict><key>aps-environment</key><string>development</string></dict></plist>"#).unwrap();
    {
        let mut portal = fixture.apple.0.lock().unwrap();
        (portal.app_ids, portal.devices) = (vec![APP.into()], vec![device(UDID, "c")]);
    }
    let mut request = build();
    request["targets"][0]["entitlements"] = json!(fixture.folder.0.join("ws/App.entitlements"));
    let answer = fixture.start(PREPARE, request).unwrap();
    fixture.press(0);
    fixture.press(0);
    let detail = fixture.detail();
    assert!(detail.contains("does not allow \"aps-environment\"") && detail.contains("App Manager"), "{detail}");
    fixture.press(1);
    assert_eq!(done(answer), json!({ "canceled": true }));
    assert!(fixture.made().iter().all(|call| !call.contains("update")));
}

#[gpui::test]
fn one_request_at_a_time_in_a_trusted_workspace_only(cx: &mut TestAppContext) {
    let mut fixture = fixture("alone", cx);
    let first = fixture.start(PREPARE, build()).unwrap();
    let error = fixture.start(PREPARE, build()).unwrap_err();
    assert!(error["message"].as_str().unwrap().contains("Another build"));
    fixture.press(1);
    assert_eq!(done(first), json!({ "canceled": true }));

    // Trust that goes while the question shows.
    let answer = fixture.start(PREPARE, build()).unwrap();
    fixture.workbench.update(fixture.cx, |workbench, _| {
        let startup = crate::workspace_trust::Startup { enabled: true, workspace: None, empty_window_trusted: false, workspace_storage: &mut storage::Storage::in_memory(), user_data: std::path::Path::new("") };
        workbench.workspace_trust = crate::workspace_trust::WorkspaceTrust::new(Arc::new(std::sync::Mutex::new(storage::Storage::in_memory())), startup);
    });
    fixture.press(0);
    assert_eq!((done(answer), fixture.made()), (json!({ "canceled": true }), Vec::new()));
    assert!(fixture.start(PREPARE, build()).unwrap_err()["message"].as_str().unwrap().contains("trusted"));
}

#[gpui::test]
fn without_an_account_the_source_is_none_and_apple_is_not_asked(cx: &mut TestAppContext) {
    let mut fixture = fixture("source", cx);
    let answer = fixture.start(SOURCE, Value::Null).unwrap();
    assert_eq!(done(answer), json!("account"));
    fixture.workbench.update(fixture.cx, |workbench, _| workbench.apple_account = AppleAccount::of_app());
    let answer = fixture.start(SOURCE, Value::Null).unwrap();
    assert_eq!((done(answer), fixture.apple.0.lock().unwrap().calls), (json!("none"), 0));
}

const PASSWORD: &str = "abcd-efgh-ijkl-mnop";
const UPLOAD: &str = "_rscode.xcode.uploadExport";

impl Fixture<'_> {
    /// A folder of the app with a build in it, as xcodebuild leaves one.
    fn exported(&mut self) -> Value {
        let folder = crate::xcode_signing::distribution::new_export_folder(&self.workbench.read_with(self.cx, |workbench, _| workbench.xcode_signing.clone())).unwrap();
        let app = info(&[("CFBundleIdentifier", APP), ("CFBundleName", "Example"), ("CFBundleShortVersionString", "1.2"), ("CFBundleVersion", "7"), ("DTPlatformName", "iphoneos")]);
        let watch = info(&[("CFBundleIdentifier", "com.example.other")]);
        let files: [(&str, &[u8]); 2] = [("Payload/Ex[a]mple.app/Watch/W.app/Info.plist", &watch), ("Payload/Ex[a]mple.app/Info.plist", &app)];
        std::fs::write(folder.join("App.ipa"), exthost::zip::write_stored(&files)).unwrap();
        self.exports.push(folder.clone());
        json!({ "exportPath": folder })
    }

    fn messages(&mut self) -> Vec<String> {
        self.workbench.update(self.cx, |workbench, _| workbench.notifications.model.items.iter().map(|item| item.message.raw.clone()).collect())
    }

    fn try_again(&mut self) {
        self.workbench.update_in(self.cx, |workbench, window, cx| {
            let key = workbench.notifications.model.items[0].key;
            workbench.run_notification_action(key, 0, window, cx);
        });
        self.cx.run_until_parked();
    }

    fn type_password(&mut self, password: &str) {
        self.workbench.update(self.cx, |workbench, cx| {
            let shown = &mut workbench.dialogs[0];
            assert!(shown.dialog.inputs[0].password && shown.dialog.inputs[0].value.is_empty());
            shown.inputs[0].input.set_value(password.to_owned());
            workbench.close_custom_dialog(0, cx);
        });
        self.cx.run_until_parked();
    }
}

fn failed(answer: Answer) -> String {
    answer.now_or_never().expect("the command ended").unwrap().unwrap_err()["message"].as_str().unwrap().to_owned()
}

#[gpui::test]
fn an_export_gets_a_distribution_certificate_and_a_profile_for_each_bundle(cx: &mut TestAppContext) {
    let mut fixture = fixture("export", cx);
    let path = archive(&fixture.folder.0.join("ws"), "iphoneos");
    fixture.apple.0.lock().unwrap().app_ids = [APP, "com.example.app.share", "com.example.app.widget", "com.example.app.watch", "com.example.app.watch.face"].map(str::to_owned).into();
    let answer = fixture.start("_rscode.xcode.prepareExport", json!({ "archive": path, "method": "app-store-connect" })).unwrap();
    assert_eq!(fixture.answer(None), ["Create a private key and a distribution certificate?", "Create 5 provisioning profiles?"]);
    let answer = done(answer);
    assert_eq!((answer["targets"].as_array().unwrap().len(), &answer["cloudKit"], &answer["certificate"]), (5, &json!(true), &json!(own("ABC1").fingerprint)));
    let folder = std::path::PathBuf::from(answer["exportPath"].as_str().unwrap());
    assert_eq!(std::os::unix::fs::PermissionsExt::mode(&folder.metadata().unwrap().permissions()) & 0o777, 0o700);
    drop(fixture.workbench.update_in(fixture.cx, |workbench, window, cx| workbench.execute_command("_rscode.xcode.forgetExport", vec![json!({ "exportPath": folder })], window, cx)));
    fixture.cx.run_until_parked();
    assert!(!folder.exists());
}

#[gpui::test]
fn an_upload_is_named_by_its_own_file_and_its_state_follows(cx: &mut TestAppContext) {
    let mut fixture = fixture("upload", cx);
    let request = fixture.exported();
    let answer = fixture.start(UPLOAD, request.clone()).unwrap();
    let detail = fixture.detail();
    for part in ["\"Example App\" (com.example.app)", "Version: 1.2\n", "Build: 7\n", "\"Example Team\"", "\"dev@example.com\"", "signed-in Apple Account"] {
        assert!(detail.contains(part), "{part}: {detail}");
    }
    assert_eq!(fixture.answer(None), ["Upload this build to App Store Connect?"]);
    assert_eq!(done(answer), json!({ "uploaded": true }));
    let file = std::fs::read(std::path::Path::new(request["exportPath"].as_str().unwrap()).join("App.ipa")).unwrap();
    {
        let portal = fixture.apple.0.lock().unwrap();
        assert_eq!((portal.parts == file, portal.commits), (true, 1));
    }
    let progress = fixture.workbench.update_in(fixture.cx, |workbench, window, cx| workbench.execute_command("_rscode.xcode.uploadProgress", Vec::new(), window, cx));
    assert!(matches!(progress, Outcome::Ready(Ok(progress)) if progress == json!({ "sent": file.len(), "total": file.len() })));
    assert!(fixture.messages()[0].contains("processes"));
    fixture.cx.executor().advance_clock(std::time::Duration::from_secs(21));
    fixture.cx.run_until_parked();
    assert!(fixture.messages()[0].contains("finished") && fixture.messages()[0].contains("it is ready"));

    // The same build again.
    let answer = fixture.start(UPLOAD, request).unwrap();
    assert!(failed(answer).contains("has version 1.2 build 7 already"));
    assert_eq!((fixture.question(), fixture.apple.0.lock().unwrap().commits), (None, 1));
}

#[gpui::test]
fn a_no_or_a_foreign_folder_uploads_nothing(cx: &mut TestAppContext) {
    let mut fixture = fixture("no-upload", cx);
    let request = fixture.exported();
    let answer = fixture.start(UPLOAD, request.clone()).unwrap();
    fixture.press(1);
    assert_eq!(done(answer), json!({ "canceled": true }));
    let copy = fixture.folder.0.join("ws/export");
    std::fs::create_dir(&copy).unwrap();
    std::fs::copy(std::path::Path::new(request["exportPath"].as_str().unwrap()).join("App.ipa"), copy.join("App.ipa")).unwrap();
    let answer = fixture.start(UPLOAD, json!({ "exportPath": copy })).unwrap();
    assert!(failed(answer).contains("not in a folder that the app made"));
    assert_eq!(fixture.apple.0.lock().unwrap().parts, Vec::<u8>::new());
}

#[gpui::test]
fn a_commit_that_never_left_waits_for_try_again(cx: &mut TestAppContext) {
    let mut fixture = fixture("again", cx);
    fixture.apple.0.lock().unwrap().expires_after_parts = true;
    let request = fixture.exported();
    let answer = fixture.start(UPLOAD, request).unwrap();
    fixture.press(0);
    assert!(fixture.messages()[0].contains("not finished: The session expired."), "{:?}", fixture.messages());
    fixture.workbench.read_with(fixture.cx, |workbench, _| assert!(matches!(workbench.apple_account.state(), State::Expired(_))));
    // Without a sign-in the build still waits, and is not sent again.
    fixture.try_again();
    assert!(fixture.messages()[0].contains("not finished"));
    let portal = |fixture: &Fixture| {
        let portal = fixture.apple.0.lock().unwrap();
        (portal.parts.len(), portal.commits)
    };
    let sent = portal(&fixture);
    assert!(sent.0 > 0 && sent.1 == 0);
    fixture.workbench.update_in(fixture.cx, |workbench, window, cx| {
        let key = workbench.notifications.model.items[0].key;
        workbench.close_notification(key, window, cx);
    });
    fixture.cx.run_until_parked();
    assert_eq!((done(answer), portal(&fixture)), (json!({ "canceled": true }), sent));
}

#[gpui::test]
fn a_commit_without_an_answer_is_looked_up_and_never_repeated(cx: &mut TestAppContext) {
    let mut fixture = fixture("unconfirmed", cx);
    fixture.apple.0.lock().unwrap().breaks_at_commit = true;
    let request = fixture.exported();
    let answer = fixture.start(UPLOAD, request).unwrap();
    fixture.press(0);
    let message = failed(answer);
    assert!(message.contains("did not confirm") && message.contains("App Store Connect lists the build: it is being processed"), "{message}");
    assert_eq!(fixture.apple.0.lock().unwrap().commits, 1);
}

#[gpui::test]
fn altool_takes_over_with_an_app_specific_password_that_sign_out_deletes(cx: &mut TestAppContext) {
    let mut fixture = fixture("altool", cx);
    fixture.apple.0.lock().unwrap().no_uploads = true;
    let request = fixture.exported();
    let answer = fixture.start(UPLOAD, request.clone()).unwrap();
    fixture.press(0);
    assert!(fixture.detail().contains("Way: altool"));
    fixture.type_password("the real password");
    assert!(fixture.detail().contains("no app-specific password") && fixture.password.saved.lock().unwrap().is_none());
    fixture.type_password(PASSWORD);
    assert_eq!(done(answer), json!({ "uploaded": true }));
    let calls = fixture.mac.altool.lock().unwrap().clone();
    assert_eq!((calls.len(), calls[0].args[1].as_str(), calls[0].input.as_str()), (1, "--upload-package", "abcd-efgh-ijkl-mnop\n"));
    assert!(!calls[0].args.join(" ").contains(PASSWORD) && !fixture.messages().join(" ").contains(PASSWORD));

    // A saved password still has its question, and one that Apple refuses is forgotten.
    *fixture.mac.altool_error.lock().unwrap() = Some(format!("Unable to authenticate {PASSWORD}"));
    let answer = fixture.start(UPLOAD, request.clone()).unwrap();
    assert_eq!(fixture.answer(None), ["Upload this build to App Store Connect?", "Upload with an app-specific password?"]);
    let message = failed(answer);
    assert!(message.contains("Unable to authenticate") && !message.contains(PASSWORD));
    assert!(fixture.password.saved.lock().unwrap().is_none());

    *fixture.mac.altool_error.lock().unwrap() = None;
    let answer = fixture.start("_rscode.xcode.validateExport", request).unwrap();
    fixture.type_password(PASSWORD);
    assert_eq!((done(answer), fixture.mac.altool.lock().unwrap().last().unwrap().args[1].clone()), (json!({ "valid": true }), "--validate-app".into()));
    assert!(fixture.password.saved.lock().unwrap().is_some());
    let account = fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.apple_account.clone());
    let _ = account.sign_out();
    fixture.cx.run_until_parked();
    assert!(fixture.password.saved.lock().unwrap().is_none());
}

#[gpui::test]
fn try_again_sends_only_the_commit(cx: &mut TestAppContext) {
    let mut fixture = fixture("commit", cx);
    fixture.apple.0.lock().unwrap().down_after_parts = true;
    let request = fixture.exported();
    let answer = fixture.start(UPLOAD, request).unwrap();
    fixture.press(0);
    assert!(fixture.messages()[0].contains("not finished"));
    let parts = {
        let mut portal = fixture.apple.0.lock().unwrap();
        portal.down_after_parts = false;
        portal.parts.len()
    };
    fixture.try_again();
    assert_eq!(done(answer), json!({ "uploaded": true }));
    let portal = fixture.apple.0.lock().unwrap();
    assert_eq!((portal.parts.len(), portal.commits), (parts, 1));
}
