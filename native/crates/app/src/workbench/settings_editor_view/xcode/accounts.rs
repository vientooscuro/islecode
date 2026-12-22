//! The Apple Accounts page: the sign-in with its code, the account with its teams, and the API key of App Store Connect.
//! `apple_account` holds the session. The password is in its input until it is sent, and nowhere else.

use std::path::Path;

use apple_id::{Account, CodeTarget, Delivery, KeyRole, Secret};
use gpui::{FocusHandle, Keystroke, Subscription};

use super::super::super::input_box_view::{InputId, InputLook, InputView};
use super::super::SettingsEditor;
use super::*;
use crate::apple_account::{AppleAccount, CodeRequest, Failure, State};
use crate::input_box::InputBox;
use config::product::name_long as product_name;
use crate::secure_input::SecureInput;
use crate::xcode_settings::accounts::{ApiKeyFile, ISSUER_ID, KEY_ID, KEY_PATH, is_issuer_id, is_key_id, key_folder, key_id_of, may_create_keys, role_label, write_key};

/// No icon of the app is Apple's logo, which is a trademark.
const LOGO: &str = "account";
const LABEL_WIDTH: f32 = 90.;
/// Only for the signed-out page: Apple opens no session of App Store Connect for such a team.
const PERSONAL_TEAM: &str = "A personal team without the paid Apple Developer Program cannot sign here. Xcode signs for it.";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::workbench) enum AccountField {
    AppleId,
    Password,
    Code,
    KeyName,
    KeyId,
    IssuerId,
}

impl AccountField {
    pub(in crate::workbench) const ALL: [AccountField; 6] = [AccountField::AppleId, AccountField::Password, AccountField::Code, AccountField::KeyName, AccountField::KeyId, AccountField::IssuerId];

    fn label(self) -> &'static str {
        match self {
            AccountField::AppleId => "Apple ID",
            AccountField::Password => "Password",
            AccountField::Code => "Verification Code",
            AccountField::KeyName => "Name",
            AccountField::KeyId => "Key ID",
            AccountField::IssuerId => "Issuer ID",
        }
    }

    fn selector(self) -> &'static str {
        match self {
            AccountField::AppleId => "account-apple-id",
            AccountField::Password => "account-password",
            AccountField::Code => "account-code",
            AccountField::KeyName => "account-key-name",
            AccountField::KeyId => "account-key-id",
            AccountField::IssuerId => "account-issuer-id",
        }
    }
}

pub(in crate::workbench) struct AccountInput {
    pub(in crate::workbench) input: InputBox,
    pub(in crate::workbench) view: InputView,
    pub(in crate::workbench) focus: FocusHandle,
}

/// What the page's buttons do.
#[derive(Clone, Debug, PartialEq)]
pub(in crate::workbench) enum Press {
    Retry,
    /// Shows the account at this place.
    Account(usize),
    AddAccount,
    SignIn,
    /// The open form's own button.
    Submit,
    Cancel,
    ResendCode,
    SendCode(CodeTarget),
    Team(i64),
    CreateKey,
    Role(KeyRole),
    SignOut,
    AddKey,
    RemoveKey,
}

impl Press {
    pub(super) fn selector(&self) -> String {
        match self {
            Press::Retry => "account-retry".into(),
            Press::Account(index) => format!("account-{index}"),
            Press::AddAccount => "account-add".into(),
            Press::SignIn => "account-sign-in".into(),
            Press::Submit => "account-submit".into(),
            Press::Cancel => "account-cancel".into(),
            Press::ResendCode => "account-resend".into(),
            Press::SendCode(CodeTarget::Phone { id, delivery: Delivery::Text }) => format!("account-text-{id}"),
            Press::SendCode(CodeTarget::Phone { id, delivery: Delivery::Call }) => format!("account-call-{id}"),
            Press::SendCode(CodeTarget::TrustedDevices) => "account-devices".into(),
            Press::Team(id) => format!("account-team-{id}"),
            Press::CreateKey => "account-create-key".into(),
            Press::Role(KeyRole::Developer) => "account-role-developer".into(),
            Press::Role(KeyRole::AppManager) => "account-role-app-manager".into(),
            Press::SignOut => "account-sign-out".into(),
            Press::AddKey => "account-add-key".into(),
            Press::RemoveKey => "account-remove-key".into(),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub(super) enum Form {
    SignIn,
    CreateKey,
    /// Of the key at this path.
    AddKey(PathBuf),
}

pub(super) struct AccountPage {
    inputs: [AccountInput; 6],
    pub(super) form: Option<Form>,
    /// The place of the account whose cards show, and the one to go back to when an added one is canceled.
    current: usize,
    previous: Option<usize>,
    role: KeyRole,
    /// What runs now. The page starts nothing else meanwhile.
    busy: Option<&'static str>,
    /// Under the form, or on the card without one.
    pub(super) error: Option<String>,
    /// Rises when a form closes: an answer for an older one is not shown.
    round: u64,
    /// The account whose sign-in this window started and has to end with the form.
    signing_in: Option<AppleAccount>,
    /// While the password has the keyboard.
    secure: Option<SecureInput>,
    subscriptions: Vec<Subscription>,
    /// Draws the page after a change in any window.
    changes: Option<Task<()>>,
}

impl AccountPage {
    pub(super) fn new(cx: &mut gpui::App) -> Self {
        let input = |input: InputBox| AccountInput { input, view: InputView::default(), focus: cx.focus_handle() };
        AccountPage {
            inputs: AccountField::ALL.map(|field| input(if field == AccountField::Password { InputBox::secret() } else { InputBox::default() })),
            form: None,
            current: 0,
            previous: None,
            role: KeyRole::Developer,
            busy: None,
            error: None,
            round: 0,
            signing_in: None,
            secure: None,
            subscriptions: Vec::new(),
            changes: None,
        }
    }

    fn input(&mut self, field: AccountField) -> &mut InputBox {
        &mut self.inputs[field as usize].input
    }

    fn text(&self, field: AccountField) -> &str {
        self.inputs[field as usize].input.value.trim()
    }

    /// Wipes the form and ends a sign-in it started.
    fn close(&mut self) {
        for field in &mut self.inputs {
            field.input.wipe();
            // With its undo.
            field.input = if field.input.is_secret() { InputBox::secret() } else { InputBox::default() };
            field.view.reset();
        }
        self.form = None;
        if let Some(previous) = self.previous.take() {
            self.current = previous;
        }
        self.busy = None;
        self.error = None;
        self.round += 1;
        self.secure = None;
        self.subscriptions.clear();
        if let Some(account) = self.signing_in.take() {
            account.cancel_sign_in();
        }
    }
}

/// The window closed with the form open.
impl Drop for AccountPage {
    fn drop(&mut self) {
        self.close();
    }
}

impl SettingsEditor {
    pub(in crate::workbench) fn account_input(&self, field: AccountField) -> &AccountInput {
        &self.xcode.accounts.inputs[field as usize]
    }

    pub(in crate::workbench) fn account_input_mut(&mut self, field: AccountField) -> &mut AccountInput {
        &mut self.xcode.accounts.inputs[field as usize]
    }

    pub(in crate::workbench) fn focused_account_field(&self, window: &Window) -> Option<AccountField> {
        AccountField::ALL.into_iter().find(|&field| self.account_input(field).focus.is_focused(window))
    }
}

impl Workbench {
    /// The Apple Accounts page, from anywhere.
    pub(in crate::workbench) fn open_apple_accounts(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.open_settings_editor(None, None, window, cx);
        // Only that design has the page.
        if self.islands_design() {
            self.open_settings_page("build/xcode/accounts", window, cx);
        }
    }

    /// The place whose cards show: the selected one while it has something to show, else the first account.
    fn account_place(&self) -> usize {
        let page = &self.settings_editor.xcode.accounts;
        let shows = matches!(self.apple_accounts.places()[page.current].state(), State::SignedIn(_) | State::Expired(_) | State::NeedsCode(_));
        if shows || page.form == Some(Form::SignIn) {
            return page.current;
        }
        self.apple_accounts.known().next().map_or(page.current, |(index, ..)| index)
    }

    fn shown_account(&self) -> AppleAccount {
        self.apple_accounts.places()[self.account_place()].clone()
    }

    /// The state for the cards. A form that has not signed in yet shows no code of another window at the same place.
    fn account_state(&self) -> State {
        let page = &self.settings_editor.xcode.accounts;
        match self.shown_account().state() {
            State::NeedsCode(_) if page.form == Some(Form::SignIn) && page.signing_in.is_none() => State::SignedOut,
            state => state,
        }
    }

    pub(super) fn load_apple_accounts(&mut self, cx: &mut Context<Self>) {
        let accounts = self.apple_accounts.clone();
        let page = &mut self.settings_editor.xcode.accounts;
        page.error = None;
        if page.changes.is_none() {
            let mut changes = futures::stream::select_all(accounts.places().iter().map(AppleAccount::changes));
            page.changes = Some(cx.spawn(async move |workbench, cx| {
                while changes.next().await.is_some() {
                    if workbench.update(cx, |_, cx| cx.notify()).is_err() {
                        return;
                    }
                }
            }));
        }
        let loaded = cx.background_executor().spawn({
            let accounts = accounts.clone();
            async move { accounts.load() }
        });
        let round = page.round;
        cx.spawn(async move |workbench, cx| {
            let loaded = loaded.await;
            let checks: Vec<_> = accounts.known().filter(|(.., expired)| !expired).map(|(index, ..)| accounts.places()[index].run(cx.background_executor(), |session| session.check())).collect();
            let checked = futures::future::join_all(checks).await;
            let _ = workbench.update(cx, |workbench, cx| {
                cx.notify();
                let page = &mut workbench.settings_editor.xcode.accounts;
                // The card shows an expired session, and somebody signing out meanwhile is no failure.
                let known = |failure: &Failure| matches!(failure, Failure::SignedOut | Failure::Apple(apple_id::Error::SessionExpired));
                if let Some(failure) = std::iter::once(loaded).chain(checked).filter_map(Result::err).find(|failure| !known(failure)) && page.round == round {
                    page.error = Some(failure.to_string());
                }
            });
        })
        .detach();
    }

    pub(super) fn close_account_form(&mut self) {
        self.settings_editor.xcode.accounts.close();
    }

    fn open_account_form(&mut self, form: Form, texts: [(AccountField, String); 1], field: AccountField, window: &mut Window, cx: &mut Context<Self>) {
        self.close_account_form();
        let password = self.settings_editor.account_input(AccountField::Password).focus.clone();
        let subscriptions = vec![
            cx.observe_window_activation(window, |workbench, window, _| workbench.update_secure_input(window)),
            cx.on_focus(&password, window, |workbench, window, _| workbench.update_secure_input(window)),
            cx.on_blur(&password, window, |workbench, window, _| workbench.update_secure_input(window)),
        ];
        let page = &mut self.settings_editor.xcode.accounts;
        page.form = Some(form);
        page.role = KeyRole::Developer;
        page.subscriptions = subscriptions;
        for (field, text) in texts {
            page.input(field).set_value(text);
        }
        self.focus_account_field(field, window, cx);
    }

    /// On exactly while the password has the keyboard of the active window.
    fn update_secure_input(&mut self, window: &Window) {
        let wanted = window.is_window_active() && self.settings_editor.account_input(AccountField::Password).focus.is_focused(window) && self.settings_editor.xcode.accounts.form == Some(Form::SignIn);
        let secure = &mut self.settings_editor.xcode.accounts.secure;
        match wanted {
            true => drop(secure.get_or_insert_with(SecureInput::new)),
            false => *secure = None,
        }
    }

    fn focus_account_field(&mut self, field: AccountField, window: &mut Window, cx: &mut Context<Self>) {
        let input = self.settings_editor.account_input_mut(field);
        input.input.select_all();
        window.focus(&input.focus.clone(), cx);
        self.blink_caret(InputId::Account(field), window, cx);
        cx.notify();
    }

    pub(in crate::workbench) fn edit_account_field(&mut self, field: AccountField, edit: impl FnOnce(&mut InputBox), cx: &mut Context<Self>) {
        let length = match self.account_state() {
            State::NeedsCode(request) => request.length,
            _ => usize::MAX,
        };
        let input = &mut self.settings_editor.account_input_mut(field).input;
        edit(input);
        if field == AccountField::Code && (input.len() > length || !input.value.bytes().all(|byte| byte.is_ascii_digit())) {
            // A pasted code can have spaces or a text around it.
            input.set_value(input.value.chars().filter(char::is_ascii_digit).take(length).collect());
        }
        cx.notify();
    }

    /// The fields that show, in their order.
    fn account_fields(&self) -> &'static [AccountField] {
        match (&self.settings_editor.xcode.accounts.form, self.account_state()) {
            _ if self.settings_editor.xcode.shown != Some(XcodePage::Accounts) => &[],
            (Some(Form::SignIn) | None, State::NeedsCode(_)) => &[AccountField::Code],
            (None, _) => &[],
            (Some(Form::SignIn), _) => &[AccountField::AppleId, AccountField::Password],
            (Some(Form::CreateKey), _) => &[AccountField::KeyName],
            (Some(Form::AddKey(_)), _) => &[AccountField::KeyId, AccountField::IssuerId],
        }
    }

    /// Enter, Escape and Tab in a form, before the window's keybindings: Escape would close the dialog.
    pub(in crate::workbench) fn account_form_key(&mut self, keystroke: &Keystroke, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let fields = self.account_fields();
        let modifiers = keystroke.modifiers;
        if fields.is_empty() || modifiers.control || modifiers.alt || modifiers.platform {
            return false;
        }
        let current = self.settings_editor.focused_account_field(window).and_then(|field| fields.iter().position(|&shown| shown == field));
        if current.is_none() && !self.settings_editor.tree_focus.is_focused(window) {
            return false;
        }
        match keystroke.key.as_str() {
            "escape" => self.press_account(Press::Cancel, window, cx),
            "enter" if current.is_some() && !modifiers.shift => self.press_account(Press::Submit, window, cx),
            "tab" => {
                // The buttons of the page come after the last field.
                let count = fields.len() + 1;
                let step = if modifiers.shift { count - 1 } else { 1 };
                match fields.get((current.unwrap_or(fields.len()) + step) % count) {
                    Some(&field) => self.focus_account_field(field, window, cx),
                    None => {
                        window.focus(&self.settings_editor.tree_focus.clone(), cx);
                        self.settings_editor.xcode.focused = Some(Control::Account(Press::Submit));
                        cx.notify();
                    }
                }
            }
            _ => return false,
        }
        true
    }

    pub(super) fn press_account(&mut self, press: Press, window: &mut Window, cx: &mut Context<Self>) {
        let page = &self.settings_editor.xcode.accounts;
        if page.busy.is_some() && press != Press::Cancel {
            return;
        }
        match press {
            Press::Retry => self.load_apple_accounts(cx),
            Press::Account(index) => {
                self.close_account_form();
                self.settings_editor.xcode.accounts.current = index;
            }
            Press::AddAccount => {
                let Some(free) = self.apple_accounts.free() else { return };
                let previous = self.account_place();
                self.open_account_form(Form::SignIn, [(AccountField::AppleId, String::new())], AccountField::AppleId, window, cx);
                let page = &mut self.settings_editor.xcode.accounts;
                (page.current, page.previous) = (free, Some(previous));
            }
            Press::SignIn => {
                let place = self.account_place();
                let email = if let State::Expired(account) = self.account_state() { account.email.clone() } else { String::new() };
                let field = if email.is_empty() { AccountField::AppleId } else { AccountField::Password };
                self.open_account_form(Form::SignIn, [(AccountField::AppleId, email)], field, window, cx);
                self.settings_editor.xcode.accounts.current = place;
            }
            Press::Cancel => {
                let (form, account) = (page.form.clone(), self.shown_account());
                self.close_account_form();
                // The form ended its own.
                if form.is_none() {
                    // Also a sign-in of another window, whose code shows here.
                    account.cancel_sign_in();
                }
                window.focus(&self.settings_editor.tree_focus.clone(), cx);
            }
            Press::Submit => match (page.form.clone(), self.account_state()) {
                (Some(Form::SignIn) | None, State::NeedsCode(request)) => self.submit_account_code(&request, window, cx),
                (Some(Form::SignIn), _) => self.submit_sign_in(window, cx),
                (Some(Form::CreateKey), State::SignedIn(account)) => self.confirm_api_key(&account, window, cx),
                (Some(Form::AddKey(path)), _) => self.verify_api_key(&path, window, cx),
                _ => {}
            },
            Press::ResendCode => {
                if let State::NeedsCode(request) = self.account_state() && let Some(target) = request.target {
                    self.send_account_code(target, window, cx);
                }
            }
            Press::SendCode(target) => self.send_account_code(target, window, cx),
            Press::Team(id) => {
                if !matches!(self.account_state(), State::SignedIn(account) if account.teams.iter().any(|team| team.id == id && team.selected)) {
                    self.run_account("Switching the team...", window, cx, move |account| account.with_session(|session| session.select_team(id)), |_, _, _, _| {});
                }
            }
            Press::CreateKey => self.open_account_form(Form::CreateKey, [(AccountField::KeyName, product_name().to_owned())], AccountField::KeyName, window, cx),
            Press::Role(role) => self.settings_editor.xcode.accounts.role = role,
            Press::SignOut => self.confirm_sign_out(window, cx),
            Press::AddKey => self.pick_api_key(window, cx),
            Press::RemoveKey => {
                self.write_api_key(None, cx);
                self.aria_status("API key removed from the settings");
            }
        }
        cx.notify();
    }

    /// Runs `work` in the background and shows its failure under the form. `done` runs in any case, also when the form
    /// closed meanwhile.
    fn run_account<T: Send + 'static>(
        &mut self,
        busy: &'static str,
        window: &mut Window,
        cx: &mut Context<Self>,
        work: impl FnOnce(&AppleAccount) -> Result<T, Failure> + Send + 'static,
        done: impl FnOnce(&mut Workbench, Result<T, Failure>, &mut Window, &mut Context<Workbench>) + 'static,
    ) {
        let account = self.shown_account();
        let page = &mut self.settings_editor.xcode.accounts;
        (page.busy, page.error) = (Some(busy), None);
        let round = page.round;
        let result = cx.background_executor().spawn(async move { work(&account) });
        cx.spawn_in(window, async move |workbench, cx| {
            let result = result.await;
            let _ = workbench.update_in(cx, |workbench, window, cx| {
                let page = &mut workbench.settings_editor.xcode.accounts;
                if page.round == round {
                    page.busy = None;
                    if let Err(failure) = &result {
                        let message = failure.to_string();
                        page.error = Some(message.clone());
                        workbench.aria_alert(&message);
                    }
                }
                done(workbench, result, window, cx);
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn account_error(&mut self, message: &str, field: AccountField, window: &mut Window, cx: &mut Context<Self>) {
        self.settings_editor.xcode.accounts.error = Some(message.to_owned());
        self.aria_alert(message);
        self.focus_account_field(field, window, cx);
    }

    fn submit_sign_in(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let page = &mut self.settings_editor.xcode.accounts;
        let apple_id = page.text(AccountField::AppleId).to_owned();
        if apple_id.is_empty() {
            return self.account_error("Enter your Apple ID.", AccountField::AppleId, window, cx);
        }
        if page.input(AccountField::Password).value.is_empty() {
            return self.account_error("Enter your password.", AccountField::Password, window, cx);
        }
        let accounts = self.apple_accounts.clone();
        let index = match accounts.place_for(&apple_id, page.current) {
            Ok(index) => index,
            Err(message) => return self.account_error(message, AccountField::AppleId, window, cx),
        };
        // The input's own buffer: no copy stays here.
        let password = Secret::new(page.input(AccountField::Password).take());
        page.current = index;
        page.signing_in = Some(accounts.places()[index].clone());
        let round = page.round;
        self.run_account("Signing in...", window, cx, move |_| accounts.sign_in(index, &apple_id, password), move |workbench, result, window, cx| workbench.sign_in_moved_on(round, result, AccountField::Password, window, cx));
    }

    fn submit_account_code(&mut self, request: &CodeRequest, window: &mut Window, cx: &mut Context<Self>) {
        let page = &mut self.settings_editor.xcode.accounts;
        if page.text(AccountField::Code).len() != request.length {
            return self.account_error(&format!("Enter the {} digits of the code.", request.length), AccountField::Code, window, cx);
        }
        let code = Secret::new(page.input(AccountField::Code).take());
        let (round, accounts, index) = (page.round, self.apple_accounts.clone(), self.account_place());
        self.run_account("Checking the code...", window, cx, move |_| accounts.submit_code(index, code.expose()), move |workbench, result, window, cx| workbench.sign_in_moved_on(round, result, AccountField::Code, window, cx));
    }

    /// The next field after an answer: the code, the refused field again, or none.
    fn sign_in_moved_on(&mut self, round: u64, result: Result<(), Failure>, refused: AccountField, window: &mut Window, cx: &mut Context<Self>) {
        if self.settings_editor.xcode.accounts.round != round {
            return;
        }
        if result == Err(Failure::Busy) || !matches!(self.shown_account().state(), State::NeedsCode(_)) {
            // Over, or never begun: what runs at this place now is not from here.
            self.settings_editor.xcode.accounts.signing_in = None;
        }
        match self.account_state() {
            State::NeedsCode(_) => self.focus_account_field(AccountField::Code, window, cx),
            State::SignedIn(_) if result.is_ok() => {
                // Nothing is left to go back to.
                self.settings_editor.xcode.accounts.previous = None;
                self.close_account_form();
                self.aria_status("Signed in to your Apple Account");
                window.focus(&self.settings_editor.tree_focus.clone(), cx);
            }
            // The sign-in is over: the form starts another one when the user says so.
            _ if result.is_err() && refused == AccountField::Code && self.settings_editor.xcode.accounts.form.is_none() => {}
            _ => self.focus_account_field(AccountField::Password, window, cx),
        }
    }

    fn send_account_code(&mut self, target: CodeTarget, window: &mut Window, cx: &mut Context<Self>) {
        self.run_account("Asking Apple for a code...", window, cx, move |account| account.send_code(target), |workbench, result, window, cx| {
            if result.is_ok() {
                workbench.aria_status("Apple sent a new code");
            }
            if workbench.account_fields().contains(&AccountField::Code) {
                workbench.focus_account_field(AccountField::Code, window, cx);
            }
        });
    }

    fn confirm_sign_out(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let (accounts, index) = (self.apple_accounts.clone(), self.account_place());
        let (State::SignedIn(account) | State::Expired(account)) = accounts.places()[index].state() else { return };
        let detail = format!("{} forgets the session and stops signing and uploading with this account. Keys and certificates stay on this Mac.", product_name());
        let email = account.email.clone();
        self.confirm_xcode(&format!("Sign out of {email}?"), &detail, "Sign Out", window, cx, move |workbench, window, cx| {
            // Another window can have signed out and somebody else in during the question.
            if !accounts.known().any(|(known, account, _)| known == index && account.email == email) {
                return;
            }
            workbench.close_account_form();
            let place = accounts.places()[index].clone();
            workbench.run_account("Signing out...", window, cx, move |_| accounts.sign_out(index), move |workbench, _, _, _| {
                if place.state() == State::SignedOut {
                    // The account is gone here, whether or not Apple heard of it.
                    workbench.settings_editor.xcode.accounts.error = None;
                    workbench.aria_status("Signed out of your Apple Account");
                }
            });
        });
    }

    fn confirm_api_key(&mut self, account: &Account, window: &mut Window, cx: &mut Context<Self>) {
        let page = &self.settings_editor.xcode.accounts;
        let (name, role) = (page.text(AccountField::KeyName).to_owned(), page.role);
        if name.is_empty() {
            return self.account_error("Enter a name for the key.", AccountField::KeyName, window, cx);
        }
        let Some(team) = account.teams.iter().find(|team| team.selected) else {
            return self.account_error("Select a team first.", AccountField::KeyName, window, cx);
        };
        let (team_id, round, place, owner) = (team.id, page.round, self.shown_account(), account.email.clone());
        let mut detail = format!("Apple Account: {owner}\n\nThe role of the key is {}. It works for every app of the team until somebody revokes it in App Store Connect. {} saves it on this Mac and uses it to sign and upload.", key_role_label(role), product_name());
        let old = self.api_key();
        if !old.is_empty() {
            detail.push_str(&format!(" It replaces the key {} in the settings, whose file stays.", old.id));
        }
        self.confirm_xcode(&format!("Create the API key \"{name}\" in the team {}?", team.name), &detail, "Create", window, cx, move |workbench, window, cx| {
            if workbench.settings_editor.xcode.accounts.round == round {
                workbench.create_api_key(place, owner, team_id, name, role, window, cx);
            }
        });
    }

    /// The key is written where it arrives, before anything else can go wrong: Apple serves it once.
    fn create_api_key(&mut self, place: AppleAccount, owner: String, team: i64, name: String, role: KeyRole, window: &mut Window, cx: &mut Context<Self>) {
        let home = self.settings_editor.xcode.home.clone();
        let round = self.settings_editor.xcode.accounts.round;
        let create = move |_: &AppleAccount| {
            let folder = match key_folder(&home) {
                Ok(folder) => folder,
                Err(error) => return Ok(Err(format!("The folder for the key cannot be made: {error}"))),
            };
            // The question named this account.
            let key = place.with_session(|session| if session.account().email == owner { session.create_api_key(team, &name, role) } else { Err(apple_id::Error::OtherAccount) })?;
            let written = write_key(&folder, &key.id, &key.private_key);
            Ok(match written {
                Ok(path) => Ok(ApiKeyFile { path: path.to_string_lossy().into_owned(), id: key.id, issuer: key.issuer_id }),
                Err(error) => Err(format!("Apple created the API key {}, but its file cannot be written: {error}. Revoke the key in App Store Connect, then create another.", key.id)),
            })
        };
        self.run_account("Creating the key...", window, cx, create, move |workbench, result, window, cx| match result {
            Ok(Ok(key)) => {
                let status = format!("The API key {} is ready", key.id);
                workbench.write_api_key(Some(&key), cx);
                workbench.aria_status(&status);
                if workbench.settings_editor.xcode.accounts.round == round {
                    workbench.close_account_form();
                    window.focus(&workbench.settings_editor.tree_focus.clone(), cx);
                }
            }
            Ok(Err(message)) => {
                workbench.aria_alert(&message);
                workbench.settings_editor.xcode.accounts.error = Some(message);
            }
            // A lost key has to be known, also when the form is gone.
            Err(failure @ Failure::Apple(apple_id::Error::KeyLost { .. })) => workbench.settings_editor.xcode.accounts.error = Some(failure.to_string()),
            Err(_) => {}
        });
    }

    fn api_key(&self) -> ApiKeyFile {
        let text = |key: &str| self.setting(key).as_str().unwrap_or_default().trim().to_owned();
        ApiKeyFile { path: text(KEY_PATH), id: text(KEY_ID), issuer: text(ISSUER_ID) }
    }

    fn write_api_key(&mut self, key: Option<&ApiKeyFile>, cx: &mut Context<Self>) {
        let values = [(KEY_PATH, key.map(|key| &key.path)), (KEY_ID, key.map(|key| &key.id)), (ISSUER_ID, key.map(|key| &key.issuer))];
        for (name, value) in values {
            let before = self.model_creation_options();
            let value = value.map(|value| serde_json::Value::from(value.as_str()));
            let result = self.settings.lock().unwrap().update_value(name, value.as_ref(), config::service::Target::UserLocal, None, &[]);
            match result {
                Ok(change) if !change.is_empty() => self.configuration_changed(&change, before, cx),
                Ok(_) => {}
                Err(error) => {
                    self.settings_editor.xcode.accounts.error = Some(format!("The settings cannot be written: {error}"));
                    return;
                }
            }
        }
    }

    fn pick_api_key(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let dialog = FileDialog { title: Some("API Key".into()), button_label: Some("Choose".into()), files: true, filters: vec![("App Store Connect API Key".into(), vec!["p8".into()])], ..FileDialog::default() };
        let picked = self.show_open_dialog(dialog, cx);
        cx.spawn_in(window, async move |workbench, cx| {
            let Some(path) = picked.await.ok().and_then(|files| files.into_iter().next()) else { return };
            let _ = workbench.update_in(cx, |workbench, window, cx| {
                if workbench.settings_editor.xcode.shown != Some(XcodePage::Accounts) {
                    return;
                }
                let id = key_id_of(&path).unwrap_or_default().to_owned();
                let field = if id.is_empty() { AccountField::KeyId } else { AccountField::IssuerId };
                workbench.open_account_form(Form::AddKey(path), [(AccountField::KeyId, id)], field, window, cx);
            });
        })
        .detach();
    }

    fn verify_api_key(&mut self, path: &Path, window: &mut Window, cx: &mut Context<Self>) {
        let page = &self.settings_editor.xcode.accounts;
        let key = ApiKeyFile { path: path.to_string_lossy().into_owned(), id: page.text(AccountField::KeyId).to_owned(), issuer: page.text(AccountField::IssuerId).to_owned() };
        if !is_key_id(&key.id) {
            return self.account_error("The key ID has letters and digits only. App Store Connect shows it beside the key.", AccountField::KeyId, window, cx);
        }
        if !is_issuer_id(&key.issuer) {
            return self.account_error("The issuer ID looks like 12345678-1234-1234-1234-123456789012. App Store Connect shows it above the keys.", AccountField::IssuerId, window, cx);
        }
        let (tools, round) = (self.settings_editor.xcode.tools.clone(), page.round);
        let verify = move |_: &AppleAccount| {
            // Nothing of altool's output is logged. Its reason goes to the user.
            let refused = tools.run(&key.verify()).err();
            Ok(refused.map_or(Ok(key), |message| Err(format!("Apple did not accept this key: {}", error_line(&message)))))
        };
        self.run_account("Checking the key with Apple...", window, cx, verify, move |workbench, result, window, cx| {
            if workbench.settings_editor.xcode.accounts.round != round {
                return;
            }
            match result {
                Ok(Ok(key)) => {
                    workbench.close_account_form();
                    workbench.write_api_key(Some(&key), cx);
                    workbench.aria_status(&format!("The API key {} is ready", key.id));
                    window.focus(&workbench.settings_editor.tree_focus.clone(), cx);
                }
                Ok(Err(message)) => workbench.account_error(&message, AccountField::IssuerId, window, cx),
                Err(_) => {}
            }
        });
    }
}

fn key_role_label(role: KeyRole) -> &'static str {
    match role {
        KeyRole::Developer => "Developer",
        KeyRole::AppManager => "App Manager",
    }
}

/// The parts of the page from top to bottom.
impl Workbench {
    pub(super) fn account_controls(&self) -> Vec<(usize, Control)> {
        let page = &self.settings_editor.xcode.accounts;
        let busy = page.busy.is_some();
        let mut presses = Vec::new();
        // The card of the teams and the forms that stand in for it.
        let mut teams = Vec::new();
        let submit = |presses: &mut Vec<Press>| {
            presses.push(Press::Cancel);
            if !busy {
                presses.push(Press::Submit);
            }
        };
        let add = self.apple_accounts.free().map(|_| Press::AddAccount);
        let listed = self.listed_accounts();
        match (&page.form, self.account_state()) {
            (Some(Form::SignIn) | None, State::NeedsCode(request)) => {
                if !busy {
                    presses.extend(request.phones.iter().flat_map(|phone| [Delivery::Text, Delivery::Call].map(|delivery| Press::SendCode(CodeTarget::Phone { id: phone.id, delivery }))));
                    presses.extend(request.target.map(|_| Press::ResendCode));
                }
                submit(&mut presses);
            }
            (Some(Form::SignIn), _) => submit(&mut presses),
            (_, State::Unread) => presses.extend(page.error.is_some().then_some(Press::Retry)),
            (_, State::SignedOut) if !busy => presses.push(Press::SignIn),
            (_, State::Expired(_)) if !busy => {
                presses.extend(add);
                presses.extend([Press::SignOut, Press::SignIn]);
            }
            (form, State::SignedIn(account)) => {
                if !busy {
                    presses.extend(add);
                    presses.push(Press::SignOut);
                    teams.extend(account.teams.iter().map(|team| Press::Team(team.id)));
                }
                if *form == Some(Form::CreateKey) {
                    teams.extend([Press::Role(KeyRole::Developer), Press::Role(KeyRole::AppManager)]);
                    submit(&mut teams);
                } else if !busy && cannot_create_key(&account).is_none() {
                    teams.push(Press::CreateKey);
                }
            }
            _ => {}
        }
        let mut key = Vec::new();
        if matches!(page.form, Some(Form::AddKey(_))) {
            submit(&mut key);
        } else if !busy {
            key.push(Press::AddKey);
            key.extend((!self.api_key().is_empty()).then_some(Press::RemoveKey));
        }
        let teams_card = matches!(self.account_state(), State::SignedIn(_));
        let place = |card: usize, presses: Vec<Press>| presses.into_iter().map(move |press| (card, Control::Account(press)));
        let first = usize::from(!listed.is_empty());
        let list = listed.into_iter().filter(|_| !busy).map(|(index, ..)| Press::Account(index)).collect();
        place(0, list).chain(place(first, presses)).chain(place(first + 1, teams)).chain(place(first + 1 + usize::from(teams_card), key)).collect()
    }

    pub(super) fn account_cards(&self, framed: Option<&Control>, window: &Window, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let page = &self.settings_editor.xcode.accounts;
        let mut cards = Vec::new();
        let listed = self.listed_accounts();
        if !listed.is_empty() {
            cards.push(self.accounts_card(&listed, framed, cx));
        }
        match (&page.form, self.account_state()) {
            (Some(Form::SignIn) | None, State::NeedsCode(request)) => cards.push(self.code_card(&request, framed, window, cx)),
            (Some(Form::SignIn), _) => cards.push(self.sign_in_card(framed, window, cx)),
            (_, State::Unread) => cards.push(self.unread_card(framed, cx)),
            (_, State::SignedOut | State::SigningIn | State::NeedsCode(_)) => cards.push(self.invitation(framed, cx)),
            (_, State::Expired(account)) => cards.push(self.profile_card(&account, true, framed, cx)),
            (_, State::SignedIn(account)) => cards.extend([self.profile_card(&account, false, framed, cx), self.teams_card(&account, framed, window, cx)]),
        }
        cards.push(self.api_key_card(framed, window, cx));
        cards
    }

    /// The accounts of the list, which shows when there is something to choose. A sign-in form stands alone.
    fn listed_accounts(&self) -> Vec<(usize, std::sync::Arc<Account>, bool)> {
        if self.settings_editor.xcode.accounts.form == Some(Form::SignIn) || matches!(self.account_state(), State::NeedsCode(_)) {
            return Vec::new();
        }
        let known: Vec<_> = self.apple_accounts.known().collect();
        if known.len() > 1 { known } else { Vec::new() }
    }

    fn accounts_card(&self, accounts: &[(usize, std::sync::Arc<Account>, bool)], framed: Option<&Control>, cx: &mut Context<Self>) -> AnyElement {
        let (dimmed, hover, warning) = (self.color("descriptionForeground"), self.color("list.hoverBackground"), self.color("editorWarning.foreground"));
        let shown = self.account_place();
        let rows: Vec<_> = accounts
            .iter()
            .map(|(index, account, expired)| {
                let selected = *index == shown;
                let mark = div().w(px(18.)).flex_none().when(selected, |mark| mark.child(self.icon("check", 16., 14., self.foreground_or("icon.foreground"))));
                let name = if account.name.is_empty() { account.email.clone() } else { account.name.clone() };
                let row = div()
                    .px(px(6.))
                    .py(px(4.))
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .border_color(transparent())
                    .child(mark)
                    .child(div().flex_1().min_w_0().truncate().child(name.clone()))
                    .when(*expired, |row| row.child(self.icon("warning", 16., 14., warning).flex_none()))
                    .child(div().flex_none().max_w(px(280.)).truncate().text_color(dimmed).child(account.email.clone()));
                let label = format!("{name}, {}{}", account.email, if *expired { ", session expired" } else { "" });
                self.xcode_control(Control::Account(Press::Account(*index)), label, row, framed, cx).aria_selected(selected).hover(move |row| row.bg(hover))
            })
            .collect();
        self.xcode_card("account-card-list").child(div().font_weight(FontWeight::SEMIBOLD).child("Apple Accounts")).children(rows).into_any_element()
    }

    /// Logo, title and grey line, as each card of the account starts.
    fn account_head(&self, title: String, line: String) -> Div {
        div()
            .flex()
            .items_center()
            .gap(px(12.))
            .child(self.icon(LOGO, 40., 32., self.color("descriptionForeground")).flex_none())
            .child(div().flex_1().min_w_0().child(div().font_weight(FontWeight::SEMIBOLD).child(title)).child(div().text_color(self.color("descriptionForeground")).child(line)))
    }

    fn account_note(&self, text: impl Into<SharedString>) -> Div {
        div().text_size(px(12.)).text_color(self.color("descriptionForeground")).child(text.into())
    }

    fn account_error_line(&self) -> Option<AnyElement> {
        let error = self.settings_editor.xcode.accounts.error.clone()?;
        let color = self.color("errorForeground");
        let line = div().id("account-error").debug_selector(|| "account-error".into()).role(gpui::Role::Alert).aria_label(error.clone()).flex().gap(px(6.)).text_color(color);
        Some(line.child(self.icon("error", 16., 14., color).flex_none()).child(div().min_w_0().child(error)).into_any_element())
    }

    fn account_busy_line(&self) -> Option<AnyElement> {
        let busy = self.settings_editor.xcode.accounts.busy?;
        let color = self.color("descriptionForeground");
        let icon = self.spinning_icon("loading", 16., 14., "account-busy-spin", |icon| icon.text_color(color));
        Some(div().debug_selector(|| "account-busy".into()).flex().items_center().gap(px(6.)).text_color(color).child(icon).child(busy).into_any_element())
    }

    fn account_press(&self, press: Press, text: &'static str, label: String, framed: Option<&Control>, cx: &mut Context<Self>) -> Stateful<Div> {
        self.xcode_named_button(Control::Account(press), text, label, framed, cx)
    }

    /// What runs at the left, Cancel and the button Enter presses at the right.
    fn form_buttons(&self, submit: &'static str, framed: Option<&Control>, cx: &mut Context<Self>) -> Div {
        let busy = self.account_busy_line();
        let submit = match busy.is_some() {
            true => self.xcode_disabled_button("account-submit-busy", submit, None),
            false => self.xcode_primary_button(Control::Account(Press::Submit), submit, framed, cx),
        };
        let cancel = self.account_press(Press::Cancel, "Cancel", "Cancel".into(), framed, cx);
        div().pt(px(4.)).flex().items_center().gap(px(8.)).child(div().flex_1().min_w_0().children(busy)).child(cancel).child(submit)
    }

    /// The password has the role of one and no value, so a screen reader says neither its text nor its length.
    fn account_field(&self, field: AccountField, width: Option<f32>, placeholder: &str, window: &Window, cx: &mut Context<Self>) -> Div {
        let focused = self.settings_editor.account_input(field).focus.is_focused(window);
        let password = field == AccountField::Password;
        let border = if focused { self.color("focusBorder") } else { self.theme.color("settings.textInputBorder").unwrap_or_else(|| self.settings_divider()) };
        let look = InputLook { password, placeholder: Some(placeholder.into()), focused };
        let input = div()
            .id(field.selector())
            .debug_selector(move || field.selector().into())
            .role(if password { gpui::Role::PasswordInput } else { gpui::Role::TextInput })
            .aria_label(field.label())
            .h(px(28.))
            .px(px(8.))
            .map(|input| match width {
                Some(width) => input.w(px(width)).flex_none(),
                None => input.flex_1().min_w_0().max_w(px(360.)),
            })
            .flex()
            .items_center()
            .rounded(px(self.ui_radius(4.)))
            .bg(self.color("input.background"))
            .border_1()
            .border_color(border)
            .child(div().flex_1().min_w_0().h(px(20.)).flex().overflow_hidden().child(self.input_text(InputId::Account(field), look, cx)));
        div().flex().items_center().gap(px(10.)).child(div().w(px(LABEL_WIDTH)).flex_none().child(if field == AccountField::Code { "Code" } else { field.label() })).child(input)
    }

    fn invitation(&self, framed: Option<&Control>, cx: &mut Context<Self>) -> AnyElement {
        let elsewhere = self.account_state() == State::SigningIn;
        let own = self.settings_editor.xcode.accounts.form.is_none();
        let card = self.xcode_card("account-card-signed-out").child(self.account_head("Sign in to your Apple Account".into(), "Sign apps, run them on your devices, and upload builds to App Store Connect.".into()));
        let button = match elsewhere || self.settings_editor.xcode.accounts.busy.is_some() {
            true => self.xcode_disabled_button("account-sign-in-busy", "Sign In...", elsewhere.then(|| "Another window signs in".into())),
            false => self.xcode_primary_button(Control::Account(Press::SignIn), "Sign In...", framed, cx),
        };
        let line = div().flex().items_center().gap(px(12.)).child(self.account_note(PERSONAL_TEAM).flex_1().min_w_0()).child(button);
        div().flex().flex_col().gap(px(10.)).child(card).children(self.account_error_line().filter(|_| own)).children(self.account_busy_line().filter(|_| own)).child(line).into_any_element()
    }

    fn unread_card(&self, framed: Option<&Control>, cx: &mut Context<Self>) -> AnyElement {
        let page = &self.settings_editor.xcode.accounts;
        let line = if page.error.is_none() { "Reading the account from the Keychain..." } else { "" };
        let retry = page.error.is_some().then(|| div().flex().child(self.account_press(Press::Retry, "Retry", "Retry".into(), framed, cx)));
        self.xcode_card("account-card-unread").child(self.account_head("Apple Account".into(), line.into())).children(self.account_error_line()).children(retry).into_any_element()
    }

    fn sign_in_card(&self, framed: Option<&Control>, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        self.xcode_card("account-card-sign-in")
            .gap(px(10.))
            .child(self.account_head("Sign in to your Apple Account".into(), "Your password is neither sent nor stored. Apple gets a proof that you know it.".into()))
            .child(self.account_field(AccountField::AppleId, None, "name@example.com", window, cx))
            .child(self.account_field(AccountField::Password, None, "Required", window, cx))
            .children(self.account_error_line())
            .child(self.form_buttons("Sign In", framed, cx))
            .into_any_element()
    }

    fn code_card(&self, request: &CodeRequest, framed: Option<&Control>, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let busy = self.settings_editor.xcode.accounts.busy.is_some();
        let number = |id: i64| request.phones.iter().find(|phone| phone.id == id).map_or("your phone", |phone| phone.number.as_str());
        let sent = match request.target {
            None => "Choose a phone number for the code.".to_owned(),
            Some(CodeTarget::TrustedDevices) => "Apple shows a code on your trusted devices.".to_owned(),
            Some(CodeTarget::Phone { id, delivery: Delivery::Text }) => format!("Apple sent a code to {}.", number(id)),
            Some(CodeTarget::Phone { id, delivery: Delivery::Call }) => format!("Apple calls {} with a code.", number(id)),
        };
        let phones: Vec<_> = request
            .phones
            .iter()
            .map(|phone| {
                let send = |delivery: Delivery, text: &'static str, label: String, cx: &mut Context<Self>| {
                    let press = Press::SendCode(CodeTarget::Phone { id: phone.id, delivery });
                    match busy {
                        true => self.xcode_disabled_button(if delivery == Delivery::Text { "account-text-busy" } else { "account-call-busy" }, text, None),
                        false => self.account_press(press, text, label, framed, cx),
                    }
                };
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .child(div().flex_1().min_w_0().flex().child(self.xcode_text(phone.number.clone(), true)))
                    .child(send(Delivery::Text, "Text Me", format!("Send a text message to {}", phone.number), cx))
                    .child(send(Delivery::Call, "Call Me", format!("Call {}", phone.number), cx))
            })
            .collect();
        let resend = request.target.filter(|_| !busy).map(|_| self.account_press(Press::ResendCode, "Resend Code", "Resend Code".into(), framed, cx));
        self.xcode_card("account-card-code")
            .gap(px(10.))
            .child(self.account_head("Two-Factor Authentication".into(), sent))
            .child(self.account_field(AccountField::Code, Some(140.), &"0".repeat(request.length), window, cx).children(resend))
            .children(self.account_error_line())
            .child(self.xcode_line())
            .child(self.account_note("No code? Get one on a trusted number."))
            .children(phones)
            .child(self.form_buttons("Continue", framed, cx))
            .into_any_element()
    }

    fn profile_card(&self, account: &Account, expired: bool, framed: Option<&Control>, cx: &mut Context<Self>) -> AnyElement {
        let page = &self.settings_editor.xcode.accounts;
        let name = if account.name.is_empty() { "Apple Account".to_owned() } else { account.name.clone() };
        let warning = self.color("editorWarning.foreground");
        let expired_line = expired.then(|| {
            let text = "Session expired. Sign in again to sign and upload with this account.";
            div().debug_selector(|| "account-expired".into()).flex().gap(px(6.)).child(self.icon("warning", 16., 14., warning).flex_none()).child(div().min_w_0().child(text))
        });
        let unkept = self.shown_account().keychain_error().map(|error| self.account_note(format!("The Keychain did not take the session, so it ends with {}: {error}", product_name())));
        let buttons = page.busy.is_none().then(|| {
            let out = self.account_press(Press::SignOut, "Sign Out", format!("Sign Out of {}", account.email), framed, cx);
            let add = self.apple_accounts.free().map(|_| self.account_press(Press::AddAccount, "Add Account...", "Add Another Apple Account".into(), framed, cx));
            div().flex().justify_end().gap(px(8.)).children(add).child(out).children(expired.then(|| self.xcode_primary_button(Control::Account(Press::SignIn), "Sign In Again...", framed, cx)))
        });
        // A form shows its own error and what runs.
        let own = page.form.is_none();
        self.xcode_card(if expired { "account-card-expired" } else { "account-card-signed-in" })
            .gap(px(10.))
            .child(self.account_head(name, account.email.clone()))
            .children(expired_line)
            .children(unkept)
            .children(self.account_error_line().filter(|_| own))
            .children(self.account_busy_line().filter(|_| own))
            .children(buttons)
            .into_any_element()
    }

    fn teams_card(&self, account: &Account, framed: Option<&Control>, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let page = &self.settings_editor.xcode.accounts;
        let dimmed = self.color("descriptionForeground");
        let creating = page.form == Some(Form::CreateKey);
        let teams: Vec<_> = account
            .teams
            .iter()
            .map(|team| {
                // App Store Connect names the roles in the selected team only.
                let roles = match team.selected {
                    true => team.roles.iter().map(|role| role_label(role)).filter(|role| !role.is_empty()).collect::<Vec<_>>().join(", "),
                    false => "Select to see your role".to_owned(),
                };
                let mark = div().w(px(18.)).flex_none().when(team.selected, |mark| mark.child(self.icon("check", 16., 14., self.foreground_or("icon.foreground"))));
                let row = div().px(px(6.)).py(px(4.)).flex().items_center().gap(px(6.)).border_color(transparent()).child(mark).child(div().flex_1().min_w_0().truncate().child(team.name.clone())).child(div().flex_none().text_color(dimmed).child(roles.clone()));
                let hover = self.color("list.hoverBackground");
                self.xcode_control(Control::Account(Press::Team(team.id)), format!("{}, {roles}", team.name), row, framed, cx).aria_selected(team.selected).hover(move |row| row.bg(hover))
            })
            .collect();
        let refused = cannot_create_key(account);
        let create = match (&refused, creating) {
            (_, true) => None,
            (Some(reason), _) => Some(self.xcode_disabled_button("account-create-key-disabled", "Create API Key...", Some(reason.clone()))),
            (None, _) if page.busy.is_some() => Some(self.xcode_disabled_button("account-create-key-busy", "Create API Key...", None)),
            _ => Some(self.account_press(Press::CreateKey, "Create API Key...", "Create API Key...".into(), framed, cx)),
        };
        let create = create.map(|create| div().flex().items_center().gap(px(12.)).child(self.account_note(refused.unwrap_or_else(|| "An API key signs and uploads without this sign-in.".into())).flex_1().min_w_0()).child(create));
        let form = creating.then(|| {
            let roles = [KeyRole::Developer, KeyRole::AppManager].map(|role| {
                let icon = if page.role == role { "circle-filled" } else { "circle-outline" };
                let choice = div().px(px(4.)).py(px(2.)).flex().items_center().gap(px(5.)).border_color(transparent()).child(self.icon(icon, 16., 12., self.foreground_or("icon.foreground"))).child(key_role_label(role));
                self.xcode_control(Control::Account(Press::Role(role)), key_role_label(role), choice, framed, cx).role(gpui::Role::RadioButton).aria_toggled((page.role == role).into())
            });
            div()
                .flex()
                .flex_col()
                .gap(px(10.))
                .child(div().font_weight(FontWeight::SEMIBOLD).child("New API Key"))
                .child(self.account_field(AccountField::KeyName, None, product_name(), window, cx))
                .child(div().flex().items_center().gap(px(10.)).child(div().w(px(LABEL_WIDTH)).flex_none().child("Role")).children(roles))
                .children(self.account_error_line())
                .child(self.form_buttons("Create...", framed, cx))
        });
        self.xcode_card("account-card-teams")
            .child(div().font_weight(FontWeight::SEMIBOLD).child("Teams"))
            .children(teams)
            .child(self.xcode_line())
            .children(create)
            .children(form)
            .into_any_element()
    }

    /// The key of the settings, which works without the account.
    fn api_key_card(&self, framed: Option<&Control>, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let page = &self.settings_editor.xcode.accounts;
        let card = self.xcode_card("account-card-key").gap(px(10.));
        let title = div().font_weight(FontWeight::SEMIBOLD).child("App Store Connect API Key");
        if let Some(Form::AddKey(path)) = &page.form {
            return card
                .child(title)
                .child(self.xcode_text(path.to_string_lossy().into_owned(), true))
                .child(self.account_field(AccountField::KeyId, None, "ABC123DEF4", window, cx))
                .child(self.account_field(AccountField::IssuerId, None, "12345678-1234-1234-1234-123456789012", window, cx))
                .children(self.account_error_line())
                .child(self.form_buttons("Verify and Add", framed, cx))
                .into_any_element();
        }
        let key = self.api_key();
        let dimmed = self.color("descriptionForeground");
        let text = match key.is_empty() {
            true => div().text_color(dimmed).child("Signs and uploads for a team without a signed-in account. An Admin of the team creates it."),
            false => {
                let fact = |name: &'static str, value: &str| div().flex().gap(px(10.)).child(div().w(px(LABEL_WIDTH)).flex_none().text_color(dimmed).child(name)).child(div().flex_1().min_w_0().child(value.to_owned()));
                let missing = key.missing().map(|missing| div().debug_selector(|| "account-key-missing".into()).text_color(self.color("editorWarning.foreground")).child(missing));
                div().flex().flex_col().gap(px(4.)).child(fact("Key ID", &key.id)).child(fact("Issuer ID", &key.issuer)).child(fact("File", &key.path)).children(missing)
            }
        };
        let busy = page.busy.is_some();
        let buttons = (!busy).then(|| {
            let remove = (!key.is_empty()).then(|| self.account_press(Press::RemoveKey, "Remove", "Remove the API Key from the Settings".into(), framed, cx));
            let add = if key.is_empty() { "Add API Key..." } else { "Replace..." };
            div().flex().justify_end().gap(px(8.)).children(remove).child(self.account_press(Press::AddKey, add, if key.is_empty() { add.into() } else { "Replace the API Key".into() }, framed, cx))
        });
        card.child(title).child(text).children((!key.is_empty()).then(|| self.account_note("Remove takes the key out of the settings. Its file stays."))).children(buttons).into_any_element()
    }
}

/// Why the member cannot create a key in the selected team.
fn cannot_create_key(account: &Account) -> Option<String> {
    match account.teams.iter().find(|team| team.selected) {
        None => Some("Select a team to create an API key.".into()),
        Some(team) if !may_create_keys(&team.roles) => Some(apple_id::Error::CannotManageKeys.to_string()),
        Some(_) => None,
    }
}
