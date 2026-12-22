//! Signing over a portal and a Keychain in memory: which questions come, what each answer makes, and what goes back.

use std::sync::Arc;

use config::registry::Registry;
use config::service::{Settings, Target};
use config::workspace::Workspace;
use futures::FutureExt;
use gpui::{Entity, TestAppContext, VisualTestContext};

use super::*;
use crate::apple_account::State;
use crate::apple_account::tests::Passwords;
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
        workbench.apple_account = account(&apple, &password);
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

fn failed(answer: Answer) -> String {
    answer.now_or_never().expect("the command ended").unwrap().unwrap_err()["message"].as_str().unwrap().to_owned()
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
    let message = failed(fixture.start(DISTRIBUTE, request.clone()).unwrap());
    assert!(message.contains("No profile fits"));
    fixture.left_nothing(&message);
    let mut other = request;
    other["action"] = json!("delete");
    assert!(failed(fixture.start(DISTRIBUTE, other).unwrap()).contains("no action"));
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
    assert!(failed(fixture.start(DISTRIBUTE, request).unwrap()).contains("has version 1.2 build 7 already"));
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
            let message = failed(answer);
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
    fixture.mac.identities.lock().unwrap().clear();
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
    let account = fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.apple_account.clone());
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
    fixture.workbench.read_with(fixture.cx, |workbench, _| assert!(matches!(workbench.apple_account.state(), State::Expired(_))));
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
    let message = failed(answer);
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
    let message = failed(answer);
    assert!(message.contains("Unable to authenticate") && message.contains("the build") && !message.contains(PASSWORD));
    assert!(fixture.password.saved.lock().unwrap().is_empty());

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
    assert!(failed(answer).contains("changed after it was read"));

    fixture.left_nothing("");
    fixture.apple.0.lock().unwrap().parts.clear();
    fixture.apple.0.lock().unwrap().down_after_parts = true;
    let answer = fixture.start(DISTRIBUTE, request).unwrap();
    fixture.press(0);
    assert!(fixture.messages()[0].contains("not finished"));
    rewrite(&fixture.staged()[0].join("export/App.ipa"));
    fixture.apple.0.lock().unwrap().down_after_parts = false;
    fixture.try_again();
    assert!(failed(answer).contains("changed after it was read"));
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
        let account = fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.apple_account.clone());
        let _ = account.sign_out();
        match saved {
            true => fixture.press(0),
            false => fixture.type_password(PASSWORD),
        }
        assert!(failed(answer).contains("No Apple Account is signed in"));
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
    let message = failed(answer);
    assert!(message.contains("may not be the one you confirmed") && message.contains("App Store Connect"), "{message}");
}
