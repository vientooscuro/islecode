//! The Xcode pages of the Islands settings, after Xcode's own: cards over `xcode_settings`, which holds what the tools
//! say and the calls the controls make. A page loads on the background executor when it opens, and again after a change.

mod accounts;
mod components;
mod locations;
#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;

use futures::StreamExt;
use futures::future::AbortHandle;
use gpui::{AnyElement, Context, Div, FontWeight, PromptLevel, Rgba, SharedString, Stateful, Task, Window, div, prelude::*, px};

pub(in crate::workbench) use accounts::AccountField;

use super::super::Workbench;
use super::super::islands::CELL_RADIUS;
use super::islands::PAGE_INSET;
use super::popup::{Popup, below};
use super::transparent;
use crate::dialog::{InTests, show_message_box};
use crate::file_dialog::FileDialog;
use crate::settings_editor::islands::{Page, XcodePage};
use crate::xcode_settings::components::{Component, Components, progress};
use crate::xcode_settings::locations::{self as model, BuildLocation, Location, Locations};
use crate::xcode_settings::{Call, Event, Problem, Tools, Xcode, error_line, open_app, reveal};

const SCROLL: &str = "xcode-page";
const CARD_GAP: f32 = 20.;
const CARD_MAX_WIDTH: f32 = 760.;
const POPUP_WIDTH: f32 = 320.;

/// Everything the pages can press, in the order `xcode_controls` gives for the keyboard.
#[derive(Clone, Debug, PartialEq)]
pub(super) enum Control {
    Retry,
    /// Default or custom, and what else belongs to the location.
    Location(Location),
    Reveal(Location),
    BuildLocation,
    CommandLineTools,
    RevealTools,
    /// Selects a custom path.
    Path(String),
    AddPath,
    RemovePath,
    Get(String),
    Cancel(String),
    Details(String),
    OpenXcode,
    Account(accounts::Press),
}

impl Control {
    fn selector(&self) -> String {
        match self {
            Control::Retry => "xcode-retry".into(),
            Control::Location(location) => format!("xcode-location-{}", location.title()),
            Control::Reveal(location) => format!("xcode-reveal-{}", location.title()),
            Control::BuildLocation => "xcode-build-location".into(),
            Control::CommandLineTools => "xcode-tools".into(),
            Control::RevealTools => "xcode-reveal-tools".into(),
            Control::Path(name) => format!("xcode-path-{name}"),
            Control::AddPath => "xcode-path-add".into(),
            Control::RemovePath => "xcode-path-remove".into(),
            Control::Get(id) => format!("xcode-get-{id}"),
            Control::Cancel(id) => format!("xcode-cancel-{id}"),
            Control::Details(id) => format!("xcode-details-{id}"),
            Control::OpenXcode => "xcode-open".into(),
            Control::Account(press) => press.selector(),
        }
    }
}

/// What an item of a popup does.
#[derive(Clone, Debug, PartialEq)]
enum Choice {
    Default(Location),
    Folder(Location),
    AutomaticLimit,
    Ask(Question),
    Build(BuildLocation),
    Use(Xcode),
    Reveal(PathBuf),
    Delete(String),
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Question {
    CacheLimit,
    SharedFolder,
    PathName,
}

struct Item {
    label: String,
    /// Under the label.
    note: String,
    checked: bool,
    choice: Choice,
    /// A line above it: another question starts.
    starts_group: bool,
}

impl Item {
    fn new(label: impl Into<String>, checked: bool, choice: Choice) -> Self {
        Item { label: label.into(), note: String::new(), checked, choice, starts_group: false }
    }
}

/// Opens under its control: facts, then choices, or a question with an input.
pub(in crate::workbench) struct XcodePopup {
    control: Control,
    facts: Vec<(&'static str, String)>,
    items: Vec<Item>,
    question: Option<Question>,
    highlighted: usize,
    pub(super) error: Option<&'static str>,
}

impl XcodePopup {
    fn new(control: Control, items: Vec<Item>) -> Self {
        let highlighted = items.iter().position(|item| item.checked).unwrap_or(0);
        XcodePopup { control, facts: Vec::new(), items, question: None, highlighted, error: None }
    }

    pub(super) fn step(&mut self, up: bool) {
        self.highlighted = if up { self.highlighted.saturating_sub(1) } else { (self.highlighted + 1).min(self.items.len().saturating_sub(1)) };
    }
}

/// The last answer of the tools; it stays while they are asked again.
struct Load<T> {
    value: Option<Result<T, Problem>>,
    task: Option<Task<()>>,
}

impl<T> Default for Load<T> {
    fn default() -> Self {
        Load { value: None, task: None }
    }
}

impl<T> Load<T> {
    fn ready(&self) -> Option<&T> {
        self.value.as_ref()?.as_ref().ok()
    }
}

/// A running download, which ends with its window or Cancel.
struct Download {
    share: Option<f32>,
    line: String,
    cancel: AbortHandle,
    _task: Task<()>,
}

impl Drop for Download {
    fn drop(&mut self) {
        self.cancel.abort();
    }
}

pub(super) struct XcodePages {
    tools: Arc<dyn Tools>,
    home: PathBuf,
    shown: Option<XcodePage>,
    /// The developer folder of the app's own Xcode choice.
    chosen: Option<String>,
    locations: Load<Locations>,
    components: Load<Components>,
    downloads: HashMap<String, Download>,
    deleting: HashSet<String>,
    /// Why the last change did not happen.
    failure: Option<String>,
    focused: Option<Control>,
    selected_path: Option<String>,
    accounts: accounts::AccountPage,
}

impl XcodePages {
    pub(super) fn new(cx: &mut gpui::App) -> Self {
        #[cfg(not(test))]
        let (tools, home) = (Arc::new(crate::xcode_settings::SystemTools), crate::home_dir().unwrap_or_default());
        // A test never reaches the tools of the machine it runs on.
        #[cfg(test)]
        let (tools, home) = (Arc::new(crate::xcode_settings::tests::FakeTools::new()), std::env::temp_dir());
        XcodePages {
            tools,
            home,
            shown: None,
            chosen: None,
            locations: Load::default(),
            components: Load::default(),
            downloads: HashMap::new(),
            deleting: HashSet::new(),
            failure: None,
            focused: None,
            selected_path: None,
            accounts: accounts::AccountPage::new(cx),
        }
    }

    /// The next opening loads again. Downloads go on.
    fn hide(&mut self) {
        self.shown = None;
        self.failure = None;
        self.locations.task = None;
        self.components.task = None;
    }
}

impl Workbench {
    pub(super) fn hide_xcode_page(&mut self) {
        self.close_account_form();
        self.settings_editor.xcode.hide();
    }

    /// The controls of the page, top to bottom, each with its card.
    fn xcode_controls(&self, page: XcodePage) -> Vec<(usize, Control)> {
        let xcode = &self.settings_editor.xcode;
        let problem = match page {
            XcodePage::Accounts => false,
            XcodePage::Locations => matches!(xcode.locations.value, Some(Err(_))),
            XcodePage::Components => matches!(xcode.components.value, Some(Err(_))),
        };
        match page {
            _ if problem => vec![(0, Control::Retry)],
            XcodePage::Accounts => self.account_controls(),
            XcodePage::Locations => xcode.locations.ready().map_or_else(Vec::new, |locations| locations::controls(locations, xcode.selected_path.as_deref())),
            XcodePage::Components => xcode.components.ready().map_or_else(Vec::new, |components| components::controls(components, &xcode.downloads, &xcode.deleting)),
        }
    }

    /// After every change of the shown category: a page that just opened loads.
    pub(super) fn xcode_page_shown(&mut self, cx: &mut Context<Self>) {
        let page = match self.settings_editor.page() {
            Page::Xcode(page) if self.settings_editor.open => Some(page),
            _ => None,
        };
        if page.is_none() {
            if self.settings_editor.xcode.shown.is_some() {
                self.hide_xcode_page();
            }
            return;
        }
        let chosen = crate::extension_host_start::xcode_environment(&self.settings.lock().unwrap().configuration, self.xcode_project(), &mut Vec::new());
        let xcode = &mut self.settings_editor.xcode;
        if xcode.shown == page && xcode.chosen == chosen {
            return;
        }
        if xcode.chosen != chosen {
            xcode.locations = Load::default();
            xcode.components = Load::default();
            xcode.chosen = chosen;
        }
        xcode.shown = page;
        xcode.failure = None;
        xcode.focused = None;
        self.close_account_form();
        page.into_iter().for_each(|page| self.load_xcode_page(page, cx));
    }

    fn load_xcode_page(&mut self, page: XcodePage, cx: &mut Context<Self>) {
        let xcode = &self.settings_editor.xcode;
        match page {
            XcodePage::Accounts => self.load_apple_accounts(cx),
            XcodePage::Locations => {
                let (home, chosen) = (xcode.home.clone(), xcode.chosen.clone());
                self.load_xcode(move |tools| Locations::load(tools, &home, chosen.as_deref()), |xcode| &mut xcode.locations, cx);
            }
            XcodePage::Components => {
                let chosen = xcode.chosen.clone();
                self.load_xcode(move |tools| Components::load(tools, chosen.as_deref()), |xcode| &mut xcode.components, cx);
            }
        }
    }

    fn load_xcode<T: Send + 'static>(&mut self, load: impl FnOnce(&dyn Tools) -> Result<T, Problem> + Send + 'static, slot: fn(&mut XcodePages) -> &mut Load<T>, cx: &mut Context<Self>) {
        let tools = self.settings_editor.xcode.tools.clone();
        let loaded = cx.background_executor().spawn(async move { load(&*tools) });
        let task = cx.spawn(async move |workbench, cx| {
            let loaded = loaded.await;
            let _ = workbench.update(cx, |workbench, cx| {
                if let Err(problem) = &loaded {
                    workbench.aria_alert(problem_text(problem).0);
                }
                *slot(&mut workbench.settings_editor.xcode) = Load { value: Some(loaded), task: None };
                cx.notify();
            });
        });
        slot(&mut self.settings_editor.xcode).task = Some(task);
        cx.notify();
    }

    /// Runs `calls` in order until one fails, then loads the page again. `deleted` names the row they delete.
    fn change_xcode(&mut self, calls: Vec<Call>, page: XcodePage, deleted: Option<String>, cx: &mut Context<Self>) {
        let xcode = &mut self.settings_editor.xcode;
        xcode.failure = None;
        xcode.deleting.extend(deleted.clone());
        let tools = xcode.tools.clone();
        let changed = cx.background_executor().spawn(async move {
            calls.iter().try_for_each(|call| match tools.run(call) {
                // The key was gone already.
                Err(message) if call.args.first().is_some_and(|arg| arg == "delete") && model::is_missing_key(&message) => Ok(()),
                result => result.map(drop),
            })
        });
        // Not kept: a change that started ends, also after the page closed.
        cx.spawn(async move |workbench, cx| {
            let changed = changed.await;
            let _ = workbench.update(cx, |workbench, cx| {
                if let Some(id) = &deleted {
                    workbench.settings_editor.xcode.deleting.remove(id);
                }
                workbench.xcode_change_ended(changed, page, cx);
            });
        })
        .detach();
        cx.notify();
    }

    fn xcode_change_ended(&mut self, result: Result<(), String>, page: XcodePage, cx: &mut Context<Self>) {
        if let Err(message) = result.as_ref().map_err(|message| error_line(message)) && !model::is_user_cancel(message) {
            self.aria_alert(message);
            self.settings_editor.xcode.failure = Some(message.to_owned());
        }
        if self.settings_editor.xcode.shown == Some(page) {
            self.load_xcode_page(page, cx);
        }
        cx.notify();
    }

    fn download_component(&mut self, id: &str, cx: &mut Context<Self>) {
        let xcode = &mut self.settings_editor.xcode;
        let Some(components) = xcode.components.ready() else { return };
        let Some(component) = components.all().find(|component| component.id() == id) else { return };
        let Some(call) = component.get(&components.xcode.developer_dir()).filter(|_| !xcode.downloads.contains_key(id)) else { return };
        let started = format!("Downloading {}", component.name);
        let name = component.name.clone();
        xcode.failure = None;
        let cancel = AbortHandle::new_pair().0;
        let mut events = xcode.tools.follow(call, cancel.clone());
        let row = id.to_owned();
        let task = cx.spawn(async move |workbench, cx| {
            while let Some(event) = events.next().await {
                let updated = workbench.update(cx, |workbench, cx| match event {
                    Event::Line(line) => {
                        if let Some(download) = workbench.settings_editor.xcode.downloads.get_mut(&row) && download.line != line {
                            download.share = progress(&line).or(download.share);
                            download.line = line;
                            cx.notify();
                        }
                    }
                    Event::Done(result) => {
                        if workbench.settings_editor.xcode.downloads.remove(&row).is_some() {
                            if result.is_ok() {
                                workbench.aria_status(&format!("{name} is installed"));
                            }
                            workbench.xcode_change_ended(result, XcodePage::Components, cx);
                        }
                    }
                });
                if updated.is_err() {
                    return;
                }
            }
        });
        xcode.downloads.insert(id.to_owned(), Download { share: None, line: String::new(), cancel, _task: task });
        self.aria_status(&started);
        cx.notify();
    }

    /// Asks before `then`.
    fn confirm_xcode(&mut self, message: &str, detail: &str, button: &str, window: &mut Window, cx: &mut Context<Self>, then: impl FnOnce(&mut Workbench, &mut Window, &mut Context<Workbench>) + 'static) {
        let answer = show_message_box(window, InTests::Refuse, PromptLevel::Warning, message, Some(detail), &[button, "Cancel"], None, cx);
        cx.spawn_in(window, async move |workbench, cx| {
            if matches!(answer.await, Ok((0, _))) {
                let _ = workbench.update_in(cx, then);
            }
        })
        .detach();
    }

    fn pick_xcode_folder(&mut self, title: String, cx: &mut Context<Self>, then: impl FnOnce(PathBuf) -> Vec<Call> + 'static) {
        let picked = self.show_open_dialog(FileDialog { title: Some(title), button_label: Some("Choose".into()), folders: true, ..FileDialog::default() }, cx);
        cx.spawn(async move |workbench, cx| {
            let Some(folder) = picked.await.ok().and_then(|folders| folders.into_iter().next()) else { return };
            let _ = workbench.update(cx, |workbench, cx| workbench.change_xcode(then(folder), XcodePage::Locations, None, cx));
        })
        .detach();
    }

    /// The list keys of a page: up and down go through its controls, Enter and Space press one.
    pub(super) fn xcode_page_key(&mut self, key: &str, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Page::Xcode(page) = self.settings_editor.page() else { return false };
        let controls = self.xcode_controls(page);
        let xcode = &mut self.settings_editor.xcode;
        let Some(last) = controls.len().checked_sub(1) else { return true };
        let current = controls.iter().position(|(_, control)| Some(control) == xcode.focused.as_ref());
        let next = match key {
            "down" | "pagedown" => current.map_or(0, |index| (index + 1).min(last)),
            "up" | "pageup" => current.map_or(0, |index| index.saturating_sub(1)),
            "home" => 0,
            "end" => last,
            "enter" | "space" => {
                let control = controls[current.unwrap_or(0)].1.clone();
                self.press_xcode(control, window, cx);
                return true;
            }
            _ => return true,
        };
        let (card, control) = controls[next].clone();
        xcode.focused = Some(control);
        let card = card + usize::from(xcode.failure.is_some());
        self.scrollable_handle(SCROLL).scroll_to_item(card);
        cx.notify();
        true
    }

    fn press_xcode(&mut self, control: Control, window: &mut Window, cx: &mut Context<Self>) {
        self.settings_editor.xcode.focused = Some(control.clone());
        let xcode = &self.settings_editor.xcode;
        match &control {
            Control::Retry => {
                if let Some(page) = xcode.shown {
                    self.load_xcode_page(page, cx);
                }
            }
            Control::Reveal(location) => {
                if let Some(place) = xcode.locations.ready().map(|locations| locations.place(*location)) {
                    let call = reveal(place.path.as_ref());
                    self.run_xcode_tool(call, cx);
                }
            }
            Control::RevealTools => {
                if let Some(selected) = xcode.locations.ready().and_then(locations::tools_path) {
                    self.run_xcode_tool(reveal(&selected), cx);
                }
            }
            Control::Account(press) => self.press_account(press.clone(), window, cx),
            Control::OpenXcode => {
                if let Some(components) = xcode.components.ready() {
                    let call = open_app(&components.xcode.app);
                    self.run_xcode_tool(call, cx);
                }
            }
            Control::Path(name) => self.settings_editor.xcode.selected_path = Some(name.clone()),
            Control::RemovePath => {
                let calls = xcode.locations.ready().zip(xcode.selected_path.as_ref()).map(|(locations, name)| model::remove_path(&locations.paths, name));
                if let Some(calls) = calls {
                    self.settings_editor.xcode.selected_path = None;
                    self.change_xcode(calls, XcodePage::Locations, None, cx);
                }
            }
            Control::Get(id) => self.download_component(id, cx),
            Control::Cancel(id) => {
                if self.settings_editor.xcode.downloads.remove(id).is_some() {
                    self.aria_status("Download canceled");
                    self.load_xcode_page(XcodePage::Components, cx);
                }
            }
            Control::AddPath => self.ask_xcode(control, Question::PathName, String::new(), window, cx),
            Control::Location(_) | Control::BuildLocation | Control::CommandLineTools => {
                if let Some(popup) = xcode.locations.ready().and_then(|locations| locations::popup(locations, &control)) {
                    self.show_settings_popup(Popup::Xcode(popup), String::new(), window, cx);
                }
            }
            Control::Details(id) => {
                let component = xcode.components.ready().and_then(|components| components.all().find(|component| component.id() == *id));
                if let Some(popup) = component.map(|component| components::popup(component, control.clone())) {
                    self.show_settings_popup(Popup::Xcode(popup), String::new(), window, cx);
                }
            }
        }
        cx.notify();
    }

    /// A tool that changes nothing on the page.
    fn run_xcode_tool(&mut self, call: Call, cx: &mut Context<Self>) {
        let tools = self.settings_editor.xcode.tools.clone();
        let done = cx.background_executor().spawn(async move { tools.run(&call) });
        cx.spawn(async move |workbench, cx| {
            let Err(message) = done.await else { return };
            let _ = workbench.update(cx, |workbench, cx| {
                workbench.aria_alert(&message);
                workbench.settings_editor.xcode.failure = Some(message);
                cx.notify();
            });
        })
        .detach();
    }

    fn ask_xcode(&mut self, control: Control, question: Question, text: String, window: &mut Window, cx: &mut Context<Self>) {
        let popup = XcodePopup { question: Some(question), ..XcodePopup::new(control, Vec::new()) };
        self.show_settings_popup(Popup::Xcode(popup), text, window, cx);
    }

    /// Enter in a popup: the highlighted choice, or the answer to its question.
    pub(super) fn accept_xcode_popup(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(Popup::Xcode(popup)) = &self.settings_editor.popup else { return };
        let Some(question) = popup.question else {
            if let Some(choice) = popup.items.get(popup.highlighted).map(|item| item.choice.clone()) {
                self.choose_xcode(choice, window, cx);
            }
            return;
        };
        let text = self.settings_editor.popup_input.value.trim().to_owned();
        let error = match question {
            Question::CacheLimit if text.parse::<u64>().is_ok_and(|limit| limit > 0) => None,
            Question::CacheLimit => Some("Enter a whole number of gigabytes."),
            Question::SharedFolder if !text.is_empty() && !text.contains('/') => None,
            Question::SharedFolder => Some("Enter the name of a folder."),
            Question::PathName if model::is_path_name(&text) => None,
            Question::PathName => Some("Use letters, digits and underscores."),
        };
        if error.is_some() {
            if let Some(Popup::Xcode(popup)) = &mut self.settings_editor.popup {
                popup.error = error;
            }
            cx.notify();
            return;
        }
        self.close_settings_popup(window, cx);
        match question {
            Question::CacheLimit => self.change_xcode(vec![model::set_cache_limit(text.parse().ok())], XcodePage::Locations, None, cx),
            Question::SharedFolder => self.change_xcode(model::set_build(&BuildLocation::Shared(text)), XcodePage::Locations, None, cx),
            Question::PathName => self.pick_xcode_folder(format!("Folder of {text}"), cx, move |folder| model::add_path(&text, &folder)),
        }
    }

    fn choose_xcode(&mut self, choice: Choice, window: &mut Window, cx: &mut Context<Self>) {
        let control = match &self.settings_editor.popup {
            Some(Popup::Xcode(popup)) => popup.control.clone(),
            _ => return,
        };
        self.close_settings_popup(window, cx);
        let xcode = &self.settings_editor.xcode;
        match choice {
            Choice::Default(location) => self.change_xcode(vec![model::set_place(location, None)], XcodePage::Locations, None, cx),
            Choice::Folder(location) => self.pick_xcode_folder(format!("{} Location", location.title()), cx, move |folder| vec![model::set_place(location, Some(&folder))]),
            Choice::AutomaticLimit => self.change_xcode(vec![model::set_cache_limit(None)], XcodePage::Locations, None, cx),
            Choice::Build(build) => self.change_xcode(model::set_build(&build), XcodePage::Locations, None, cx),
            Choice::Ask(question) => {
                let locations = xcode.locations.ready();
                let text = match (question, locations.map(|locations| &locations.build)) {
                    (Question::CacheLimit, _) => locations.and_then(|locations| locations.cache_limit).map(|limit| limit.to_string()).unwrap_or_default(),
                    (Question::SharedFolder, Some(BuildLocation::Shared(folder))) => folder.clone(),
                    (Question::SharedFolder, _) => "Build".into(),
                    (Question::PathName, _) => String::new(),
                };
                self.ask_xcode(control, question, text, window, cx);
            }
            Choice::Use(chosen) if xcode.locations.ready().and_then(Locations::selected_xcode) == Some(&chosen) => {}
            Choice::Use(xcode) => {
                let message = format!("Use {} for the command line tools?", xcode.title());
                let detail = format!("{}\n\nEvery app on this Mac that runs xcodebuild and the other command line tools gets this version. macOS asks for an administrator, and {} never sees the password.", xcode.app.display(), config::product::name_long());
                let call = model::switch_tools(&xcode.developer_dir());
                self.confirm_xcode(&message, &detail, "Switch", window, cx, move |workbench, _, cx| workbench.change_xcode(vec![call], XcodePage::Locations, None, cx));
            }
            Choice::Reveal(path) => self.run_xcode_tool(reveal(&path), cx),
            Choice::Delete(id) => {
                let Some(components) = xcode.components.ready() else { return };
                let Some(component) = components.all().find(|component| component.id() == id) else { return };
                let Some(call) = component.delete(&components.xcode.developer_dir()) else { return };
                let (message, detail) = components::delete_question(component);
                self.confirm_xcode(&message, &detail, "Delete", window, cx, move |workbench, _, cx| workbench.change_xcode(vec![call], XcodePage::Components, Some(id), cx));
            }
        }
    }

    pub(super) fn xcode_settings_page(&self, page: XcodePage, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let editor = &self.settings_editor;
        let xcode = &editor.xcode;
        // Only the keyboard shows the focused control, as in the lists of the other pages.
        let framed = xcode.focused.as_ref().filter(|_| editor.tree_focus.is_focused(window) && window.last_input_was_keyboard());
        let (problem, cards) = match page {
            XcodePage::Accounts => (None, Some(self.account_cards(framed, window, cx))),
            XcodePage::Locations => (xcode.locations.value.as_ref().map(|value| value.as_ref().map(|locations| self.locations_cards(locations, framed, cx)))).map_or((None, None), split),
            XcodePage::Components => (xcode.components.value.as_ref().map(|value| value.as_ref().map(|components| self.components_cards(components, framed, cx)))).map_or((None, None), split),
        };
        let failure = xcode.failure.as_ref().map(|message| {
            let color = self.color("errorForeground");
            div()
                .debug_selector(|| "xcode-failure".into())
                .flex()
                .gap(px(8.))
                .text_color(color)
                .child(self.icon("error", 16., 14., color).flex_none())
                .child(div().min_w_0().child(message.clone()))
                .into_any_element()
        });
        let loading = (problem.is_none() && cards.is_none()).then(|| {
            div()
                .debug_selector(|| "xcode-loading".into())
                .flex()
                .items_center()
                .gap(px(8.))
                .text_color(self.color("descriptionForeground"))
                .child(self.spinning_icon("loading", 16., 14., "xcode-loading-spin", |icon| icon.text_color(self.color("descriptionForeground"))))
                .child("Asking Xcode...")
                .into_any_element()
        });
        let problem = problem.map(|problem| {
            let (title, text) = problem_text(problem);
            self.xcode_card("xcode-problem")
                .child(div().font_weight(FontWeight::SEMIBOLD).child(title))
                .child(div().text_color(self.color("descriptionForeground")).child(text.to_owned()))
                .child(div().flex().child(self.xcode_button(Control::Retry, "Retry", framed, cx)))
                .into_any_element()
        });
        let content = div()
            .id("xcode-page-content")
            .px(px(PAGE_INSET))
            .py(px(16.))
            .flex()
            .flex_col()
            .gap(px(CARD_GAP))
            .children(failure.into_iter().chain(loading).chain(problem).chain(cards.into_iter().flatten()).map(|card| div().flex_none().w_full().max_w(px(CARD_MAX_WIDTH)).child(card)));
        div().flex_1().min_h_0().flex().flex_col().track_focus(&editor.tree_focus).child(self.scrollable(SCROLL, None, content, cx).flex_1()).into_any_element()
    }

    /// A rounded card a little lighter than the page.
    fn xcode_card(&self, selector: &'static str) -> Div {
        div()
            .debug_selector(move || selector.into())
            .px(px(14.))
            .py(px(12.))
            .flex()
            .flex_col()
            .gap(px(6.))
            .rounded(px(CELL_RADIUS))
            .border_1()
            .border_color(self.theme.color("contrastBorder").unwrap_or(transparent()))
            .bg(Rgba { a: 0.05, ..self.color("foreground") })
    }

    /// Makes `element` a control with its popup under it.
    fn xcode_control(&self, control: Control, label: impl Into<SharedString>, element: Div, framed: Option<&Control>, cx: &mut Context<Self>) -> Stateful<Div> {
        let selector = control.selector();
        let popup = match &self.settings_editor.popup {
            Some(Popup::Xcode(popup)) if popup.control == control => Some(self.xcode_popup(popup, cx)),
            _ => None,
        };
        let frame = framed == Some(&control);
        let add = control == Control::AddPath;
        element
            .id(SharedString::from(selector.clone()))
            .debug_selector(move || selector)
            .role(gpui::Role::Button)
            .aria_label(label)
            .relative()
            .flex_none()
            .rounded(px(self.ui_radius(4.)))
            .border_1()
            .cursor_pointer()
            .when(frame, |element| element.border_color(self.color("focusBorder")))
            .on_click(cx.listener(move |workbench, _, window, cx| {
                let focus = workbench.settings_editor.tree_focus.clone();
                window.focus(&focus, cx);
                workbench.press_xcode(control.clone(), window, cx);
            }))
            // Only the button of the custom paths is at the left edge of its card.
            .children(popup.map(|popup| div().absolute().top_0().w(px(POPUP_WIDTH)).map(|place| if add { place.left_0() } else { place.right_0() }).child(below(28., popup))))
    }

    fn xcode_icon_button(&self, control: Control, icon: &str, color: Rgba, label: String, framed: Option<&Control>, cx: &mut Context<Self>) -> Stateful<Div> {
        let hover = self.color("toolbar.hoverBackground");
        self.xcode_control(control, label, self.icon(icon, 22., 16., color).border_color(transparent()), framed, cx).hover(move |button| button.bg(hover))
    }

    fn xcode_button(&self, control: Control, label: &'static str, framed: Option<&Control>, cx: &mut Context<Self>) -> Stateful<Div> {
        self.xcode_named_button(control, label, label.into(), framed, cx)
    }

    /// A button whose text needs its row to make sense.
    fn xcode_named_button(&self, control: Control, text: &'static str, label: String, framed: Option<&Control>, cx: &mut Context<Self>) -> Stateful<Div> {
        let hover = self.color("button.secondaryHoverBackground");
        let button = div()
            .h(px(26.))
            .px(px(self.button_padding(12., 26.)))
            .flex()
            .items_center()
            // The Islands themes give a secondary button the color of the card.
            .border_color(self.settings_divider())
            .bg(self.color("button.secondaryBackground"))
            .text_color(self.color("button.secondaryForeground"))
            .child(text);
        self.xcode_control(control, label, button, framed, cx).rounded(px(self.button_radius(4.))).hover(move |button| button.bg(hover))
    }

    /// A control that is there and cannot be pressed now; `reason` says why.
    fn xcode_disabled_button(&self, selector: &'static str, text: &'static str, reason: Option<String>) -> Stateful<Div> {
        div()
            .id(selector)
            .debug_selector(move || selector.into())
            .role(gpui::Role::Button)
            .aria_label(text)
            .aria_disabled(true)
            .when_some(reason, |button, reason| button.aria_description(reason))
            .flex_none()
            .h(px(26.))
            .px(px(self.button_padding(12., 26.)))
            .flex()
            .items_center()
            .rounded(px(self.button_radius(4.)))
            .border_1()
            .border_color(self.settings_divider())
            .text_color(self.color("disabledForeground"))
            .child(text)
    }

    /// The button Enter presses.
    fn xcode_primary_button(&self, control: Control, text: &'static str, framed: Option<&Control>, cx: &mut Context<Self>) -> Stateful<Div> {
        let hover = self.color("button.hoverBackground");
        let button = div()
            .h(px(26.))
            .px(px(self.button_padding(12., 26.)))
            .flex()
            .items_center()
            .border_color(self.theme.color("contrastBorder").unwrap_or(transparent()))
            .bg(self.color("button.background"))
            .text_color(self.color("button.foreground"))
            .child(text);
        self.xcode_control(control, text, button, framed, cx).rounded(px(self.button_radius(4.))).hover(move |button| button.bg(hover))
    }

    fn xcode_popup(&self, popup: &XcodePopup, cx: &mut Context<Self>) -> AnyElement {
        let dimmed = self.color("descriptionForeground");
        let facts = popup.facts.iter().map(|(name, value)| div().flex().gap(px(8.)).child(div().w(px(70.)).flex_none().text_color(dimmed).child(*name)).child(div().flex_1().min_w_0().child(value.clone())));
        let facts = (!popup.facts.is_empty()).then(|| div().px(px(14.)).py(px(8.)).flex().flex_col().gap(px(4.)).children(facts));
        let items = popup.items.iter().enumerate().map(|(index, item)| {
            let active = popup.highlighted == index;
            let choice = item.choice.clone();
            let row = div()
                .id(("xcode-choice", index))
                .debug_selector(|| format!("xcode-choice-{}", item.label))
                .role(gpui::Role::MenuItem)
                .aria_label(format!("{} {}", item.label, item.note).trim_end().to_owned())
                .aria_selected(item.checked)
                .mx(px(6.))
                .px(px(8.))
                .py(px(4.))
                .flex()
                .items_center()
                .gap(px(8.))
                .rounded(px(self.ui_radius(4.)))
                .cursor_pointer()
                .map(|row| match active {
                    true => row.bg(self.color("list.activeSelectionBackground")).text_color(self.foreground_or("list.activeSelectionForeground")),
                    false => row.hover(|row| row.bg(self.color("list.hoverBackground"))),
                })
                .child(div().w(px(14.)).flex_none().when(item.checked, |mark| mark.child(self.icon("check", 14., 14., self.foreground_or("icon.foreground")))))
                .child(div().flex_1().min_w_0().child(div().truncate().child(item.label.clone())).when(!item.note.is_empty(), |text| text.child(div().text_size(px(12.)).when(!active, |note| note.text_color(dimmed)).child(item.note.clone()))))
                .on_click(cx.listener(move |workbench, _, window, cx| {
                    cx.stop_propagation();
                    workbench.choose_xcode(choice.clone(), window, cx);
                }));
            div().when(item.starts_group, |group| group.child(self.xcode_line().my(px(6.)))).child(row)
        });
        let items = (!popup.items.is_empty()).then(|| div().id("xcode-choices").role(gpui::Role::Menu).py(px(6.)).when(facts.is_some(), |items| items.border_t_1().border_color(self.settings_divider())).children(items.collect::<Vec<_>>()));
        let question = popup.question.map(|question| {
            let (title, placeholder) = match question {
                Question::CacheLimit => ("Limit in Gigabytes", "40"),
                Question::SharedFolder => ("Shared Folder Name", "Build"),
                Question::PathName => ("Name of the Custom Path", "VENDOR_ROOT"),
            };
            div()
                .p(px(10.))
                .flex()
                .flex_col()
                .gap(px(6.))
                .child(title)
                .child(self.popup_field(placeholder, None, cx))
                .children(popup.error.map(|error| div().text_color(self.color("errorForeground")).child(error)))
        });
        self.popup_card(POPUP_WIDTH, cx).debug_selector(|| "xcode-popup".into()).font_weight(FontWeight::NORMAL).children(facts).children(items).children(question).into_any_element()
    }

    /// Text that gives way to the controls beside it.
    fn xcode_text(&self, text: impl Into<SharedString>, dimmed: bool) -> Div {
        div().min_w_0().truncate().when(dimmed, |element| element.text_color(self.color("descriptionForeground"))).child(text.into())
    }
}

/// The problem or the cards of a loaded page.
fn split(value: Result<Vec<AnyElement>, &Problem>) -> (Option<&Problem>, Option<Vec<AnyElement>>) {
    match value {
        Ok(cards) => (None, Some(cards)),
        Err(problem) => (Some(problem), None),
    }
}

fn problem_text(problem: &Problem) -> (&'static str, &str) {
    match problem {
        Problem::NoXcode => ("No Xcode Found", "Install Xcode from the App Store, or choose one in the Application Path setting of the Xcode page."),
        Problem::Failed(message) => ("Xcode's Tools Did Not Answer", message),
    }
}

fn is_busy(component: &Component, downloads: &HashMap<String, Download>, deleting: &HashSet<String>) -> bool {
    let id = component.id();
    downloads.contains_key(&id) || deleting.contains(&id)
}
