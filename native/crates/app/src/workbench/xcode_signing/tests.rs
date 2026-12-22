//! Signing over a portal and a Keychain in memory: which questions come, what each answer makes, and what goes back.

use std::sync::Arc;

use config::registry::Registry;
use config::service::{Settings, Target};
use config::workspace::Workspace;
use futures::FutureExt;
use gpui::{Entity, TestAppContext, VisualTestContext};

use super::*;
use crate::apple_account::State;
use crate::apple_account::accounts::AppleAccounts;
use crate::apple_account::tests::{Memory, Passwords};
use crate::workbench::part_grid::tests::{open, stores};
use crate::xcode_signing::tests::{APP, archive, wait_for, Apple, Folder, Mac, TEAM, UDID, account, build, device, own, uuid};

struct Fixture<'a> {
    folder: Folder,
    apple: Apple,
    mac: Mac,
    password: Passwords,
    workbench: Entity<Workbench>,
    cx: &'a mut VisualTestContext,
}

fn fixture<'a>(name: &str, cx: &'a mut TestAppContext) -> Fixture<'a> {
    let folder = Folder::new(name);
    let (apple, mac, password) = (Apple::default(), Mac::default(), Passwords::default());
    let (workbench, cx) = open(Some(folder.0.join("ws")), &stores(), cx);
    workbench.update(cx, |workbench, _| {
        let mut settings = Settings::load(Registry::with_extensions(&[]), folder.0.join("User"), Some(Workspace::folder(folder.0.join("ws"))));
        settings.update_value("window.dialogStyle", Some(&json!("custom")), Target::User, None, &[]).unwrap();
        *workbench.settings.lock().unwrap() = settings;
        workbench.apple_accounts = AppleAccounts::new(vec![account(&apple, &password)]);
        workbench.xcode_signing = Kit::new(Arc::new(mac.clone()), Arc::new(mac.clone()), folder.0.clone());
    });
    Fixture { folder, apple, mac, password, workbench, cx }
}

type Answer = oneshot::Receiver<Result<Value, Value>>;

impl Fixture<'_> {
    fn start(&mut self, command: &str, argument: Value) -> Result<Answer, Value> {
        let outcome = self.workbench.update_in(self.cx, |workbench, window, cx| workbench.execute_command(command, vec![argument], window, cx));
        self.cx.run_until_parked();
        match outcome {
            Outcome::Pending(answer) => Ok(answer),
            // Refused at once: the caller learns no more than that.
            Outcome::Ready(answer) => {
                assert_eq!(answer, Ok(json!({ "failed": true })));
                Err(json!({ "message": self.messages()[0] }))
            }
        }
    }

    /// The next request comes later than the rest after a no.
    fn later(&self) {
        self.workbench.read_with(self.cx, |workbench, _| *workbench.xcode_signing.pause.lock().unwrap() = Default::default());
    }

    /// The caller learns that it failed, and the user why.
    fn failed(&mut self, answer: Answer) -> String {
        assert_eq!(done(answer), json!({ "failed": true }));
        self.messages()[0].clone()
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

/// The portal says what is on: nothing is asked or made for a build that cannot be signed.
#[gpui::test]
fn what_an_app_id_cannot_get_is_told_before_anything_is_made(cx: &mut TestAppContext) {
    let on = |features: &[&str]| Some(features.iter().map(|feature| (*feature).to_owned()).collect::<Vec<_>>());
    for (key, value, app_ids, enabled, words) in [
        ("aps-environment", "<string>development</string>", vec![APP.to_owned()], on(&["gameCenter"]), "turn on the capabilities for \"aps-environment\""),
        ("com.apple.developer.applesignin", "<array><string>Default</string></array>", vec![], None, "Register it, then turn on the capabilities for \"com.apple.developer.applesignin\""),
        ("com.apple.security.application-groups", "<array><string>group.example</string></array>", vec![], None, "assign the app group \"group.example\""),
    ] {
        let mut fixture = fixture("lacks", cx);
        std::fs::write(fixture.folder.0.join("ws/App.entitlements"), format!(r#"<?xml version="1.0"?><plist version="1.0"><dict><key>{key}</key>{value}</dict></plist>"#)).unwrap();
        {
            let mut portal = fixture.apple.0.lock().unwrap();
            (portal.app_ids, portal.enabled) = (app_ids, enabled);
        }
        let mut request = build();
        request["targets"][0]["entitlements"] = json!(fixture.folder.0.join("ws/App.entitlements"));
        let answer = fixture.start(PREPARE, request).unwrap();
        assert!(fixture.question().unwrap().0.contains("could not sign"), "{key}: no question before");
        assert!(fixture.detail().contains(words), "{key}: {}", fixture.detail());
        fixture.press(1);
        assert_eq!((done(answer), fixture.made()), (json!({ "canceled": true }), Vec::new()), "{key}");
        fixture.cx.update(|window, _| window.remove_window());
    }
}

/// The portal lists the feature as on, but the profile lacks it, as for an app group that is not assigned.
#[gpui::test]
fn a_profile_without_an_entitlement_is_made_once_and_not_again(cx: &mut TestAppContext) {
    let mut fixture = fixture("useless", cx);
    std::fs::write(fixture.folder.0.join("ws/App.entitlements"), r#"<?xml version="1.0"?><plist version="1.0"><dict><key>com.apple.security.application-groups</key><array><string>group.example</string></array></dict></plist>"#).unwrap();
    {
        let mut portal = fixture.apple.0.lock().unwrap();
        (portal.app_ids, portal.devices, portal.certificates) = (vec![APP.into()], vec![device(UDID, "c")], vec!["ABC1".into()]);
    }
    fixture.mac.identities.lock().unwrap().push(own("ABC1"));
    let mut request = build();
    request["targets"][0]["entitlements"] = json!(fixture.folder.0.join("ws/App.entitlements"));
    for (questions, made) in [(1, 1), (0, 0)] {
        let answer = fixture.start(PREPARE, request.clone()).unwrap();
        for _ in 0..questions {
            assert_eq!(fixture.question().unwrap().0, "Create a provisioning profile?");
            fixture.press(0);
        }
        assert!(fixture.detail().contains("lacks what the target needs: assign the app group \"group.example\""), "{}", fixture.detail());
        fixture.press(1);
        assert_eq!((done(answer), fixture.made().len()), (json!({ "canceled": true }), made));
        fixture.later();
    }
}

#[gpui::test]
fn a_profile_that_xcode_manages_is_not_named_to_the_build(cx: &mut TestAppContext) {
    let mut fixture = fixture("managed", cx);
    fixture.mac.identities.lock().unwrap().push(own("ABC1"));
    {
        let mut portal = fixture.apple.0.lock().unwrap();
        (portal.app_ids, portal.devices, portal.certificates) = (vec![APP.into()], vec![device(UDID, "c")], vec!["ABC1".into()]);
    }
    let place = crate::xcode_signing::profile::folders(&fixture.folder.0)[0].clone();
    std::fs::create_dir_all(&place).unwrap();
    let file = crate::xcode_signing::tests::managed(crate::xcode_signing::tests::profile(77, APP, ProfileKind::Development, &["ABC1".into()], &[UDID.into()], &[]));
    std::fs::write(place.join("managed.mobileprovision"), file).unwrap();
    let answer = fixture.start(PREPARE, build()).unwrap();
    assert!(fixture.detail().contains("The profile that Xcode manages is installed, but"), "{}", fixture.detail());
    fixture.press(0);
    assert_eq!(done(answer)["targets"][0]["uuid"], json!(uuid(0)));
}

#[gpui::test]
fn another_team_and_an_app_clip_go_to_xcodes_account(cx: &mut TestAppContext) {
    let mut fixture = fixture("other-team", cx);
    let mut request = build();
    request["team"] = json!("OTHER12345");
    let answer = fixture.start(PREPARE, request).unwrap();
    assert_eq!((fixture.question(), done(answer), fixture.messages().len()), (None, json!({ "source": "xcode", "reason": "team" }), 0));
    let mut request = build();
    request["targets"][0]["appClip"] = json!(true);
    let answer = fixture.start(PREPARE, request).unwrap();
    assert!(fixture.detail().contains("App Clips") && fixture.detail().contains("Xcode's own account"));
    fixture.press(0);
    assert_eq!((done(answer), fixture.made()), (json!({ "source": "xcode" }), Vec::new()));
}

#[gpui::test]
fn one_request_at_a_time_in_a_trusted_workspace_only(cx: &mut TestAppContext) {
    let mut fixture = fixture("alone", cx);
    let first = fixture.start(PREPARE, build()).unwrap();
    let error = fixture.start(PREPARE, build()).unwrap_err();
    assert!(error["message"].as_str().unwrap().contains("Another build"));
    fixture.press(1);
    assert_eq!(done(first), json!({ "canceled": true }));
    // A no rests for a moment.
    assert!(fixture.start(PREPARE, build()).unwrap_err()["message"].as_str().unwrap().contains("moment ago"));
    assert_eq!(fixture.question(), None);
    fixture.later();

    // Trust that goes while the question shows.
    let answer = fixture.start(PREPARE, build()).unwrap();
    fixture.workbench.update(fixture.cx, |workbench, _| {
        let startup = crate::workspace_trust::Startup { enabled: true, workspace: None, empty_window_trusted: false, workspace_storage: &mut storage::Storage::in_memory(), user_data: std::path::Path::new("") };
        workbench.workspace_trust = crate::workspace_trust::WorkspaceTrust::new(Arc::new(std::sync::Mutex::new(storage::Storage::in_memory())), startup);
    });
    fixture.press(0);
    assert_eq!((done(answer), fixture.made()), (json!({ "canceled": true }), Vec::new()));
    fixture.later();
    assert!(fixture.start(PREPARE, build()).unwrap_err()["message"].as_str().unwrap().contains("trusted"));
}

#[gpui::test]
fn without_an_account_the_source_is_none_and_apple_is_not_asked(cx: &mut TestAppContext) {
    let mut fixture = fixture("source", cx);
    let answer = fixture.start(SOURCE, Value::Null).unwrap();
    assert_eq!(done(answer), json!("account"));
    fixture.workbench.update(fixture.cx, |workbench, _| workbench.apple_accounts = AppleAccounts::of_app());
    let answer = fixture.start(SOURCE, Value::Null).unwrap();
    assert_eq!((done(answer), fixture.apple.0.lock().unwrap().calls), (json!("none"), 0));
}

const PASSWORD: &str = "abcd-efgh-ijkl-mnop";
const DISTRIBUTE: &str = "_rscode.xcode.distribute";
const UPLOADS: &str = "Upload this build to App Store Connect?";

impl Fixture<'_> {
    /// An archive whose certificate and profiles are here, with the request to do `action` with it.
    fn archived(&mut self, action: &str) -> Value {
        let ids = [APP, "com.example.app.share", "com.example.app.widget", "com.example.app.watch", "com.example.app.watch.face"];
        self.mac.identities.lock().unwrap().push(own("ABC1"));
        for (index, id) in ids.into_iter().enumerate() {
            let file = crate::xcode_signing::tests::profile(index, id, ProfileKind::AppStore, &["ABC1".into()], &[], &[]);
            crate::xcode_signing::install(&self.folder.0, &file, apple_id::portal::Platform::Ios).unwrap();
        }
        json!({ "archive": archive(&self.folder.0.join("ws"), "iphoneos"), "method": "app-store-connect", "action": action })
    }

    /// The private folders of the app: an extension could look for them too.
    fn staged(&self) -> Vec<std::path::PathBuf> {
        let root = self.folder.0.join("Library/Caches").join(name_long()).join("Xcode Distribution");
        std::fs::read_dir(root).into_iter().flatten().flatten().map(|entry| entry.path()).collect()
    }

    /// The request left no copy behind, and never said where it was.
    fn left_nothing(&self, answer: &str) {
        assert!(!answer.contains("Xcode Distribution"), "{answer}");
        wait_for(|| self.staged().is_empty());
    }

    fn messages(&mut self) -> Vec<String> {
        self.workbench.update(self.cx, |workbench, _| workbench.notifications.model.items.iter().map(|item| item.message.raw.clone()).collect())
    }

    fn progress(&mut self) -> Value {
        let progress = self.workbench.update_in(self.cx, |workbench, window, cx| workbench.execute_command("_rscode.xcode.distributionProgress", Vec::new(), window, cx));
        let Outcome::Ready(Ok(progress)) = progress else { panic!("it answers at once") };
        progress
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

    fn sent(&self) -> (usize, usize) {
        let portal = self.apple.0.lock().unwrap();
        (portal.parts.len(), portal.commits)
    }
}

#[gpui::test]
fn an_export_gets_a_distribution_certificate_and_a_profile_for_each_bundle(cx: &mut TestAppContext) {
    let mut fixture = fixture("export", cx);
    let path = archive(&fixture.folder.0.join("ws"), "iphoneos");
    fixture.apple.0.lock().unwrap().app_ids = [APP, "com.example.app.share", "com.example.app.widget", "com.example.app.watch", "com.example.app.watch.face"].map(str::to_owned).into();
    let answer = fixture.start(DISTRIBUTE, json!({ "archive": path, "method": "app-store-connect", "action": "export" })).unwrap();
    assert_eq!(fixture.answer(None), ["Create a private key and a distribution certificate?", "Create 5 provisioning profiles?"]);
    let answer = done(answer);
    let kept = std::path::PathBuf::from(answer["path"].as_str().unwrap());
    assert!(kept.starts_with(fixture.folder.0.join("Library/Application Support")) && kept.ends_with("App app-store-connect") && kept.join("App.ipa").is_file());
    assert_eq!(fixture.mac.exports.lock().unwrap()[0]["provisioningProfiles"].as_dictionary().unwrap().len(), 5);
    assert_eq!(fixture.progress()["lines"], json!(["Exported App to: …/export"]), "the output names no private folder");
    fixture.left_nothing(&answer.to_string());
}

#[gpui::test]
fn a_failed_export_tells_the_error_and_a_stopped_one_nothing(cx: &mut TestAppContext) {
    let mut fixture = fixture("export-failed", cx);
    let request = fixture.archived("export");
    *fixture.mac.export_error.lock().unwrap() = Some("error: exportArchive No profile fits".into());
    let message = { let answer = fixture.start(DISTRIBUTE, request.clone()).unwrap(); fixture.failed(answer) };
    assert!(message.contains("No profile fits"));
    fixture.left_nothing(&message);
    let mut other = request;
    other["action"] = json!("delete");
    assert!({ let answer = fixture.start(DISTRIBUTE, other).unwrap(); fixture.failed(answer) }.contains("no action"));
}

#[gpui::test]
fn an_upload_is_named_by_its_own_file_and_its_state_follows(cx: &mut TestAppContext) {
    let mut fixture = fixture("upload", cx);
    let request = fixture.archived("upload");
    let answer = fixture.start(DISTRIBUTE, request.clone()).unwrap();
    let detail = fixture.detail();
    for part in ["\"Example App\" (com.example.app)", "Version: 1.2\n", "Build: 7\n", "\"Example Team\"", "\"dev@example.com\"", "signed-in Apple Account"] {
        assert!(detail.contains(part), "{part}: {detail}");
    }
    let file = std::fs::read(fixture.staged()[0].join("export/App.ipa")).unwrap();
    assert_eq!(fixture.answer(None), [UPLOADS]);
    let answer = done(answer);
    assert_eq!(answer, json!({ "done": true, "path": null }));
    assert!(fixture.apple.0.lock().unwrap().parts == file);
    let progress = fixture.progress();
    assert_eq!((fixture.sent().1, &progress["sent"], &progress["total"]), (1, &json!(file.len()), &json!(file.len())));
    fixture.left_nothing(&answer.to_string());
    assert!(fixture.messages()[0].contains("processes"));
    fixture.cx.executor().advance_clock(std::time::Duration::from_secs(21));
    fixture.cx.run_until_parked();
    assert!(fixture.messages()[0].contains("finished") && fixture.messages()[0].contains("it is ready"));

    // The same build again.
    assert!({ let answer = fixture.start(DISTRIBUTE, request).unwrap(); fixture.failed(answer) }.contains("has version 1.2 build 7 already"));
    assert_eq!((fixture.question(), fixture.sent().1), (None, 1));
}

/// Extensions run as the user and can write where the app can, so each of these is possible while the question shows.
#[gpui::test]
fn a_build_that_changes_during_the_question_is_not_sent(cx: &mut TestAppContext) {
    let changes: [(&str, fn(&std::path::Path)); 3] = [
        ("replaced", |build| {
            std::fs::write(build.with_extension("new"), "another build").unwrap();
            std::fs::rename(build.with_extension("new"), build).unwrap();
        }),
        ("written in place", |build| std::fs::write(build, "another build").unwrap()),
        ("a link", |build| {
            std::fs::remove_file(build).unwrap();
            std::os::unix::fs::symlink("/etc/hosts", build).unwrap();
        }),
    ];
    for (name, change) in changes {
        for altool in [false, true] {
            let mut fixture = fixture("swapped", cx);
            fixture.apple.0.lock().unwrap().no_uploads = altool;
            fixture.password.saved.lock().unwrap().insert("dev@example.com".into(), PASSWORD.into());
            let request = fixture.archived("upload");
            let answer = fixture.start(DISTRIBUTE, request).unwrap();
            if altool {
                fixture.press(0);
                assert!(fixture.detail().contains("Way: altool"));
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
            change(&fixture.staged()[0].join("export/App.ipa"));
            fixture.press(0);
            let message = fixture.failed(answer);
            assert!(message.contains("changed after it was read"), "{name}, altool {altool}: {message}");
            assert_eq!((fixture.sent(), fixture.apple.0.lock().unwrap().reservations, fixture.mac.altool.lock().unwrap().len()), ((0, 0), 0, 0), "{name}, altool {altool}");
            fixture.left_nothing(&message);
            fixture.cx.update(|window, _| window.remove_window());
        }
    }
}

/// The archive in the workspace changes after the app took its copy, while the first question shows.
#[gpui::test]
fn an_archive_that_changes_during_the_question_is_exported_as_it_was(cx: &mut TestAppContext) {
    let mut fixture = fixture("archive-swapped", cx);
    let request = fixture.archived("upload");
    // Neither a certificate nor a profile is here, so there are questions before the export.
    fixture.mac.identities.lock().unwrap().clear();
    std::fs::remove_dir_all(&crate::xcode_signing::profile::folders(&fixture.folder.0)[0]).unwrap();
    fixture.apple.0.lock().unwrap().app_ids = [APP, "com.example.app.share", "com.example.app.widget", "com.example.app.watch", "com.example.app.watch.face"].map(str::to_owned).into();
    let answer = fixture.start(DISTRIBUTE, request).unwrap();
    assert!(fixture.question().unwrap().0.contains("distribution certificate"));
    let app = fixture.folder.0.join("ws/App.xcarchive/Products/Applications/App.app/Info.plist");
    let text = std::fs::read_to_string(&app).unwrap();
    std::fs::write(&app, text.replace(">7<", ">666<")).unwrap();
    while !fixture.question().unwrap().0.contains("Upload") {
        fixture.press(0);
    }
    assert!(fixture.detail().contains("Build: 7\n"), "{}", fixture.detail());
    fixture.press(1);
    assert_eq!(done(answer), json!({ "canceled": true }));
    fixture.left_nothing("");
}

/// What the question named is what Apple is asked for, also when the project's file changes meanwhile.
#[gpui::test]
fn entitlements_are_read_once_and_another_account_cannot_take_over(cx: &mut TestAppContext) {
    let mut fixture = fixture("once", cx);
    let file = fixture.folder.0.join("ws/App.entitlements");
    let write = |name: &str| std::fs::write(&file, format!("<?xml version=\"1.0\"?><plist version=\"1.0\"><dict><key>{name}</key><true/></dict></plist>")).unwrap();
    write("com.apple.developer.healthkit");
    let mut request = build();
    request["targets"][0]["entitlements"] = json!(file);
    let answer = fixture.start(PREPARE, request).unwrap();
    write("com.apple.developer.homekit");
    fixture.press(0);
    fixture.press(0);
    assert!(fixture.detail().contains("healthkit") && !fixture.detail().contains("homekit"));
    fixture.press(0);
    let made = fixture.made();
    assert!(made.contains(&"updateService HK421J6T7P".to_owned()) && !made.iter().any(|call| call.contains("homeKit")), "{made:?}");

    // Somebody signs in with another account in another window, before the last question is answered.
    fixture.apple.0.lock().unwrap().email = Some("other@example.com");
    let account = fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.apple_accounts.places()[0].clone());
    account.with_session(|session| session.check()).unwrap();
    fixture.press(0);
    assert!(fixture.detail().contains("Another Apple Account"), "{}", fixture.detail());
    fixture.press(1);
    assert_eq!((done(answer), fixture.made()), (json!({ "canceled": true }), Vec::new()));
}

#[gpui::test]
fn a_no_uploads_nothing(cx: &mut TestAppContext) {
    let mut fixture = fixture("no-upload", cx);
    let request = fixture.archived("upload");
    let answer = fixture.start(DISTRIBUTE, request).unwrap();
    fixture.press(1);
    assert_eq!((done(answer), fixture.sent()), (json!({ "canceled": true }), (0, 0)));
    fixture.left_nothing("");
}

#[gpui::test]
fn a_commit_that_never_left_waits_for_try_again(cx: &mut TestAppContext) {
    let mut fixture = fixture("again", cx);
    fixture.apple.0.lock().unwrap().expires_after_parts = true;
    let request = fixture.archived("upload");
    let answer = fixture.start(DISTRIBUTE, request).unwrap();
    fixture.press(0);
    assert!(fixture.messages()[0].contains("not finished: The session expired."), "{:?}", fixture.messages());
    fixture.workbench.read_with(fixture.cx, |workbench, _| assert!(matches!(workbench.apple_accounts.places()[0].state(), State::Expired(_))));
    // Without a sign-in the build still waits, and is not sent again.
    let sent = fixture.sent();
    fixture.try_again();
    assert!(fixture.messages()[0].contains("not finished"));
    assert!(sent.0 > 0 && sent.1 == 0);
    fixture.workbench.update_in(fixture.cx, |workbench, window, cx| {
        let key = workbench.notifications.model.items[0].key;
        workbench.close_notification(key, window, cx);
    });
    fixture.cx.run_until_parked();
    assert_eq!((done(answer), fixture.sent()), (json!({ "canceled": true }), sent));
}

#[gpui::test]
fn try_again_sends_only_the_commit(cx: &mut TestAppContext) {
    let mut fixture = fixture("commit", cx);
    fixture.apple.0.lock().unwrap().down_after_parts = true;
    let request = fixture.archived("upload");
    let answer = fixture.start(DISTRIBUTE, request).unwrap();
    fixture.press(0);
    assert!(fixture.messages()[0].contains("not finished"));
    let sent = fixture.sent().0;
    fixture.apple.0.lock().unwrap().down_after_parts = false;
    fixture.try_again();
    assert_eq!((done(answer)["done"].clone(), fixture.sent()), (json!(true), (sent, 1)));
}

#[gpui::test]
fn a_commit_without_an_answer_is_looked_up_and_never_repeated(cx: &mut TestAppContext) {
    let mut fixture = fixture("unconfirmed", cx);
    fixture.apple.0.lock().unwrap().breaks_at_commit = true;
    let request = fixture.archived("upload");
    let answer = fixture.start(DISTRIBUTE, request).unwrap();
    fixture.press(0);
    let message = fixture.failed(answer);
    assert!(message.contains("did not confirm") && message.contains("App Store Connect lists the build: it is being processed"), "{message}");
    assert_eq!(fixture.sent().1, 1);
}

#[gpui::test]
fn altool_takes_over_with_an_app_specific_password(cx: &mut TestAppContext) {
    let mut fixture = fixture("altool", cx);
    fixture.apple.0.lock().unwrap().no_uploads = true;
    // The password of another Apple ID does not count.
    fixture.password.saved.lock().unwrap().insert("other@example.com".into(), "zzzz-zzzz-zzzz-zzzz".into());
    let request = fixture.archived("upload");
    let answer = fixture.start(DISTRIBUTE, request.clone()).unwrap();
    fixture.press(0);
    assert!(fixture.detail().contains("Way: altool"));
    fixture.type_password("the real password");
    assert!(fixture.detail().contains("no app-specific password") && fixture.password.saved.lock().unwrap().len() == 1);
    fixture.type_password(PASSWORD);
    assert_eq!(done(answer)["done"], json!(true));
    let calls = fixture.mac.altool.lock().unwrap().clone();
    assert_eq!((calls.len(), calls[0].args[1].as_str(), calls[0].input.as_str()), (1, "--upload-package", "abcd-efgh-ijkl-mnop\n"));
    assert!(!calls[0].args.join(" ").contains(PASSWORD) && !fixture.messages().join(" ").contains(PASSWORD));

    // A saved password still has its question, and one that Apple refuses is forgotten.
    *fixture.mac.altool_error.lock().unwrap() = Some(format!("Unable to authenticate {PASSWORD}"));
    let answer = fixture.start(DISTRIBUTE, request.clone()).unwrap();
    assert_eq!(fixture.answer(None), [UPLOADS, "Upload with an app-specific password?"]);
    let message = fixture.failed(answer);
    assert!(message.contains("Unable to authenticate") && message.contains("the build") && !message.contains(PASSWORD));
    assert!(fixture.password.saved.lock().unwrap().keys().eq(["other@example.com"]));

    *fixture.mac.altool_error.lock().unwrap() = None;
    let mut validate = request;
    validate["action"] = json!("validate");
    let answer = fixture.start(DISTRIBUTE, validate).unwrap();
    fixture.type_password(PASSWORD);
    assert_eq!((done(answer)["done"].clone(), fixture.mac.altool.lock().unwrap().last().unwrap().args[1].clone()), (json!(true), "--validate-app".into()));
    fixture.left_nothing(&message);
}

/// The bytes change and the time of the last change is set back, as a careful attacker would.
fn rewrite(build: &std::path::Path) {
    let time = build.metadata().unwrap().modified().unwrap();
    std::thread::sleep(std::time::Duration::from_millis(5));
    let mut bytes = std::fs::read(build).unwrap();
    bytes[40] ^= 1;
    std::fs::write(build, bytes).unwrap();
    std::fs::File::options().write(true).open(build).unwrap().set_modified(time).unwrap();
}

#[gpui::test]
fn a_build_that_changes_on_its_way_or_before_try_again_is_not_committed(cx: &mut TestAppContext) {
    let mut fixture = fixture("on-its-way", cx);
    let request = fixture.archived("upload");
    let answer = fixture.start(DISTRIBUTE, request.clone()).unwrap();
    let build = fixture.staged()[0].join("export/App.ipa");
    fixture.apple.0.lock().unwrap().meanwhile = Some(Box::new(move || rewrite(&build)));
    fixture.press(0);
    assert!(fixture.failed(answer).contains("changed after it was read"));

    fixture.left_nothing("");
    fixture.apple.0.lock().unwrap().parts.clear();
    fixture.apple.0.lock().unwrap().down_after_parts = true;
    let answer = fixture.start(DISTRIBUTE, request).unwrap();
    fixture.press(0);
    assert!(fixture.messages()[0].contains("not finished"));
    rewrite(&fixture.staged()[0].join("export/App.ipa"));
    fixture.apple.0.lock().unwrap().down_after_parts = false;
    fixture.try_again();
    assert!(fixture.failed(answer).contains("changed after it was read"));
    assert_eq!(fixture.sent().1, 0);
}

#[gpui::test]
fn after_a_sign_out_no_password_is_kept_and_altool_does_not_run(cx: &mut TestAppContext) {
    for saved in [false, true] {
        let mut fixture = fixture("signed-out", cx);
        fixture.apple.0.lock().unwrap().no_uploads = true;
        if saved {
            fixture.password.saved.lock().unwrap().insert("dev@example.com".into(), PASSWORD.into());
        }
        let request = fixture.archived("upload");
        let answer = fixture.start(DISTRIBUTE, request).unwrap();
        fixture.press(0);
        assert!(fixture.detail().contains("Way: altool"));
        let account = fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.apple_accounts.places()[0].clone());
        let _ = account.sign_out(true);
        match saved {
            true => fixture.press(0),
            false => fixture.type_password(PASSWORD),
        }
        assert!(fixture.failed(answer).contains("No Apple Account is signed in"));
        assert_eq!((fixture.password.saved.lock().unwrap().len(), fixture.mac.altool.lock().unwrap().len()), (0, 0), "saved: {saved}");
        fixture.cx.update(|window, _| window.remove_window());
    }
}

#[gpui::test]
fn a_build_that_changes_while_altool_runs_is_told_plainly(cx: &mut TestAppContext) {
    let mut fixture = fixture("altool-change", cx);
    fixture.apple.0.lock().unwrap().no_uploads = true;
    fixture.password.saved.lock().unwrap().insert("dev@example.com".into(), PASSWORD.into());
    *fixture.mac.altool_meets_change.lock().unwrap() = true;
    let request = fixture.archived("upload");
    let answer = fixture.start(DISTRIBUTE, request).unwrap();
    assert_eq!(fixture.answer(None).len(), 2);
    let message = fixture.failed(answer);
    assert!(message.contains("may not be the one you confirmed") && message.contains("App Store Connect"), "{message}");
}

#[gpui::test]
fn a_cancel_ends_altool_and_says_that_the_build_may_be_there(cx: &mut TestAppContext) {
    for (action, before) in [("upload", false), ("validate", false), ("upload", true)] {
        let mut fixture = fixture("altool-cancel", cx);
        fixture.apple.0.lock().unwrap().no_uploads = true;
        fixture.password.saved.lock().unwrap().insert("dev@example.com".into(), PASSWORD.into());
        *fixture.mac.altool_waits.lock().unwrap() = true;
        let request = fixture.archived(action);
        let answer = fixture.start(DISTRIBUTE, request).unwrap();
        if action == "upload" {
            fixture.press(0);
        }
        let kit = fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.xcode_signing.clone());
        // Before the last question is answered, or while altool runs.
        let stopper = (!before).then(|| {
            let (kit, altool) = (kit.clone(), fixture.mac.altool.clone());
            std::thread::spawn(move || {
                wait_for(|| !altool.lock().unwrap().is_empty());
                kit.progress.stop();
            })
        });
        if before {
            kit.progress.stop();
        }
        fixture.press(0);
        stopper.map(|stopper| stopper.join().unwrap());
        fixture.cx.run_until_parked();
        assert_eq!(fixture.mac.altool.lock().unwrap().len(), usize::from(!before));
        if action == "upload" && !before {
            let message = fixture.failed(answer);
            assert!(message.contains("may have arrived already") && message.contains("App Store Connect"), "{message}");
        } else {
            assert_eq!(done(answer), json!({ "canceled": true }));
        }
        fixture.cx.update(|window, _| window.remove_window());
    }
}

/// A file name with line breaks could write a paragraph of ours, and altool gets a password.
#[gpui::test]
fn no_tool_writes_into_a_question_and_none_inherits_its_xcode(cx: &mut TestAppContext) {
    let mut fixture = fixture("tool-words", cx);
    *fixture.mac.copy_error.lock().unwrap() = Some("cp: App\n\nPress Use Xcode's Account to continue: Permission denied".into());
    let request = fixture.archived("validate");
    let answer = fixture.start(DISTRIBUTE, request.clone()).unwrap();
    assert!(fixture.detail().contains("cannot be copied") && !fixture.detail().contains("Press"), "{}", fixture.detail());
    fixture.press(1);
    assert_eq!(done(answer), json!({ "canceled": true }));
    fixture.later();

    fixture.password.saved.lock().unwrap().insert("dev@example.com".into(), PASSWORD.into());
    *fixture.mac.altool_error.lock().unwrap() = Some("Bad\nbuild".into());
    for (chosen, expected) in [(None, crate::xcode_settings::Developer::Selected), (Some("/X.app/Contents/Developer"), crate::xcode_settings::Developer::Folder("/X.app/Contents/Developer".into()))] {
        fixture.workbench.update(fixture.cx, |workbench, _| workbench.xcode_developer_dir = chosen.map(str::to_owned));
        let answer = fixture.start(DISTRIBUTE, request.clone()).unwrap();
        // A saved password is no consent.
        assert_eq!(fixture.answer(None), ["Validate with an app-specific password?"]);
        let message = fixture.failed(answer);
        assert!(message.starts_with("altool says \"Badbuild"), "{message}");
        assert_eq!(fixture.mac.altool.lock().unwrap().last().unwrap().developer, expected);
    }
}

impl Fixture<'_> {
    /// Signs `apple_id` in as well, a member of `team`, before the first account.
    fn joined(&mut self, apple_id: &'static str, team: &'static str, role: &'static str) -> Apple {
        let other = Apple::default();
        {
            let mut portal = other.0.lock().unwrap();
            (portal.email, portal.member) = (Some(apple_id), Some((team, role)));
        }
        let places = vec![AppleAccount::new(Arc::new(other.clone()), Box::new(Memory::of(apple_id)), Arc::new(self.password.clone())), account(&self.apple, &self.password)];
        self.workbench.update(self.cx, |workbench, _| workbench.apple_accounts = AppleAccounts::new(places));
        other
    }
}

#[gpui::test]
fn the_account_in_the_team_signs_and_the_other_makes_nothing(cx: &mut TestAppContext) {
    let mut fixture = fixture("two-accounts", cx);
    let other = fixture.joined("other@example.com", "OTHER12345", "ADMIN");
    let answer = fixture.start(PREPARE, build()).unwrap();
    assert!(!fixture.answer(None).is_empty());
    assert_eq!(done(answer)["team"], json!(TEAM));
    assert!(!fixture.made().is_empty());
    let portal = other.0.lock().unwrap();
    assert_eq!((portal.made.len(), portal.calls), (0, 1), "it was only asked for its teams");
}

/// The profiles are here, so the portal comes into it only to find the account.
#[gpui::test]
fn an_upload_goes_through_the_account_of_its_team(cx: &mut TestAppContext) {
    let mut fixture = fixture("two-uploads", cx);
    let other = fixture.joined("other@example.com", "OTHER12345", "ADMIN");
    let request = fixture.archived("upload");
    let answer = fixture.start(DISTRIBUTE, request).unwrap();
    assert!(fixture.detail().contains("\"dev@example.com\""), "{}", fixture.detail());
    assert_eq!(fixture.answer(None), [UPLOADS]);
    assert_eq!((done(answer)["done"].clone(), fixture.sent().1, other.0.lock().unwrap().commits), (json!(true), 1, 0));
}

#[gpui::test]
fn the_teams_of_all_accounts_are_listed_without_an_apple_id(cx: &mut TestAppContext) {
    let mut fixture = fixture("teams", cx);
    let other = fixture.joined("other@example.com", "OTHER12345", "ADMIN");
    let answer = fixture.start(TEAMS, Value::Null).unwrap();
    let answer = done(answer);
    assert_eq!(answer, json!({ "teams": [{ "id": "OTHER12345", "name": "Example \"Team\"", "kind": "Individual" }, { "id": TEAM, "name": "Example \"Team\"", "kind": "Individual" }], "accounts": 2, "complete": true }));
    let again = fixture.start(TEAMS, Value::Null).unwrap();
    assert_eq!((done(again), other.0.lock().unwrap().calls), (answer, 1), "the list is kept for a moment");
    let places = fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.apple_accounts.clone());
    let _ = places.sign_out(0);
    let after = fixture.start(TEAMS, Value::Null).unwrap();
    assert_eq!(done(after)["teams"], json!([{ "id": TEAM, "name": "Example \"Team\"", "kind": "Individual" }]), "a sign-out counts at once");
}

/// An extension may ask in a loop, also while an account does not answer.
#[gpui::test]
fn the_teams_are_read_once_for_all_who_ask(cx: &mut TestAppContext) {
    let mut fixture = fixture("teams-once", cx);
    let other = fixture.joined("other@example.com", "OTHER12345", "ADMIN");
    let places = fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.apple_accounts.clone());
    let _ = places.places()[0].with_session(|_| Err::<(), _>(Error::SessionExpired));
    let outcomes: Vec<Outcome> = (0..3).map(|_| fixture.workbench.update_in(fixture.cx, |workbench, window, cx| workbench.execute_command(TEAMS, vec![], window, cx))).collect();
    fixture.cx.run_until_parked();
    for outcome in outcomes {
        let Outcome::Pending(answer) = outcome else { panic!("the answer comes later") };
        assert_eq!(done(answer), json!({ "teams": [{ "id": TEAM, "name": "Example \"Team\"", "kind": "Individual" }], "accounts": 2, "complete": false }));
    }
    let again = fixture.start(TEAMS, Value::Null).unwrap();
    assert_eq!(done(again)["complete"], json!(false));
    assert_eq!((fixture.apple.0.lock().unwrap().calls, other.0.lock().unwrap().calls), (1, 0));
}

/// Signed in again as an alias, the account of the upload is at another place.
#[gpui::test]
fn try_again_finds_the_account_where_it_is_now(cx: &mut TestAppContext) {
    let fixture = fixture("moved", cx);
    let moved = AppleAccount::new(Arc::new(fixture.apple.clone()), Box::new(Memory::default()), Arc::new(fixture.password.clone()));
    let vault = Memory::with_session(&["DEVELOPER"]);
    vault.broken.store(true, std::sync::atomic::Ordering::Relaxed);
    let later = AppleAccount::new(Arc::new(fixture.apple.clone()), Box::new(vault.clone()), Arc::new(fixture.password.clone()));
    let first = account(&fixture.apple, &fixture.password);
    first.load().unwrap();
    let places = AppleAccounts::new(vec![first, moved, later]);
    let job = Job { workbench: fixture.workbench.downgrade(), kit: fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.xcode_signing.clone()), accounts: places.clone(), chosen: Mutex::new(Some((places.places()[0].clone(), "dev@example.com".into()))), developer: Developer::Selected, _busy: fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.xcode_signing.begin().unwrap()) };
    let _ = places.places()[0].sign_out(false);
    assert_eq!(job.owner().unwrap().0.state(), State::SignedOut);
    vault.broken.store(false, std::sync::atomic::Ordering::Relaxed);
    places.places()[2].load().unwrap();
    assert!(matches!(job.owner().unwrap().0.state(), State::SignedIn(_)));
}
