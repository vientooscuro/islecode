//! Signing over a portal and a Keychain in memory: which questions come, what each answer makes, and what goes back.

use std::sync::Arc;

use config::registry::Registry;
use config::service::{Settings, Target};
use config::workspace::Workspace;
use futures::FutureExt;
use gpui::{Entity, TestAppContext, VisualTestContext};

use super::*;
use crate::workbench::part_grid::tests::{open, stores};
use crate::xcode_signing::tests::{APP, Apple, Folder, Mac, TEAM, UDID, account, build, device, own, uuid};

struct Fixture<'a> {
    folder: Folder,
    apple: Apple,
    mac: Mac,
    workbench: Entity<Workbench>,
    cx: &'a mut VisualTestContext,
}

fn fixture<'a>(name: &str, cx: &'a mut TestAppContext) -> Fixture<'a> {
    let folder = Folder::new(name);
    let (apple, mac) = (Apple::default(), Mac::default());
    let (workbench, cx) = open(Some(folder.0.join("ws")), &stores(), cx);
    workbench.update(cx, |workbench, _| {
        let mut settings = Settings::load(Registry::with_extensions(&[]), folder.0.join("User"), Some(Workspace::folder(folder.0.join("ws"))));
        settings.update_value("window.dialogStyle", Some(&json!("custom")), Target::User, None, &[]).unwrap();
        *workbench.settings.lock().unwrap() = settings;
        workbench.apple_account = account(&apple);
        workbench.xcode_signing = Kit::new(Arc::new(mac.clone()), Arc::new(mac.clone()), folder.0.clone());
    });
    Fixture { folder, apple, mac, workbench, cx }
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
