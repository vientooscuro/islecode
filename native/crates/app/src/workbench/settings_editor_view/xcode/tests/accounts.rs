use std::sync::atomic::Ordering;

use super::*;
use crate::apple_account::tests::{Apple, Memory, PASSWORD, account};
use crate::apple_account::State;
use crate::apple_account::accounts::AppleAccounts;
use crate::secure_input::GUARDS;

const PAGE: &str = "build/xcode/accounts";
const ISSUER: &str = "57246542-96fe-1a63-e053-0824d011072a";

struct Page<'a> {
    workbench: Entity<Workbench>,
    apple: Arc<Apple>,
    tools: Arc<FakeTools>,
    cx: &'a mut VisualTestContext,
}

impl Page<'_> {
    fn state(&mut self) -> State {
        self.workbench.read_with(self.cx, |workbench, _| workbench.apple_accounts.places()[0].state())
    }

    fn error(&mut self) -> String {
        self.workbench.read_with(self.cx, |workbench, _| workbench.settings_editor.xcode.accounts.error.clone().unwrap_or_default())
    }

    fn text(&mut self, field: AccountField) -> String {
        self.workbench.read_with(self.cx, |workbench, _| workbench.settings_editor.account_input(field).input.value.clone())
    }

    fn focused(&mut self) -> Option<AccountField> {
        self.workbench.update_in(self.cx, |workbench, window, _| workbench.settings_editor.focused_account_field(window))
    }

    fn click(&mut self, selector: &str) {
        click(selector, self.cx);
    }

    fn shows(&mut self, selector: &str) -> bool {
        shown(self.cx, selector).is_some()
    }

    fn keys(&mut self, keys: &str) {
        self.cx.simulate_keystrokes(keys);
        self.cx.run_until_parked();
    }

    fn command(&mut self, command: &str) {
        run(&self.workbench, command, self.cx);
    }

    fn setting(&mut self, key: &str) -> String {
        self.workbench.read_with(self.cx, |workbench, _| workbench.setting(key).as_str().unwrap_or_default().to_owned())
    }

    /// The form filled in, up to the press of Sign In.
    fn type_password(&mut self) {
        self.click("account-sign-in");
        self.cx.simulate_input("dev@example.com");
        self.keys("tab");
        self.cx.simulate_input(PASSWORD);
    }
}

/// The page of `memory`'s account. The settings know the keys of the Xcode extension.
fn page<'a>(folder: &Folder, memory: &Memory, prepare: impl FnOnce(&Apple), cx: &'a mut TestAppContext) -> Page<'a> {
    let (workbench, cx) = window(folder, "islands", cx);
    let extensions = ["islands", "xcode"].map(|name| exthost::scan::scan_extension(&Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../port/extensions").join(name), true).unwrap());
    let registry = config::registry::Registry::with_extensions(&extensions.each_ref().map(|extension| (extension.id.as_str(), &*extension.description)));
    let settings = config::service::Settings::load(registry, folder.0.join("User"), None);
    let (apple, account) = account(memory);
    prepare(&apple);
    let tools = Arc::new(FakeTools::new());
    workbench.update(cx, |workbench, _| {
        *workbench.settings.lock().unwrap() = settings;
        workbench.apple_accounts = AppleAccounts::new(vec![account]);
        let xcode = &mut workbench.settings_editor.xcode;
        (xcode.tools, xcode.home) = (tools.clone(), folder.0.clone());
    });
    set(&workbench, "rscode.design", json!("islands"), cx);
    set(&workbench, "window.dialogStyle", json!("custom"), cx);
    cx.simulate_resize(gpui::size(px(1400.), px(1600.)));
    run(&workbench, "workbench.action.openSettings2", cx);
    workbench.update_in(cx, |workbench, window, cx| workbench.open_settings_page(PAGE, window, cx));
    cx.run_until_parked();
    Page { workbench, apple, tools, cx }
}

#[gpui::test]
fn the_form_signs_in_with_a_code(cx: &mut TestAppContext) {
    let folder = Folder::new("account-sign-in");
    let mut page = page(&folder, &Memory::default(), |_| {}, cx);
    assert!(page.shows("account-card-signed-out") && page.shows("account-add-key"));
    assert!(page.apple.finish().is_empty(), "the page itself asks Apple nothing");
    page.apple.asks_for_code();
    page.type_password();
    page.keys("enter");
    assert_eq!((page.focused(), page.text(AccountField::Password)), (Some(AccountField::Code), String::new()));
    assert!(page.shows("account-card-code") && page.shows("account-text-1") && page.shows("account-call-3"));

    page.cx.simulate_input("12a34");
    assert_eq!(page.text(AccountField::Code), "1234", "digits only");
    page.keys("enter");
    assert_eq!(page.error(), "Enter the 6 digits of the code.");
    page.cx.write_to_clipboard(gpui::ClipboardItem::new_string("Your code: 654 3210".into()));
    page.keys("cmd-a");
    page.command("editor.action.clipboardPasteAction");
    assert_eq!(page.text(AccountField::Code), "654321", "a pasted code without its text");
    page.apple.code_check("trusteddevice", 401);
    page.keys("enter");
    assert_eq!((page.error().as_str(), page.text(AccountField::Code), page.focused()), ("The verification code is incorrect.", String::new(), Some(AccountField::Code)));

    page.apple.sends_code("trusteddevice/securitycode");
    page.click("account-resend");
    assert_eq!(page.error(), "");
    page.apple.sends_code("phone");
    page.click("account-call-3");
    page.cx.simulate_input("123456");
    page.apple.code_check("phone", 204);
    page.apple.session(&["ADMIN"]);
    page.keys("enter");
    assert!(page.shows("account-card-signed-in") && page.shows("account-team-4321") && page.shows("account-create-key"));
    page.apple.finish();
    page.workbench.read_with(page.cx, |workbench, _| {
        assert!(!workbench.profile_storage.lock().unwrap().items().any(|(key, value)| format!("{key}{value}").contains("dev@example.com")), "only the Keychain names the account");
        assert!(workbench.settings_editor.xcode.accounts.form.is_none());
    });
}

#[gpui::test]
fn a_refused_password_is_typed_again(cx: &mut TestAppContext) {
    let folder = Folder::new("account-refused");
    let mut page = page(&folder, &Memory::default(), |_| {}, cx);
    page.click("account-sign-in");
    page.keys("enter");
    assert_eq!((page.error().as_str(), page.focused()), ("Enter your Apple ID.", Some(AccountField::AppleId)));
    page.keys("escape");
    page.apple.password_check(401, json!({ "serviceErrors": [{ "code": "-20101" }] }));
    page.type_password();
    page.click("account-submit");
    assert!(page.error().starts_with("The Apple ID or password is incorrect."));
    assert_eq!((page.text(AccountField::AppleId).as_str(), page.text(AccountField::Password).as_str(), page.focused()), ("dev@example.com", "", Some(AccountField::Password)));
    assert_eq!(page.apple.finish().len(), 4, "one check of the password");
    page.keys("enter");
    assert_eq!((page.error().as_str(), page.apple.finish().len()), ("Enter your password.", 0));
}

/// No undo, clipboard, accessibility tree, input method, log or Debug has the password.
#[gpui::test]
fn the_password_stays_in_its_input(cx: &mut TestAppContext) {
    let folder = Folder::new("account-password");
    let mut page = page(&folder, &Memory::default(), |_| {}, cx);
    let log = folder.0.join("renderer.log");
    page.workbench.update(page.cx, |workbench, _| {
        workbench.register_window_log(log.clone());
        workbench.keybindings.logging = true;
    });
    page.click("account-sign-in");
    page.cx.simulate_input("dev@example.com");
    page.keys("tab");
    let before = std::fs::read_to_string(&log).unwrap();
    assert!(before.contains("key: tab"), "{before}");
    page.cx.simulate_input(PASSWORD);
    assert_eq!(std::fs::read_to_string(&log).unwrap(), before, "the troubleshooting log gets no key of a password");
    page.cx.write_to_clipboard(gpui::ClipboardItem::new_string("before".into()));
    for command in ["editor.action.selectAll", "editor.action.clipboardCopyAction", "editor.action.clipboardCutAction"] {
        page.command(command);
    }
    assert_eq!(page.cx.read_from_clipboard().and_then(|item| item.text()).as_deref(), Some("before"));
    page.command("undo");
    assert_eq!(page.text(AccountField::Password), PASSWORD, "cut and undo change nothing");

    page.cx.simulate_accessibility_activation();
    page.cx.run_until_parked();
    let tree = page.cx.update(|window, _| window.debug_a11y_tree_json()).unwrap();
    assert!(tree.contains("Password") && !tree.contains(PASSWORD));
    page.workbench.update(page.cx, |workbench, _| {
        let id = crate::workbench::input_box_view::InputId::Account(AccountField::Password);
        assert_eq!(workbench.input_text_for_range(id, 0..100, &mut None).unwrap(), "\u{2022}".repeat(PASSWORD.len()));
        assert_eq!(format!("{:?}", workbench.settings_editor.account_input(AccountField::Password).input), "InputBox(secret)");
    });
}

/// The probe of the security review: a contributed rule per letter whose command lets the letter through.
#[gpui::test]
fn no_extension_records_the_password_or_the_code(cx: &mut TestAppContext) {
    let folder = Folder::new("account-spy");
    let mut page = page(&folder, &Memory::default(), |_| {}, cx);
    let calls = crate::workbench::keyboard::tests::spy_on_keys(&page.workbench, page.cx);
    page.click("account-sign-in");
    page.cx.simulate_input("dev@example.com");
    page.keys("tab");
    assert!(!calls.borrow().is_empty(), "the spy hears an input that is no secret");
    calls.borrow_mut().clear();
    page.cx.simulate_input(PASSWORD);
    page.keys("x backspace left right");
    crate::workbench::keyboard::tests::press_shift_twice(&page.workbench, page.cx);
    assert_eq!(page.text(AccountField::Password), PASSWORD, "every key arrives, the space too");
    page.keys("cmd-a");
    page.cx.write_to_clipboard(gpui::ClipboardItem::new_string(PASSWORD.into()));
    page.keys("cmd-v cmd-s cmd-k");
    assert_eq!(page.text(AccountField::Password), PASSWORD);
    page.apple.asks_for_code();
    page.keys("enter");
    page.cx.simulate_input("123456");
    assert_eq!(page.text(AccountField::Code), "123456");
    page.keys("escape");
    assert!(page.shows("account-card-signed-out"));
    assert!(calls.borrow().is_empty(), "{:?}", calls.borrow());
}

#[gpui::test]
fn escape_wipes_the_form_and_leaves_the_dialog(cx: &mut TestAppContext) {
    let folder = Folder::new("account-escape");
    let mut page = page(&folder, &Memory::default(), |_| {}, cx);
    page.type_password();
    page.keys("escape");
    assert_eq!((page.text(AccountField::AppleId), page.text(AccountField::Password)), (String::new(), String::new()));
    assert!(page.shows("account-card-signed-out"));
    assert!(page.workbench.read_with(page.cx, |workbench, _| workbench.settings_editor.open));
    page.command("undo");
    assert_eq!(page.text(AccountField::AppleId), "");

    // Another page wipes it too, and ends the sign-in that waits for a code.
    page.apple.asks_for_code();
    page.type_password();
    page.keys("enter");
    assert!(matches!(page.state(), State::NeedsCode(_)));
    page.click("settings-toc-build/xcode/locations");
    assert_eq!(page.state(), State::SignedOut);
    page.click("settings-page-back");
    assert!(page.shows("account-card-signed-out"));
}

#[gpui::test]
fn secure_input_lasts_as_long_as_the_password_has_the_keyboard(cx: &mut TestAppContext) {
    let folder = Folder::new("account-secure");
    let mut page = page(&folder, &Memory::default(), |_| {}, cx);
    page.cx.update(|window, _| window.activate_window());
    page.cx.run_until_parked();
    page.click("account-sign-in");
    assert_eq!(GUARDS.get(), 0, "the Apple ID is no secret");
    page.keys("tab");
    assert_eq!(GUARDS.get(), 1);
    page.keys("shift-tab");
    assert_eq!(GUARDS.get(), 0);
    page.keys("tab");
    page.cx.deactivate_window();
    page.cx.run_until_parked();
    assert_eq!(GUARDS.get(), 0, "another app has the keyboard");
    page.cx.update(|window, _| window.activate_window());
    page.cx.run_until_parked();
    assert_eq!(GUARDS.get(), 1);
    page.keys("escape");
    assert_eq!(GUARDS.get(), 0);
    page.type_password();
    assert_eq!(GUARDS.get(), 1);
    run(&page.workbench, "workbench.action.closeModalEditor", page.cx);
    assert_eq!(GUARDS.get(), 0);
    assert_eq!(page.text(AccountField::Password), "");
}

#[gpui::test]
fn the_account_switches_its_team_and_signs_out(cx: &mut TestAppContext) {
    let folder = Folder::new("account-teams");
    let memory = Memory::with_session(&["DEVELOPER"]);
    let mut page = page(&folder, &memory, |apple| apple.session(&["DEVELOPER"]), cx);
    assert!(page.shows("account-card-signed-in"));
    assert!(page.shows("account-create-key-disabled") && !page.shows("account-create-key"), "a Developer creates no keys");
    page.apple.finish();
    page.apple.answer("POST https://appstoreconnect.apple.com/olympus/v1/session", 200, json!({}), &[]);
    let other = json!({ "provider": { "providerId": 99, "name": "Other Team" }, "availableProviders": [{ "providerId": 4321, "name": "Example Team" }], "roles": ["ACCOUNT_HOLDER"] });
    page.apple.answer("GET https://appstoreconnect.apple.com/olympus/v1/session", 200, other, &[]);
    page.click("account-team-99");
    assert!(matches!(page.state(), State::SignedIn(account) if account.teams.iter().any(|team| team.id == 99 && team.selected)));
    assert!(page.shows("account-create-key"));

    page.click("account-sign-out");
    answer(&page.workbench, "Sign out of dev@example.com?", 1, page.cx);
    assert!(page.shows("account-card-signed-in"));
    page.click("account-sign-out");
    answer(&page.workbench, "Sign out of dev@example.com?", 0, page.cx);
    assert!(page.shows("account-card-signed-out") && memory.saved.lock().unwrap().is_none());
    assert_eq!(page.error(), "", "Apple was not reached, and the account is gone all the same");
}

#[gpui::test]
fn an_expired_session_signs_in_again(cx: &mut TestAppContext) {
    let folder = Folder::new("account-expired");
    let mut page = page(&folder, &Memory::with_session(&[]), |apple| apple.session_refused(), cx);
    assert!(page.shows("account-expired") && page.shows("account-sign-out"));
    page.click("account-sign-in");
    assert_eq!((page.text(AccountField::AppleId).as_str(), page.focused()), ("dev@example.com", Some(AccountField::Password)));
    page.cx.simulate_input(PASSWORD);
    page.apple.password_check(200, json!({}));
    page.apple.session(&[]);
    page.keys("enter");
    assert!(page.shows("account-card-signed-in"));
}

#[gpui::test]
fn a_silent_keychain_can_be_asked_again(cx: &mut TestAppContext) {
    let folder = Folder::new("account-keychain");
    let memory = Memory::with_session(&[]);
    memory.broken.store(true, Ordering::Relaxed);
    let mut page = page(&folder, &memory, |apple| apple.session(&[]), cx);
    assert_eq!(page.error(), "The Keychain refused the session: locked");
    memory.broken.store(false, Ordering::Relaxed);
    page.click("account-retry");
    assert!(page.shows("account-card-signed-in"));
}

const KEYS: &str = "https://appstoreconnect.apple.com/iris/v1/apiKeys";

/// The answer to a creation and the one download. The key is the head of a P-256 key and zeros.
fn new_key(apple: &Apple, download: u16) {
    use base64::Engine;
    let mut der = vec![0x30, 0x41, 0x02, 0x01, 0x00, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07];
    der.extend([0; 40]);
    let pem = format!("-----BEGIN PRIVATE KEY-----\n{}\n-----END PRIVATE KEY-----", base64::prelude::BASE64_STANDARD.encode(der));
    apple.session(&["ADMIN"]);
    apple.answer(&format!("POST {KEYS}"), 201, json!({ "data": { "type": "apiKeys", "id": "2X9R4HXF34" } }), &[]);
    apple.answer(&format!("GET {KEYS}/2X9R4HXF34?fields%5BapiKeys%5D=privateKey"), download, json!({ "data": { "id": "2X9R4HXF34", "attributes": { "privateKey": pem } } }), &[]);
}

#[gpui::test]
fn a_created_key_is_saved_for_the_builds(cx: &mut TestAppContext) {
    use std::os::unix::fs::PermissionsExt;
    let folder = Folder::new("account-create-key");
    let mut page = page(&folder, &Memory::with_session(&["ADMIN"]), |apple| apple.session(&["ADMIN"]), cx);
    let question = "Create the API key \"RSCode CI\" in the team Example Team?";
    page.click("account-create-key");
    page.keys("cmd-a");
    page.cx.simulate_input("RSCode CI");
    page.click("account-role-app-manager");
    page.apple.finish();
    page.click("account-submit");
    let detail = page.workbench.read_with(page.cx, |workbench, _| workbench.dialog_texts().unwrap().1);
    assert!(detail.starts_with("Apple Account: dev@example.com\n\nThe role of the key is App Manager."), "{detail}");
    answer(&page.workbench, question, 1, page.cx);
    assert!(page.apple.finish().is_empty(), "Cancel creates nothing");
    new_key(&page.apple, 200);
    page.click("account-submit");
    answer(&page.workbench, question, 0, page.cx);
    let path = folder.0.join(".appstoreconnect/private_keys/AuthKey_2X9R4HXF34.p8");
    assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
    assert_eq!(page.setting("rscode.xcode.distribution.apiKeyPath"), path.to_string_lossy());
    assert_eq!((page.setting("rscode.xcode.distribution.apiKeyId"), page.setting("rscode.xcode.distribution.apiKeyIssuerId")), ("2X9R4HXF34".into(), "12345678-1234-1234-1234-123456789012".into()));
    assert!(!page.shows("account-key-name"), "the form closed");

    page.click("account-remove-key");
    assert_eq!(page.setting("rscode.xcode.distribution.apiKeyId"), "");
    assert!(path.exists(), "the file stays");
}

#[gpui::test]
fn a_lost_key_is_named(cx: &mut TestAppContext) {
    let folder = Folder::new("account-lost-key");
    let mut page = page(&folder, &Memory::with_session(&["ADMIN"]), |apple| apple.session(&["ADMIN"]), cx);
    page.click("account-create-key");
    new_key(&page.apple, 500);
    page.click("account-submit");
    answer(&page.workbench, &format!("Create the API key \"{}\" in the team Example Team?", config::product::name_long()), 0, page.cx);
    assert!(page.error().contains("2X9R4HXF34"), "{}", page.error());
    assert_eq!(page.setting("rscode.xcode.distribution.apiKeyId"), "");
}

#[gpui::test]
fn a_key_file_is_checked_with_apple_before_it_counts(cx: &mut TestAppContext) {
    let folder = Folder::new("account-add-key");
    let mut page = page(&folder, &Memory::default(), |_| {}, cx);
    let choose = |page: &mut Page| {
        page.click("account-add-key");
        page.cx.simulate_path_prompt_response(|options| {
            assert!(options.files && !options.directories && !options.multiple);
            Some(vec!["/keys/AuthKey_ABC123DEF4.p8".into()])
        });
        page.cx.run_until_parked();
    };
    choose(&mut page);
    assert_eq!((page.text(AccountField::KeyId).as_str(), page.focused()), ("ABC123DEF4", Some(AccountField::IssuerId)));
    page.cx.simulate_input("not an issuer");
    page.keys("enter");
    assert!(page.error().starts_with("The issuer ID looks like") && changes(&page.tools).is_empty());
    page.keys("cmd-a");
    page.cx.simulate_input(ISSUER);
    let verify = format!("xcrun altool --list-providers --api-key ABC123DEF4 --api-issuer {ISSUER} --p8-file-path /keys/AuthKey_ABC123DEF4.p8");
    page.tools.answer(&verify, Err("2026 altool[1] log\n*** Error: Authentication credentials are missing or invalid."));
    page.keys("enter");
    assert_eq!((changes(&page.tools), page.setting("rscode.xcode.distribution.apiKeyId")), (vec![verify.clone()], String::new()));
    assert!(page.error().starts_with("Apple did not accept this key: "), "{}", page.error());
    page.tools.answer(&verify, Ok("ProviderName ProviderShortname"));
    page.keys("enter");
    assert_eq!(changes(&page.tools), [verify]);
    assert_eq!(page.setting("rscode.xcode.distribution.apiKeyPath"), "/keys/AuthKey_ABC123DEF4.p8");
    assert!(page.shows("account-remove-key") && !page.shows("account-key-missing"));
    set(&page.workbench, "rscode.xcode.distribution.apiKeyIssuerId", json!(""), page.cx);
    assert!(page.shows("account-key-missing"), "an incomplete key says what it lacks");
    choose(&mut page);
    page.keys("escape");
    assert_eq!(page.setting("rscode.xcode.distribution.apiKeyId"), "ABC123DEF4", "Escape keeps the old one");
}

#[gpui::test]
fn a_second_account_is_added_chosen_and_signed_out(cx: &mut TestAppContext) {
    let folder = Folder::new("account-second");
    let mut page = page(&folder, &Memory::of("first@example.com"), |_| {}, cx);
    let (second, place) = account(&Memory::default());
    let places = page.workbench.update(page.cx, |workbench, cx| {
        let accounts = AppleAccounts::new(vec![workbench.apple_accounts.places()[0].clone(), place]);
        workbench.apple_accounts = accounts.clone();
        workbench.load_apple_accounts(cx);
        accounts
    });
    page.cx.run_until_parked();
    assert!(page.shows("account-card-signed-in") && !page.shows("account-card-list"), "one account needs no list");
    page.click("account-add");
    assert!(page.shows("account-card-sign-in") && !page.shows("account-card-signed-in"));
    page.keys("escape");
    assert!(page.shows("account-card-signed-in"), "back at the first account");

    page.click("account-add");
    page.cx.simulate_input("first@example.com");
    page.keys("tab");
    page.cx.simulate_input(PASSWORD);
    page.keys("enter");
    assert_eq!((page.error().as_str(), second.finish().len()), ("This Apple Account is signed in already.", 0));
    page.keys("cmd-a");
    page.cx.simulate_input("dev@example.com");
    second.asks_for_code();
    page.keys("enter");
    assert!(page.shows("account-card-code") && !page.shows("account-card-list"));
    page.cx.simulate_input("123456");
    second.code_check("trusteddevice", 204);
    second.session(&["ADMIN"]);
    page.keys("enter");
    assert!(page.shows("account-card-list") && page.shows("account-create-key") && !page.shows("account-add"), "both show, and no place is left");
    assert_eq!(places.known().count(), 2);

    page.click("account-0");
    assert!(!page.shows("account-create-key"), "the first is a Developer");
    page.click("account-1");
    page.click("account-sign-out");
    answer(&page.workbench, "Sign out of dev@example.com?", 0, page.cx);
    assert_eq!(places.known().map(|(_, account, _)| account.email.clone()).collect::<Vec<_>>(), ["first@example.com"]);
    assert!(page.shows("account-card-signed-in") && !page.shows("account-card-list") && page.shows("account-add"));
}

/// Both windows press Add Account and get the same place. The other one is faster.
#[gpui::test]
fn another_window_takes_the_free_place_first(cx: &mut TestAppContext) {
    let folder = Folder::new("account-race");
    let mut page = page(&folder, &Memory::of("first@example.com"), |_| {}, cx);
    let (second, place) = account(&Memory::default());
    let (third, last) = account(&Memory::default());
    let places = page.workbench.update(page.cx, |workbench, cx| {
        let accounts = AppleAccounts::new(vec![workbench.apple_accounts.places()[0].clone(), place, last]);
        workbench.apple_accounts = accounts.clone();
        workbench.load_apple_accounts(cx);
        accounts
    });
    page.cx.run_until_parked();
    page.click("account-add");
    second.asks_for_code();
    places.sign_in(1, "other@example.com", apple_id::Secret::new(PASSWORD.into())).unwrap();
    page.cx.run_until_parked();
    assert!(page.shows("account-card-sign-in") && !page.shows("account-card-code"), "the code of the other window is not asked for here");
    page.keys("escape");
    assert!(matches!(places.places()[1].state(), State::NeedsCode(_)), "and Escape ends nothing there");

    page.click("account-add");
    third.password_check(200, json!({}));
    third.session(&["ADMIN"]);
    page.cx.simulate_input("dev@example.com");
    page.keys("tab");
    page.cx.simulate_input(PASSWORD);
    page.keys("enter");
    assert!(matches!(places.places()[2].state(), State::SignedIn(_)) && page.shows("account-card-signed-in"));
}

/// Both accounts are in the team, and the one of the question signs out in another window.
#[gpui::test]
fn a_key_is_made_by_the_account_of_the_question_or_not_at_all(cx: &mut TestAppContext) {
    let folder = Folder::new("account-key-owner");
    let mut page = page(&folder, &Memory::with_session(&["ADMIN"]), |apple| apple.session(&["ADMIN"]), cx);
    let other = Memory::with_session(&["ADMIN"]);
    let renamed = other.saved.lock().unwrap().as_ref().unwrap().replace("dev@", "other@");
    *other.saved.lock().unwrap() = Some(renamed);
    let (second, place) = account(&other);
    let places = page.workbench.update(page.cx, |workbench, cx| {
        let accounts = AppleAccounts::new(vec![workbench.apple_accounts.places()[0].clone(), place]);
        workbench.apple_accounts = accounts.clone();
        accounts.load().unwrap();
        cx.notify();
        accounts
    });
    page.cx.run_until_parked();
    page.click("account-create-key");
    page.click("account-submit");
    let _ = places.sign_out(0);
    page.cx.run_until_parked();
    answer(&page.workbench, &format!("Create the API key \"{}\" in the team Example Team?", config::product::name_long()), 0, page.cx);
    assert_eq!((page.error().as_str(), second.finish().len()), ("No Apple Account is signed in.", 0));
}
