//! The menu under the agent's button: the agents, the models of the chosen one and how long it thinks.
use super::actions::{Pick, TOOLS};
use super::agent_runtime::{Generation, Model, model_name};
use super::super::{HoverContent, HoverOptions};
use super::*;
use crate::quick_input::{Entry, Item, Kind, Look, Popover, QuickInput};
use gpui::{Div, FontWeight, Role};

/// The levels every model takes, until the catalog tells more.
const COMMON: [&str; 3] = ["low", "medium", "high"];
const DEFAULT: i64 = 0;
const EXACT: i64 = 1;
/// The handle of the first model of the catalog.
const FIRST: i64 = 2;

/// The button in the message field that says who answers.
pub(super) const BUTTON: (&str, &str) = (TOOLS, "agents-model");

/// The menu of models that shows now, to fill it when a catalog arrives.
pub(super) struct OpenMenu {
    /// The quick input it is.
    input: i64,
    /// The agent whose models it lists.
    provider: Provider,
    chosen: Option<String>,
    has_history: bool,
    /// It chooses for the chat, with the agents on top.
    own: bool,
}

pub(super) fn effort_name(effort: &str) -> String {
    match effort {
        // Cursor's ID that names no level.
        "" => "Default".into(),
        "xhigh" => "X-High".into(),
        other => {
            let mut letters = other.chars();
            letters.next().map(|first| first.to_ascii_uppercase().to_string() + letters.as_str()).unwrap_or_default()
        }
    }
}

/// The rows of the menu. What a provider calls old needs no second line: its section says it.
fn entries(models: &[Model], provider: Provider, chosen: Option<&str>, has_history: bool) -> Vec<Entry> {
    let mut entries = Vec::new();
    if provider != Provider::Local || !has_history {
        entries.push(Entry::Item(Item {
            handle: DEFAULT,
            label: if provider == Provider::Local { "First Available" } else { "CLI Default" }.into(),
            detail: Some(match provider {
                Provider::Local => "Use the first available model for this chat".into(),
                _ => format!("{} chooses the model", provider_name(provider)),
            }),
            picked: chosen.is_none(),
            ..Default::default()
        }));
    }
    let mut generation = None;
    for (index, model) in models.iter().enumerate() {
        if generation.replace(model.generation) != Some(model.generation) {
            entries.push(Entry::Separator(Some(
                match model.generation {
                    Generation::Latest => "Latest",
                    Generation::Previous => "Previous Generation",
                    Generation::Legacy => "Legacy",
                }
                .into(),
            )));
        }
        let latest = model.generation == Generation::Latest;
        let described = Some(model.description.clone()).filter(|text| !text.is_empty());
        entries.push(Entry::Item(Item {
            handle: FIRST + index as i64,
            label: model.name.clone(),
            detail: described.clone().filter(|_| latest),
            tooltip: Some(match (provider, described.filter(|_| !latest)) {
                (Provider::Local, _) => format!("{}/{}", model.description, model.name),
                (_, Some(text)) => format!("{}\n{text}", model.id),
                _ if !model.variants.is_empty() => model.variants.join("\n"),
                _ => model.id.clone(),
            }),
            picked: chosen.is_some_and(|id| model.holds(id)),
            ..Default::default()
        }));
    }
    entries.push(Entry::Separator(Some(if chosen.is_none_or(|id| models.iter().any(|model| model.holds(id))) { "" } else { "Entered by You" }.into())));
    if let Some(id) = chosen.filter(|id| !models.iter().any(|model| model.holds(id))) {
        entries.push(Entry::Item(Item {
            handle: -1,
            label: if provider == Provider::Local { local_model_name(id).into() } else { model_name(id) },
            detail: Some(id.to_owned()).filter(|id| provider != Provider::Local && *id != model_name(id)),
            picked: true,
            ..Default::default()
        }));
    }
    entries.push(Entry::Item(Item {
        handle: EXACT,
        label: "Enter Model ID...".into(),
        icon: Some("edit".into()),
        always_show: true,
        ..Default::default()
    }));
    entries
}

fn agent_selector(agent: Provider) -> &'static str {
    match agent {
        Provider::Codex => "agents-codex",
        Provider::Claude => "agents-claude",
        Provider::Cursor => "agents-cursor",
        Provider::Local => "agents-local",
    }
}

fn local_model_name(id: &str) -> &str {
    id.split_once('/').map_or(id, |(_, name)| name)
}

impl Workbench {
    fn agent_models(&self, provider: Provider) -> &[Model] {
        self.agent_chat.models[provider as usize].as_ref().map_or(&[], |(_, models)| models)
    }

    /// The chat's model in the catalog.
    fn agent_known_model(&self, session: &Session) -> Option<&Model> {
        let id = session.model.as_deref()?;
        self.agent_models(session.provider).iter().find(|model| model.holds(id))
    }

    /// The level the user chose. Cursor's follows from the model's ID.
    fn agent_effort<'a>(&'a self, session: &'a Session) -> Option<&'a str> {
        match session.provider {
            Provider::Cursor => self.agent_known_model(session)?.level(session.model.as_deref()?),
            _ => session.effort.as_deref(),
        }
    }

    /// The name of the chat's model, by the catalog where it is loaded.
    pub(super) fn agent_model_label(&self, session: &Session) -> String {
        let Some(id) = &session.model else { return "Default Model".into() };
        let known = self.agent_known_model(session);
        if session.provider == Provider::Local {
            return known.map_or_else(|| local_model_name(id).to_owned(), |model| format!("{}/{}", model.description, model.name));
        }
        known.map_or_else(|| model_name(id), |model| model.name.clone())
    }

    /// The name of a guest's model.
    pub(super) fn agent_guest_model(&self, provider: Provider, id: &str) -> String {
        match self.agent_models(provider).iter().find(|model| model.holds(id)) {
            Some(model) => model.name.clone(),
            None if provider == Provider::Local => local_model_name(id).to_owned(),
            None => model_name(id),
        }
    }

    /// The level to show after the name of the chat's model, where the user chose one.
    pub(super) fn agent_effort_label(&self, session: &Session) -> Option<String> {
        self.agent_effort(session).filter(|effort| !effort.is_empty()).map(effort_name)
    }

    /// The levels the chat's model takes. For a model the CLI chooses, those that all of them take.
    pub(super) fn agent_efforts(&self) -> Vec<String> {
        let session = self.agent_chat.active();
        if !session.provider.takes_effort() {
            return self.agent_known_model(session).map(|model| model.efforts.clone()).unwrap_or_default();
        }
        let models = self.agent_models(session.provider);
        let common = || COMMON.map(str::to_owned).to_vec();
        match &session.model {
            Some(id) => models.iter().find(|model| model.id == *id).map_or_else(common, |model| model.efforts.clone()),
            None => {
                let Some((first, rest)) = models.split_first() else { return common() };
                let shared = first.efforts.iter().filter(|effort| rest.iter().all(|model| model.efforts.contains(effort)));
                shared.cloned().collect()
            }
        }
    }

    pub(super) fn pick_agent_model(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let session = self.agent_chat.active();
        if !session.available() {
            return;
        }
        self.look_for_agents(false, cx);
        let provider = self.agent_chat.active().provider;
        let popover = Popover { look: Look::Models, anchor: Some(BUTTON) };
        self.agent_model_menu(provider, None, true, None, popover, window, cx, move |wb, handle, window, cx| {
            // The agent can be another one than when the menu opened.
            let provider = wb.agent_chat.menu.take().map_or(provider, |menu| menu.provider);
            if let Some(step) = super::setup::Step::of(handle) {
                return wb.run_agent_setup(step, provider, window, cx);
            }
            if provider != wb.agent_chat.active().provider {
                return;
            }
            match handle {
                DEFAULT => wb.change_agent_model(None),
                EXACT => wb.ask_agent_model(provider, window, cx, |wb, model, _, _| wb.change_agent_model(Some(model))),
                handle => {
                    if let Some(model) = wb.agent_model_at(provider, handle) {
                        let same_level = wb.agent_effort(wb.agent_chat.active()).and_then(|level| model.variant(level));
                        let id = same_level.unwrap_or(&model.id).to_owned();
                        wb.change_agent_model(Some(id));
                    }
                }
            }
        });
    }

    /// The agents as a list of their own, for the keyboard.
    pub(super) fn pick_chat_agent(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.look_for_agents(false, cx);
        let own = self.agent_chat.active().provider;
        let rows = super::AGENTS.map(|agent| {
            let detail = if agent == own { "Answers in this chat" } else if self.agent_ready(agent) { "Goes on with this chat" } else { "Not set up yet" };
            (provider_name(agent).to_owned(), detail.to_owned(), agent)
        });
        let pick = Pick {
            title: "Switch Agent".into(),
            placeholder: "Select an agent",
            loading: false,
            decorate: |agent: &Provider, item| item.icon = Some(super::answer::provider_icon(*agent).into()),
            section: |_| None,
            anchor: Some(BUTTON),
            question: true,
        };
        self.agent_pick_with(pick, rows.into(), std::future::ready(Vec::new()), window, cx, |wb, agent, window, cx| {
            if wb.agent_ready(agent) {
                return wb.switch_agent(agent, window, cx);
            }
            wb.pick_agent_model(window, cx);
            wb.press_agent_segment(agent, window, cx);
        });
    }

    /// The model of an agent that is a guest here, the CLI's own choice first.
    pub(super) fn pick_guest_model(
        &mut self,
        provider: Provider,
        chosen: Option<String>,
        title: String,
        window: &mut Window,
        cx: &mut Context<Self>,
        accept: impl FnOnce(&mut Self, Option<String>, &mut Window, &mut Context<Self>) + 'static,
    ) {
        let popover = Popover { look: Look::Menu, anchor: None };
        self.agent_model_menu(provider, chosen.clone(), false, Some(title), popover, window, cx, move |wb, handle, window, cx| match handle {
            DEFAULT => accept(wb, None, window, cx),
            EXACT => wb.ask_agent_model(provider, window, cx, move |wb, model, window, cx| accept(wb, Some(model), window, cx)),
            handle => {
                let model = wb.agent_model_at(provider, handle).map(|model| model.id.clone()).or(chosen);
                accept(wb, model, window, cx);
            }
        });
    }

    fn agent_model_at(&self, provider: Provider, handle: i64) -> Option<&Model> {
        self.agent_models(provider).get(usize::try_from(handle - FIRST).ok()?)
    }

    /// Asks for a model's ID. One of a wrong form is refused with a notice.
    fn ask_agent_model(&mut self, provider: Provider, window: &mut Window, cx: &mut Context<Self>, accept: impl FnOnce(&mut Self, String, &mut Window, &mut Context<Self>) + 'static) {
        let local = provider == Provider::Local;
        self.agent_ask(if local { "Server Name/Model ID" } else { "Model ID" }, "", window, cx, move |wb, value, window, cx| {
            let model = if local { agent_runtime::Server::entered_model(&wb.local_servers(), &value) } else { Some(value) };
            match model.filter(|model| agent_runtime::valid_model_for(provider, model)) {
                Some(model) => accept(wb, model, window, cx),
                None => wb.agent_chat.active_mut().notice = Some(if local { "Enter a configured server name followed by / and the model ID." } else { "Invalid model ID." }.into()),
            }
        });
    }

    /// Opens at once, and the catalog fills it. `accept` gets the handle of a row. `own` is the menu of the chat's agent.
    #[allow(clippy::too_many_arguments, reason = "what the menu shows and where")]
    fn agent_model_menu(&mut self, provider: Provider, chosen: Option<String>, own: bool, title: Option<String>, popover: Popover, window: &mut Window, cx: &mut Context<Self>, accept: impl FnOnce(&mut Self, i64, &mut Window, &mut Context<Self>) + 'static) {
        let origin = self.agent_chat.active().generation.clone();
        let mut input = QuickInput::new(0, Kind::QuickPick);
        input.title = title;
        input.placeholder = Some("Search models".into());
        input.match_on_detail = true;
        input.popover = Some(popover);
        let picked = self.choose(input, window, cx);
        if let Some(input) = self.quick_inputs.current().map(|input| input.id) {
            self.agent_chat.menu = Some(OpenMenu { input, provider, chosen, has_history: false, own });
        }
        self.load_agent_models(provider, window, cx);
        cx.spawn_in(window, async move |wb, cx| {
            let Some(handle) = picked.await.ok().and_then(Result::ok).and_then(|value| value.as_i64()) else { return };
            let _ = wb.update_in(cx, |wb, window, cx| {
                if !Self::owns_window_focus(window, cx) || !Arc::ptr_eq(&origin, &wb.agent_chat.active().generation) {
                    return;
                }
                accept(wb, handle, window, cx);
                cx.notify();
            });
        })
        .detach();
    }

    /// Reads the catalog of an agent unless it is there, and fills the menu that shows it.
    pub(super) fn load_agent_models(&mut self, provider: Provider, window: &mut Window, cx: &mut Context<Self>) {
        let cli = self.guest_cli(provider, cx);
        self.agent_chat.models[provider as usize].take_if(|(source, _)| *source != cli);
        if let Some(menu) = &mut self.agent_chat.menu
            && menu.own
        {
            menu.provider = provider;
        }
        self.refresh_agent_menu(cx);
        // Without a menu nobody looks at the list, and Cursor asks its server for it.
        if self.agent_chat.models[provider as usize].is_some() || !self.agent_ready(provider) || self.agent_menu_input().is_none() {
            return;
        }
        let source = cli.clone();
        let models = cx.background_spawn(async move { agent_runtime::models(provider, source) });
        cx.spawn_in(window, async move |wb, cx| {
            let models = models.await;
            let _ = wb.update_in(cx, |wb, window, cx| {
                if cli != wb.guest_cli(provider, cx) {
                    return;
                }
                match models {
                    Ok(models) => wb.agent_chat.models[provider as usize] = Some((cli, models)),
                    Err(error) => {
                        // The menu shows it instead of waiting for ever.
                        wb.agent_chat.models[provider as usize] = Some((cli, Vec::new()));
                        wb.agent_chat.active_mut().notice = Some(error);
                    }
                }
                wb.refresh_agent_menu(cx);
                wb.flush_quick_input_events(window, cx);
                cx.notify();
            });
        })
        .detach();
    }

    /// The menu, while it is the quick input that shows.
    fn agent_menu_input(&self) -> Option<&OpenMenu> {
        self.agent_chat.menu.as_ref().filter(|menu| self.quick_inputs.current().is_some_and(|input| input.id == menu.input))
    }

    /// Fills the open menu with what is known now.
    pub(super) fn refresh_agent_menu(&mut self, cx: &mut Context<Self>) {
        let Some(menu) = self.agent_menu_input() else { return };
        let (provider, own, id) = (menu.provider, menu.own, menu.input);
        let session = self.agent_chat.active();
        let (chosen, has_history) = match own && session.provider == provider {
            true => (session.model.clone(), provider == Provider::Local && session.turns.iter().any(|turn| turn.complete && turn.guest.is_none())),
            false => (menu.chosen.clone(), menu.has_history),
        };
        let loaded = self.agent_chat.models[provider as usize].is_some();
        // One that got ready while its setup showed has the chat only after a press.
        let ready = self.agent_ready(provider) && (!own || session.provider == provider);
        let items = if ready { entries(self.agent_models(provider), provider, chosen.as_deref(), has_history) } else { self.agent_setup_rows(provider) };
        if let Some(input) = self.quick_inputs.current_mut().filter(|input| input.id == id) {
            // The active row stays, so Enter never takes one that just came.
            let active = input.active_handles();
            input.busy = ready && !loaded;
            input.set_items(items);
            if !active.is_empty() {
                input.set_active_items(&active);
            }
        }
        self.redraw_quick_input(cx);
    }

    /// A press on an agent in the menu: the chat goes to it and its models show. One that is not ready shows its setup.
    fn press_agent_segment(&mut self, agent: Provider, window: &mut Window, cx: &mut Context<Self>) {
        if !self.agent_ready(agent) {
            if let Some(menu) = &mut self.agent_chat.menu {
                menu.provider = agent;
            }
            return self.refresh_agent_menu(cx);
        }
        if agent == self.agent_chat.active().provider {
            return self.load_agent_models(agent, window, cx);
        }
        self.switch_agent(agent, window, cx);
        // A question, or a reason why not, stands behind the menu.
        if self.agent_chat.active().provider != agent {
            drop(self.execute_command("workbench.action.closeQuickOpen", Vec::new(), window, cx));
        }
    }

    /// Alt with an arrow goes to the agent beside the one the menu shows.
    pub(in crate::workbench) fn agent_menu_key(&mut self, keystroke: &gpui::Keystroke, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let alt = gpui::Modifiers { alt: true, ..Default::default() };
        let step = match keystroke.key.as_str() {
            "left" => super::AGENTS.len() - 1,
            "right" => 1,
            _ => return false,
        };
        let Some(shown) = self.agent_menu_input().filter(|menu| menu.own && keystroke.modifiers == alt).map(|menu| menu.provider) else { return false };
        let at = super::AGENTS.iter().position(|agent| *agent == shown).unwrap_or_default();
        self.press_agent_segment(super::AGENTS[(at + step) % super::AGENTS.len()], window, cx);
        true
    }

    /// The agents over the models. The filled one has the models below.
    pub(in crate::workbench) fn agent_bar(&self, cx: &mut Context<Self>) -> gpui::Stateful<Div> {
        let shown = self.agent_menu_input().map_or(self.agent_chat.active().provider, |menu| menu.provider);
        let foreground = self.foreground_or("quickInput.foreground");
        let muted = self.foreground_or("descriptionForeground");
        let surface = self.color("quickInput.background");
        let segments = super::AGENTS.map(|agent| {
            let (selected, ready) = (agent == shown, self.agent_ready(agent));
            let id = agent_selector(agent);
            let (on, ink) = (self.color("quickInputList.focusBackground"), self.foreground_or("quickInputList.focusForeground"));
            let tint = if selected { ink } else if ready { self.agent_tint(agent) } else { muted };
            let label = if ready { provider_name(agent).to_owned() } else { format!("{} · Not Set Up", provider_name(agent)) };
            div()
                .id(id)
                .debug_selector(move || id.into())
                .role(Role::Tab)
                .aria_label(label.clone())
                .aria_selected(selected)
                .relative()
                .flex_1()
                .min_w_0()
                .h(px(44.))
                .flex()
                .flex_col()
                .items_center()
                .justify_center()
                .gap(px(2.))
                .rounded(px(8.))
                .cursor_pointer()
                .text_size(px(11.5))
                .line_height(px(14.))
                .text_color(if selected { ink } else if ready { foreground } else { muted })
                .map(|segment| if selected { segment.bg(on).font_weight(FontWeight::MEDIUM) } else { segment.hover(move |segment| segment.bg(crate::theme::color_mix(foreground, 0.08, surface))) })
                .child(self.icon(super::answer::provider_icon(agent), 18., 16., tint).when(!ready, |icon| icon.opacity(0.6)))
                .child(div().max_w_full().truncate().child(provider_name(agent)))
                .when(!ready, |segment| segment.child(self.hover_target(id, HoverContent::Text(label), HoverOptions::quick_input())))
                .on_mouse_down(gpui::MouseButton::Left, |_, window, _| window.prevent_default())
                .on_click(cx.listener(move |wb, _, window, cx| {
                    wb.press_agent_segment(agent, window, cx);
                    wb.redraw_quick_input(cx);
                }))
        });
        div()
            .id("agents-providers")
            .flex_none()
            .h(px(super::super::popover::AGENTS_HEIGHT - 8.))
            .mx(px(8.))
            .mb(px(8.))
            .p(px(2.))
            .gap(px(2.))
            .flex()
            .rounded(px(10.))
            .role(Role::TabList)
            .aria_label("Agent")
            .bg(crate::theme::color_mix(foreground, 0.05, surface))
            .children(segments)
    }

    pub(super) fn change_agent_model(&mut self, model: Option<String>) {
        let session = self.agent_chat.active_mut();
        if !session.available() {
            return;
        }
        if model.as_ref().is_some_and(|m| !agent_runtime::valid_model_for(session.provider, m)) {
            session.notice = Some("Invalid model ID.".into());
            return;
        }
        if session.model != model {
            session.model = model;
            if session.shared.is_none() {
                session.remote = None;
            }
            session.notice = None;
            // Another model may not know the level.
            let efforts = self.agent_efforts();
            let session = self.agent_chat.active_mut();
            session.effort.take_if(|effort| !efforts.contains(effort));
            self.store_agent_sessions();
        }
    }

    fn change_agent_effort(&mut self, effort: Option<String>, cx: &mut Context<Self>) {
        if self.agent_chat.active().provider == Provider::Cursor {
            let known = self.agent_known_model(self.agent_chat.active());
            if let Some(id) = known.and_then(|model| model.variant(effort.as_deref()?)).map(str::to_owned) {
                self.change_agent_model(Some(id));
            }
            cx.notify();
            return;
        }
        let session = self.agent_chat.active_mut();
        if session.available() && session.effort != effort {
            session.effort = effort;
            self.store_agent_sessions();
        }
        cx.notify();
    }

    /// The levels as a list of their own, for the keyboard.
    pub(super) fn pick_agent_effort(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let session = self.agent_chat.active();
        if !session.available() {
            return;
        }
        // Only the list tells Cursor's levels, and the menu loads it.
        if session.provider == Provider::Cursor && session.model.is_some() && self.agent_chat.models[Provider::Cursor as usize].is_none() {
            return self.pick_agent_model(window, cx);
        }
        let chosen = self.agent_effort(session);
        let efforts = self.agent_efforts();
        let mut rows = Vec::with_capacity(efforts.len() + 1);
        if session.provider != Provider::Cursor || efforts.is_empty() {
            rows.push(("Default".to_owned(), "The model's own level".to_owned(), (None, chosen.is_none())));
        }
        rows.extend(efforts.into_iter().map(|effort| {
            let picked = chosen == Some(effort.as_str());
            (effort_name(&effort), String::new(), (Some(effort), picked))
        }));
        let pick = Pick {
            title: "Reasoning Effort".into(),
            placeholder: "Select a reasoning effort",
            loading: false,
            decorate: |(_, picked): &(Option<String>, bool), item| item.picked = *picked,
            section: |_| None,
            anchor: Some(BUTTON),
            question: true,
        };
        self.agent_pick_with(pick, rows, std::future::ready(Vec::new()), window, cx, |wb, (effort, _), _, cx| wb.change_agent_effort(effort, cx));
    }

    /// The reasoning effort at the foot of the menu. A press keeps the menu open, so a model can follow. None under the
    /// setup of an agent that is not ready.
    pub(in crate::workbench) fn agent_effort_bar(&self, cx: &mut Context<Self>) -> Option<Div> {
        let session = self.agent_chat.active();
        if self.agent_menu_input().is_some_and(|menu| menu.provider != session.provider) {
            return None;
        }
        let foreground = self.foreground_or("quickInput.foreground");
        let muted = self.foreground_or("descriptionForeground");
        let surface = self.color("quickInput.background");
        let line = crate::theme::color_mix(foreground, 0.13, surface);
        let fixed = match session.provider {
            Provider::Cursor => Some("Set by the Model"),
            Provider::Local => Some("Set on the Server"),
            _ => None,
        };
        let chosen = self.agent_effort(session);
        let efforts = self.agent_efforts();
        let auto = (session.provider != Provider::Cursor || efforts.is_empty()).then_some(None);
        let levels = auto.into_iter().chain(efforts.into_iter().map(Some));
        let segments = levels.enumerate().map(|(index, effort)| {
            let selected = chosen == effort.as_deref();
            let label = effort.as_deref().map_or_else(|| fixed.unwrap_or("Auto").into(), effort_name);
            let (on, ink) = (self.color("quickInputList.focusBackground"), self.foreground_or("quickInputList.focusForeground"));
            div()
                .id(("agents-effort", index))
                .debug_selector(move || format!("agents-effort-{index}"))
                .role(Role::RadioButton)
                .aria_label(label.clone())
                .aria_selected(selected)
                .flex_1()
                .min_w_0()
                .h(px(24.))
                .flex()
                .items_center()
                .justify_center()
                .rounded(px(7.))
                .cursor_pointer()
                .text_size(px(12.))
                .line_height(px(16.))
                .text_color(if selected { ink } else { muted })
                .map(|segment| if selected { segment.bg(on).font_weight(FontWeight::MEDIUM) } else { segment.hover(move |segment| segment.text_color(foreground)) })
                .child(div().truncate().child(label))
                .on_mouse_down(gpui::MouseButton::Left, |_, window, _| window.prevent_default())
                .on_click(cx.listener(move |wb, _, _, cx| {
                    wb.change_agent_effort(effort.clone(), cx);
                    wb.redraw_quick_input(cx);
                }))
        });
        Some(div()
            .flex_none()
            .h(px(super::super::popover::EFFORT_HEIGHT))
            .mt(px(6.))
            .px(px(8.))
            .pt(px(7.))
            .border_t_1()
            .border_color(line)
            .flex()
            .flex_col()
            .gap(px(5.))
            .child(div().px(px(8.)).text_size(px(11.)).line_height(px(14.)).font_weight(FontWeight::SEMIBOLD).text_color(muted).child("Reasoning Effort"))
            .child(
                div()
                    .id("agents-efforts")
                    .role(Role::RadioGroup)
                    .aria_label("Reasoning Effort")
                    .flex()
                    .p(px(2.))
                    .gap(px(1.))
                    .rounded(px(9.))
                    .bg(crate::theme::color_mix(foreground, 0.07, surface))
                    .children(segments),
            ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn model(id: &str, generation: Generation) -> Model {
        Model {
            id: id.into(),
            name: id.to_uppercase(),
            description: format!("About {id}"),
            generation,
            efforts: vec!["low".into()],
            variants: Vec::new(),
        }
    }

    #[test]
    fn first_available_is_only_for_new_local_chats() {
        let automatic = |history| entries(&[], Provider::Local, None, history).iter().any(|row| matches!(row, Entry::Item(item) if item.handle == DEFAULT));
        assert!(automatic(false));
        assert!(!automatic(true));
    }

    #[test]
    fn the_menu_has_a_section_for_each_generation_and_marks_the_choice() {
        let models = [model("a", Generation::Latest), model("b", Generation::Legacy)];
        let shown = |chosen| {
            entries(&models, Provider::Codex, chosen, false)
                .into_iter()
                .map(|entry| match entry {
                    Entry::Item(item) => format!("{}{}{}", if item.picked { "*" } else { "" }, item.label, item.detail.map(|text| format!(" ({text})")).unwrap_or_default()),
                    Entry::Separator(label) => format!("-- {}", label.unwrap_or_default()),
                    Entry::Header(_) => unreachable!(),
                })
                .collect::<Vec<_>>()
        };
        assert_eq!(
            shown(Some("b")),
            ["CLI Default (Codex chooses the model)", "-- Latest", "A (About a)", "-- Legacy", "*B", "-- ", "Enter Model ID..."]
        );
        assert_eq!(shown(Some("own/model"))[5..], ["-- Entered by You", "*own/model", "Enter Model ID..."]);
        assert!(shown(None)[0].starts_with('*'));
    }

    #[test]
    fn efforts_read_as_words() {
        assert_eq!(["low", "xhigh", "max"].map(effort_name), ["Low", "X-High", "Max"]);
    }
}
