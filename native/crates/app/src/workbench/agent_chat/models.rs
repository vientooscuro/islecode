//! The menu of the models, under its button: what each one is for, and how long it thinks.
use super::actions::{BAR, Pick};
use super::agent_runtime::{Generation, Model, model_name};
use super::*;
use crate::quick_input::{Entry, Item, Kind, Look, Popover, QuickInput};
use gpui::{Div, FontWeight, Role};

/// The levels every model takes, until the catalog tells more.
const COMMON: [&str; 3] = ["low", "medium", "high"];
const DEFAULT: i64 = 0;
const EXACT: i64 = 1;
/// The handle of the first model of the catalog.
const FIRST: i64 = 2;

/// The models of one agent as a menu.
struct ModelMenu {
    provider: Provider,
    chosen: Option<String>,
    has_history: bool,
    title: Option<String>,
    popover: Popover,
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
        let provider = session.provider;
        let menu = ModelMenu {
            provider,
            chosen: session.model.clone(),
            has_history: provider == Provider::Local && session.turns.iter().any(|turn| turn.complete),
            title: None,
            popover: Popover {
                look: Look::Models,
                anchor: Some((BAR, "agents-model")),
            },
        };
        self.agent_model_menu(menu, window, cx, move |wb, handle, window, cx| match handle {
            DEFAULT => wb.change_agent_model(None),
            EXACT => wb.ask_agent_model(provider, window, cx, |wb, model, _, _| wb.change_agent_model(Some(model))),
            handle => {
                if let Some(model) = wb.agent_model_at(provider, handle) {
                    let same_level = wb.agent_effort(wb.agent_chat.active()).and_then(|level| model.variant(level));
                    let id = same_level.unwrap_or(&model.id).to_owned();
                    wb.change_agent_model(Some(id));
                }
            }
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
        let menu = ModelMenu {
            provider,
            chosen: chosen.clone(),
            has_history: false,
            title: Some(title),
            popover: Popover { look: Look::Menu, anchor: None },
        };
        self.agent_model_menu(menu, window, cx, move |wb, handle, window, cx| match handle {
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

    /// Opens at once, and the catalog fills it. `accept` gets the handle of a row.
    fn agent_model_menu(&mut self, menu: ModelMenu, window: &mut Window, cx: &mut Context<Self>, accept: impl FnOnce(&mut Self, i64, &mut Window, &mut Context<Self>) + 'static) {
        let ModelMenu { provider, chosen, has_history, title, popover } = menu;
        let origin = self.agent_chat.active().generation.clone();
        let cli = self.guest_cli(provider, cx);
        if !self.agent_chat.models[provider as usize].as_ref().is_some_and(|(source, _)| *source == cli) {
            self.agent_chat.models[provider as usize] = None;
        }
        let loaded = self.agent_chat.models[provider as usize].is_some();
        let mut input = QuickInput::new(0, Kind::QuickPick);
        input.title = title;
        input.placeholder = Some("Search models".into());
        input.match_on_detail = true;
        input.busy = !loaded;
        input.popover = Some(popover);
        input.set_items(entries(self.agent_models(provider), provider, chosen.as_deref(), has_history));
        let picked = self.choose(input, window, cx);
        let id = self.quick_inputs.current().map(|input| input.id);
        if !loaded {
            let (origin, source) = (origin.clone(), cli.clone());
            let models = cx.background_spawn(async move { agent_runtime::models(provider, source) });
            cx.spawn_in(window, async move |wb, cx| {
                let models = models.await;
                let _ = wb.update_in(cx, |wb, window, cx| {
                    if !Arc::ptr_eq(&origin, &wb.agent_chat.active().generation) || cli != wb.guest_cli(provider, cx) {
                        return;
                    }
                    match models {
                        Ok(models) => wb.agent_chat.models[provider as usize] = Some((cli, models)),
                        Err(error) => wb.agent_chat.active_mut().notice = Some(error),
                    }
                    let items = entries(wb.agent_models(provider), provider, chosen.as_deref(), has_history);
                    if let Some(input) = wb.quick_inputs.current_mut().filter(|input| Some(input.id) == id) {
                        // The active row stays, so Enter never takes one that just came.
                        let active = input.active_handles();
                        input.busy = false;
                        input.set_items(items);
                        if !active.is_empty() {
                            input.set_active_items(&active);
                        }
                        wb.flush_quick_input_events(window, cx);
                    }
                    cx.notify();
                });
            })
            .detach();
        }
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
            anchor: Some((BAR, "agents-model")),
            question: true,
        };
        self.agent_pick_with(pick, rows, std::future::ready(Vec::new()), window, cx, |wb, (effort, _), _, cx| wb.change_agent_effort(effort, cx));
    }

    /// The reasoning effort at the foot of the menu. A press keeps the menu open, so a model can follow.
    pub(in crate::workbench) fn agent_effort_bar(&self, cx: &mut Context<Self>) -> Div {
        let session = self.agent_chat.active();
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
        div()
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
            )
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
