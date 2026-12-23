//! The data sources of a chat: which databases there are, how one is attached or connected, and its chip.
//! `data.rs` asks the attached sources.
use super::super::{HoverContent, HoverOptions};
use super::actions::Pick;
use super::card::one_line;
use super::data::{COMMAND, SOURCES_TIMEOUT, answer, resolve};
use super::*;
use agent_runtime::Source;
use futures::future::{Either, select};
use gpui::{Div, Role, Stateful};
use serde_json::{Value, json};

const OPEN: &str = "rscode.databases.open";
pub(super) const MAX_SOURCES: usize = 4;
const MAX_DRAFT: usize = 16 * 1024;
const SHARED: &str = "Shared chats cannot use a data source. Start a private chat with New Chat.";
const BUSY: &str = "Stop the request before you change its data sources.";
const ROUNDS: &str = "Stop Review Until Approved before you change the data sources of this chat.";
const LOADING: &str = "Wait until this chat is ready before you change its data sources.";
const UNTRUSTED: &str = "Trust the workspace before adding a data source.";

#[derive(Clone, Debug, Default)]
pub(super) struct Sources {
    pub connected: Vec<Source>,
    /// The project's connections that are not open now, recent first. An older extension has none.
    pub saved: Vec<Source>,
    /// The object in the active tab of the Databases extension.
    pub open: Option<(String, String)>,
}

pub(super) struct Connecting {
    pub source: Source,
    /// Names this attempt, so an answer after a removal or a second attempt changes nothing.
    id: u64,
}

/// The offer under one notice. A later notice hides it.
pub(super) struct Reconnect {
    notice: String,
    source: Source,
    /// The card to run instead of attaching the source.
    card: Option<u64>,
}

pub(super) enum Choice {
    Attach(Source),
    Connect(Source),
    Open,
}

/// A source as another process names it: bounded, on one line, without characters that hide something.
pub(super) fn parse(value: &Value) -> Option<Source> {
    let text = |key: &str, limit: usize| {
        let text = value[key].as_str()?;
        (!text.trim().is_empty() && text.len() <= limit && !text.contains(agent_runtime::hidden)).then_some(text)
    };
    let engine = text("engine", 40)?;
    let production = &value["production"];
    (engine.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') && (production.is_null() || production.is_boolean())).then_some(())?;
    Some(Source {
        id: text("id", 1024)?.to_owned(),
        name: one_line(text("name", 1024)?, 80),
        engine: engine.to_owned(),
        production: production == true,
        alias: String::new(),
    })
}

impl Session {
    pub(super) fn offer_reconnect(&mut self, notice: String, source: Source, card: Option<u64>) {
        self.notice = Some(notice.clone());
        self.reconnect = Some(Reconnect { notice, source, card });
    }

    pub(super) fn can_reconnect(&self) -> bool {
        self.reconnect.as_ref().is_some_and(|offer| self.notice.as_ref() == Some(&offer.notice))
    }

    /// What has to end before a source can change. The user agreed to what goes out by the sources as they are, also
    /// while a message is only being made.
    fn source_busy(&self) -> Option<&'static str> {
        if self.rounds.is_some() {
            Some(ROUNDS)
        } else if self.job.is_some() {
            Some(BUSY)
        } else {
            self.loading.then_some(LOADING)
        }
    }

    /// Why the source cannot change now.
    fn source_lock(&self) -> Option<&'static str> {
        if self.shared.is_some() { Some(SHARED) } else { self.source_busy() }
    }

    /// Adds a database, or takes the new login of one that is there. The reason why not, else.
    pub(super) fn add_source(&mut self, mut source: Source) -> Result<(), String> {
        let known = self.sources.iter().position(|attached| attached.id == source.id);
        if let Some(index) = known.or_else(|| self.sources.iter().position(|attached| attached.same(&source))) {
            source.alias = std::mem::take(&mut self.sources[index].alias);
            self.sources[index] = source;
            return Ok(());
        }
        if self.sources.len() >= MAX_SOURCES {
            return Err(format!("A chat holds up to {MAX_SOURCES} data sources. Remove one to add {}.", source.name));
        }
        self.aliases += 1;
        source.alias = format!("db{}", self.aliases);
        self.sources.push(source);
        Ok(())
    }

    /// The attached sources with these ids, `None` when one is gone.
    pub(super) fn attached(&self, ids: &[String]) -> Option<Vec<Source>> {
        ids.iter().map(|id| self.sources.iter().find(|source| source.id == *id).cloned()).collect()
    }

    /// A new chat nobody touched.
    fn blank(&self, project: &[super::project::Known]) -> bool {
        self.available()
            && self.turns.is_empty()
            && self.input.value.is_empty()
            && self.attachments.is_empty()
            && self.sources.iter().all(|source| project.iter().any(|known| known.holds(source)))
            && self.connecting.is_none()
            && self.root.is_none()
            && self.shared.is_none()
            && self.title.is_none()
            && self.detail.is_none()
            && !self.pending_history
    }
}

impl Workbench {
    pub(super) fn databases_available(&self) -> bool {
        self.commands.get(OPEN).is_some() || self.host.activation_events.contains(&format!("onCommand:{OPEN}"))
    }

    /// The connected and the saved databases, none when the extension does not answer. It starts for this question,
    /// so a saved connection shows before the Databases panel was ever open.
    pub(super) fn agent_sources(&mut self, cx: &mut Context<Self>) -> impl Future<Output = Sources> + use<> {
        let event = format!("onCommand:{COMMAND}");
        let activation = self.host.activation_events.contains(&event).then(|| self.host.activate_by_event(&event));
        let mut limit = cx.background_executor().timer(SOURCES_TIMEOUT);
        let (wb, app) = (cx.weak_entity(), cx.to_async());
        async move {
            if let Some(activation) = activation
                && let Either::Right(_) = select(activation, &mut limit).await
            {
                return Sources::default();
            }
            let Ok(reply) = wb.read_with(&app, |wb, _| wb.call_agent_data(json!({ "type": "sources" }))) else {
                return Sources::default();
            };
            let Ok(reply) = answer(reply, limit).await else { return Sources::default() };
            let list = |key: &str| reply[key].as_array().into_iter().flatten().take(100).filter_map(parse).collect();
            Sources {
                connected: list("sources"),
                saved: list("saved"),
                open: reply["active"]["source"].as_str().zip(reply["active"]["object"].as_str()).map(|(source, name)| (source.to_owned(), name.to_owned())),
            }
        }
    }

    /// Asks for the first screen of an empty chat. Its rows never ask on their own.
    pub(super) fn refresh_agent_sources(&mut self, cx: &mut Context<Self>) {
        self.refresh_agent_host(cx);
        if !self.workspace_trust.is_trusted() || !self.databases_available() || !self.agent_chat.active().turns.is_empty() {
            return;
        }
        let sources = self.agent_sources(cx);
        cx.spawn(async move |wb, cx| {
            let sources = sources.await;
            let _ = wb.update(cx, |wb, cx| {
                wb.agent_chat.sources = sources;
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn attach_agent_source(&mut self, source: Source) {
        let session = self.agent_chat.active_mut();
        if let Some(reason) = session.source_lock() {
            session.notice = Some(reason.into());
            return;
        }
        session.notice = session.add_source(source).err();
    }

    pub(super) fn remove_agent_source(&mut self, id: &str) {
        let session = self.agent_chat.active_mut();
        if let Some(reason) = session.source_busy() {
            session.notice = Some(reason.into());
            return;
        }
        session.sources.retain(|source| source.id != id);
        session.notice = None;
        self.decline_agent_source(id);
    }

    /// The picker's rows for data, a way to the Databases panel when there is nothing else.
    pub(super) fn agent_data_rows(&self, sources: Sources) -> Vec<(String, String, Choice)> {
        let attached = &self.agent_chat.active().sources;
        let new = |source: &Source| !attached.iter().any(|known| known.id == source.id || known.same(source));
        let production = |source: &Source| if source.production { " · Production" } else { "" };
        let mut rows = Vec::new();
        for source in sources.connected.into_iter().filter(new) {
            let detail = format!("Add Data Source · {}{}", source.engine_label(), production(&source));
            rows.push((source.name.clone(), detail, Choice::Attach(source)));
        }
        for source in sources.saved.into_iter().filter(new) {
            let detail = format!("Connect and Add · {}{}", source.engine_label(), production(&source));
            rows.push((source.name.clone(), detail, Choice::Connect(source)));
        }
        if rows.is_empty() && self.databases_available() {
            rows.push(("Connect a Database...".into(), "Open Databases".into(), Choice::Open));
        }
        rows
    }

    pub(super) fn choose_agent_data(&mut self, choice: Choice, window: &mut Window, cx: &mut Context<Self>) {
        match choice {
            Choice::Attach(source) => self.attach_agent_source(source),
            Choice::Connect(source) => self.connect_agent_source(source, true, None, window, cx),
            Choice::Open => drop(self.execute_command(OPEN, Vec::new(), window, cx)),
        }
        cx.notify();
    }

    pub(super) fn pick_agent_source(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let session = self.agent_chat.active();
        let full = format!("A chat holds up to {MAX_SOURCES} data sources. Remove one to add another.");
        let refusal = if !self.workspace_trust.is_trusted() {
            Some(UNTRUSTED)
        } else if session.sources.len() >= MAX_SOURCES {
            Some(full.as_str())
        } else if !self.databases_available() {
            Some("The Databases extension is not available.")
        } else {
            session.source_lock()
        };
        if let Some(reason) = refusal {
            self.agent_chat.active_mut().notice = Some(reason.into());
            cx.notify();
            return;
        }
        let sources = self.agent_sources(cx);
        let wb = cx.weak_entity();
        let app = cx.to_async();
        let rows = async move {
            let sources = sources.await;
            wb.read_with(&app, |wb, _| wb.agent_data_rows(sources)).unwrap_or_default()
        };
        let pick = Pick {
            title: "Add Data Source".into(),
            placeholder: "Search databases",
            loading: true,
            decorate: |_, item| item.icon = Some("database".into()),
            section: |_| None,
            anchor: Some((super::actions::TOOLS, "agents-context")),
            question: false,
        };
        self.agent_pick_with(pick, Vec::new(), rows, window, cx, |wb, choice, window, cx| {
            wb.choose_agent_data(choice, window, cx)
        });
    }

    /// Connects `source` and attaches it, or runs the card that needs it. A `saved` one connects at once, another is
    /// looked up first: its login may be new, or its connection closed.
    pub(super) fn connect_agent_source(&mut self, source: Source, saved: bool, card: Option<u64>, window: &mut Window, cx: &mut Context<Self>) {
        let trusted = self.workspace_trust.is_trusted();
        let session = self.agent_chat.active_mut();
        let refusal = if trusted {
            session.source_lock().filter(|_| card.is_none())
        } else {
            Some(UNTRUSTED)
        };
        if let Some(reason) = refusal {
            session.notice = Some(reason.into());
            cx.notify();
            return;
        }
        let id = next_permission();
        session.connecting = Some(Connecting { source: source.clone(), id });
        session.notice = None;
        let origin = session.generation.clone();
        cx.notify();
        let sources = (!saved).then(|| self.agent_sources(cx));
        cx.spawn_in(window, async move |wb, cx| {
            let mut wanted = source;
            if let Some(sources) = sources {
                let sources = sources.await;
                if let Some(found) = resolve(&sources.connected, &wanted) {
                    let _ = wb.update_in(cx, |wb, window, cx| wb.agent_source_connected(&origin, id, Ok(Some(found)), card, window, cx));
                    return;
                }
                let Some(found) = resolve(&sources.saved, &wanted) else {
                    let _ = wb.update_in(cx, |wb, window, cx| {
                        let open = wb.databases_available() && Self::owns_window_focus(window, cx);
                        let notice = format!("Connect {} in Databases, then add it again.", wanted.name);
                        if wb.agent_source_connected(&origin, id, Err(notice), card, window, cx) && open {
                            drop(wb.execute_command(OPEN, Vec::new(), window, cx));
                        }
                    });
                    return;
                };
                wanted = found;
            }
            let request = wb.update(cx, |wb, _| {
                let waits = wb.agent_chat.chats.iter().any(|s| s.connecting.as_ref().is_some_and(|c| c.id == id));
                (waits && wb.workspace_trust.is_trusted()).then(|| wb.call_agent_data(json!({ "type": "connect", "saved": wanted.id })))
            });
            let Ok(Some(reply)) = request else { return };
            // It waits for a password, so only the person ends it.
            let result = match answer(reply, futures::future::pending()).await {
                Ok(reply) if reply["cancelled"] == true => Ok(None),
                Ok(reply) => parse(&reply["source"])
                    .map(Some)
                    .ok_or_else(|| "The database connection is unavailable.".to_owned()),
                Err(failure) => Err(failure.into_texts().0),
            };
            let _ = wb.update_in(cx, |wb, window, cx| wb.agent_source_connected(&origin, id, result, card, window, cx));
        })
        .detach();
    }

    /// False when nobody waits for this connection any more. `None` is a cancelled password.
    fn agent_source_connected(
        &mut self,
        origin: &Arc<()>,
        id: u64,
        result: Result<Option<Source>, String>,
        card: Option<u64>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let trusted = self.workspace_trust.is_trusted();
        let active = Arc::ptr_eq(origin, &self.agent_chat.active().generation);
        let session = self.agent_chat.chats.iter_mut().find(|s| Arc::ptr_eq(&s.generation, origin));
        let Some(session) = session.filter(|s| s.connecting.as_ref().is_some_and(|c| c.id == id)) else {
            return false;
        };
        session.connecting = None;
        match result {
            // Cancelling takes back the suggestion that asked for the connection.
            Ok(None) => session.forget_suggestion(),
            Ok(_) if !trusted => session.notice = Some(UNTRUSTED.into()),
            Ok(Some(source)) => match card {
                Some(card) => self.run_agent_card(card, cx).detach(),
                None => match session.source_lock() {
                    Some(reason) => session.notice = Some(reason.into()),
                    None => session.notice = session.add_source(source).err(),
                },
            },
            Err(error) => session.notice = Some(error),
        }
        self.refresh_agent_sources(cx);
        if active && Self::owns_window_focus(window, cx) && self.quick_inputs.current().is_none() && self.panel_view_visible(PANEL) {
            self.focus_agent_chat(window, cx);
        }
        cx.notify();
        true
    }

    pub(super) fn reconnect_agent_source(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let session = self.agent_chat.active_mut();
        if session.can_reconnect()
            && let Some(offer) = session.reconnect.take()
        {
            self.connect_agent_source(offer.source, false, offer.card, window, cx);
        }
    }

    /// `_isle.agents.askData`, which any extension can run: it fills a draft and stops there. The request is
    /// checked again before it is sent, against what the Databases extension itself says about the source.
    pub(super) fn ask_agent_data(&mut self, request: Option<&Value>, window: &mut Window, cx: &mut Context<Self>) -> Outcome {
        let parsed = request.and_then(|request| {
            let text = request["text"].as_str().filter(|text| text.len() <= MAX_DRAFT)?;
            Some((parse(&request["source"])?, text))
        });
        let Some((source, text)) = parsed else {
            return Outcome::error("Invalid data question.");
        };
        if !self.workspace_trust.is_trusted() {
            return Outcome::error("Trust the workspace to ask about its data.");
        }
        let text: String = text.replace("\r\n", "\n").chars().filter(|&c| !agent_runtime::hidden(c)).collect();
        self.open_agent_chat(window, cx);
        let provider = self.agent_chat.active().provider;
        if !self.agent_chat.active().blank(&self.agent_chat.project) && !self.agent_chat.add(provider) {
            return Outcome::error("Agents cannot open another chat now.");
        }
        self.attach_agent_source(source);
        self.agent_chat.edit_input(|input| input.set_value(text));
        self.focus_agent_chat(window, cx);
        cx.notify();
        Outcome::done()
    }

    /// The mark of a source whose rows deserve a second look, in the theme's warning color.
    pub(super) fn agent_production_label(&self, id: impl Into<SharedString>) -> Div {
        let id = id.into();
        let color = self.foreground_or("editorWarning.foreground");
        div()
            .debug_selector(move || id.to_string())
            .flex_none()
            .px(px(5.))
            .rounded(px(self.ui_radius(2.)))
            .border_1()
            .border_color(crate::theme::color_mix(color, 0.5, gpui::transparent_black().into()))
            .text_size(px(10.))
            .line_height(px(14.))
            .text_color(color)
            .child("Production")
    }

    /// The box of every chip above the message field.
    pub(super) fn agent_chip(&self) -> Div {
        div()
            .flex()
            .flex_none()
            .max_w_full()
            .h(px(super::view::CONTROL))
            .items_center()
            .rounded(px(self.ui_radius(4.)))
            .pl_1()
            .text_size(px(12.))
            .text_color(self.foreground_or("foreground"))
            .bg(self.color("toolbar.hoverBackground"))
            .when_some(self.theme.color("contrastBorder"), |chip, border| chip.border_1().border_color(border))
    }

    pub(super) fn agent_source_chip(&self, index: usize, source: &Source, cx: &mut Context<Self>) -> Div {
        let label: SharedString = format!("{} · {}", source.name, source.engine_label()).into();
        let granted = self.agent_reads_granted(std::slice::from_ref(source));
        let mut help = format!("{label}\nThe agent can read table names and columns. {}", if granted { "It reads rows without asking." } else { "It asks before each query." });
        let mut name = format!("Data Source · {label}");
        if source.production {
            help.push_str("\nProduction. Rows are shared for one query at a time.");
            name.push_str(" · Production");
        }
        let busy = self.agent_chat.active().source_busy();
        let locked = busy.is_some();
        let hint = busy.unwrap_or("Remove Data Source");
        let part = |name: &str| SharedString::from(if index == 0 { name.to_owned() } else { format!("{name}-{index}") });
        let (chip, removed) = (part("agents-source"), source.id.clone());
        let revoked = source.clone();
        let grant = granted.then(|| {
            self.chip_button("agents-source-granted", "Reads Allowed", false, cx, move |wb, _, cx| {
                wb.set_agent_reads(std::slice::from_ref(&revoked), false);
                cx.notify();
            })
            .child(self.hover_target("agents-source-granted", HoverContent::Text("Ask Before Each Query Again".into()), HoverOptions::element()))
        });
        self.agent_chip()
            .child(
                div()
                    .id(chip.clone())
                    .debug_selector({
                        let chip = chip.clone();
                        move || chip.to_string()
                    })
                    .role(Role::Label)
                    .aria_label(name)
                    .flex()
                    .items_center()
                    .gap_1()
                    .min_w_0()
                    .child(self.icon("database", 18., 14., self.foreground_or("textLink.foreground")))
                    .child(div().min_w_0().max_w(px(200.)).truncate().child(label))
                    .children(source.production.then(|| self.agent_production_label(part("agents-source-production"))))
                    .child(self.hover_target(chip, HoverContent::Text(help), HoverOptions::element())),
            )
            .children(grant)
            .child(
                self.agent_chip_remove(part("agents-source-remove"), "Remove Data Source", hint, locked)
                    .on_click(cx.listener(move |wb, _, _, cx| {
                        wb.remove_agent_source(&removed);
                        cx.notify();
                    })),
            )
    }

    pub(super) fn agent_connecting_chip(&self, connecting: &Connecting, cx: &mut Context<Self>) -> Div {
        let label: SharedString = format!("Connecting to {}…", connecting.source.name).into();
        let muted = self.foreground_or("descriptionForeground");
        self.agent_chip()
            .child(
                div()
                    .id("agents-connecting")
                    .debug_selector(|| "agents-connecting".into())
                    .role(Role::Status)
                    .aria_label(label.clone())
                    .flex()
                    .items_center()
                    .gap_1()
                    .min_w_0()
                    .text_color(muted)
                    .child(self.icon("database", 18., 14., muted))
                    .child(div().min_w_0().max_w(px(240.)).truncate().child(label)),
            )
            .child(
                self.agent_chip_remove("agents-connecting-remove".into(), "Stop Waiting", "Stop Waiting", false)
                    .on_click(cx.listener(|wb, _, _, cx| {
                        wb.agent_chat.active_mut().connecting = None;
                        cx.notify();
                    })),
            )
    }

    fn agent_chip_remove(&self, id: SharedString, label: &'static str, hint: &'static str, disabled: bool) -> Stateful<Div> {
        let hover = self.color("toolbar.hoverBackground");
        let color = self.foreground_or(if disabled { "disabledForeground" } else { "foreground" });
        div()
            .id(id.clone())
            .debug_selector({
                let id = id.clone();
                move || id.to_string()
            })
            .role(Role::Button)
            .aria_label(label)
            .aria_disabled(disabled)
            .flex_none()
            .rounded(px(self.ui_radius(3.)))
            .when(!disabled, |button| button.cursor_pointer().hover(move |button| button.bg(hover)))
            .child(self.icon("close", 22., 12., color))
            .child(self.hover_target(id, HoverContent::Text(hint.into()), HoverOptions::element()))
    }
}
