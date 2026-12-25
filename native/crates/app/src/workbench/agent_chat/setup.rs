//! An agent that is not ready yet: what is missing, and the way there. A command goes into a terminal and waits for the
//! user's Enter.
use super::*;
use crate::quick_input::{Entry, Item};

/// The search is not repeated within this time.
const FRESH: std::time::Duration = std::time::Duration::from_secs(4);
/// The handles of the rows, apart from those of the models.
const FIRST: i64 = -20;

/// A step of the setup, a row of the menu.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Step {
    Install,
    SignIn,
    AddServer,
    Ollama,
    LmStudio,
    TurnOn,
    /// It got ready while its setup showed.
    Use,
}

const STEPS: [Step; 7] = [Step::Install, Step::SignIn, Step::AddServer, Step::Ollama, Step::LmStudio, Step::TurnOn, Step::Use];

impl Step {
    pub(super) fn of(handle: i64) -> Option<Self> {
        STEPS.get(usize::try_from(handle - FIRST).ok()?).copied()
    }

    fn row(self, provider: Provider) -> Entry {
        let name = provider_name(provider);
        let (label, detail, icon) = match self {
            Self::Install => (format!("Install {name}..."), "Puts the command into a terminal".to_owned(), "cloud-download"),
            Self::SignIn => ("Sign In...".to_owned(), format!("Opens {name}'s sign-in from a terminal"), "account"),
            Self::AddServer => ("Add a Server...".to_owned(), "llama.cpp, vLLM or any other with the chat completions API".to_owned(), "add"),
            Self::Ollama => ("Get Ollama".to_owned(), "ollama.com · shows up here once it runs".to_owned(), "link-external"),
            Self::LmStudio => ("Get LM Studio".to_owned(), "lmstudio.ai · shows up here once its server runs".to_owned(), "link-external"),
            Self::TurnOn => (format!("Turn On {name}"), "It is off in Settings under Agents".to_owned(), "check"),
            Self::Use => (format!("Switch to {name}"), "It is ready and goes on with this chat".to_owned(), "arrow-swap"),
        };
        let handle = FIRST + STEPS.iter().position(|step| *step == self).unwrap_or_default() as i64;
        Entry::Item(Item { handle, label, detail: Some(detail), icon: Some(icon.into()), always_show: true, ..Default::default() })
    }
}

/// The command of a provider's own installer, as its documentation gives it.
fn install_command(provider: Provider) -> &'static str {
    match (provider, cfg!(windows)) {
        (Provider::Codex, _) => "npm install -g @openai/codex",
        (Provider::Claude, false) => "curl -fsSL https://claude.ai/install.sh | bash",
        (Provider::Claude, true) => "irm https://claude.ai/install.ps1 | iex",
        (Provider::Cursor, false) => "curl https://cursor.com/install -fsS | bash",
        (Provider::Cursor, true) => "irm 'https://cursor.com/install?win32=true' | iex",
        (Provider::Local, _) => "",
    }
}

fn sign_in_command(provider: Provider) -> &'static str {
    match provider {
        Provider::Codex => "codex login",
        Provider::Claude => "claude auth login",
        Provider::Cursor => "cursor-agent login",
        Provider::Local => "",
    }
}

/// A server's name for the settings, from its address.
fn server_name(address: &str) -> String {
    let rest = address.split_once("://").map_or(address, |(_, rest)| rest);
    let host = rest.split('/').next().unwrap_or(rest);
    match host.rsplit_once(':').map(|(_, port)| port) {
        Some("11434") => "Ollama".into(),
        Some("1234") => "LM Studio".into(),
        _ => host.trim_matches(['[', ']']).to_owned(),
    }
}

impl Workbench {
    /// Whether a chat can go to the agent: the settings offer it, and it is on this computer as far as is known.
    pub(super) fn agent_ready(&self, provider: Provider) -> bool {
        match provider {
            Provider::Codex | Provider::Claude => self.agent_chat.found.as_ref().is_none_or(|found| found.installed.contains(&provider)),
            Provider::Cursor | Provider::Local => self.provider_enabled(provider),
        }
    }

    /// What the menu shows in place of the models of an agent that is not ready.
    pub(super) fn agent_setup_rows(&self, provider: Provider) -> Vec<Entry> {
        let steps: &[Step] = match provider {
            _ if self.agent_ready(provider) => &[Step::Use],
            Provider::Local => &[Step::Ollama, Step::LmStudio, Step::AddServer],
            Provider::Cursor if self.setting(CURSOR) == serde_json::json!(false) => &[Step::TurnOn],
            _ => &[Step::Install, Step::SignIn],
        };
        steps.iter().map(|step| step.row(provider)).collect()
    }

    pub(super) fn run_agent_setup(&mut self, step: Step, provider: Provider, window: &mut Window, cx: &mut Context<Self>) {
        match step {
            Step::Install => self.type_agent_command(install_command(provider), window, cx),
            Step::SignIn => self.sign_in_agent(provider, window, cx),
            Step::Use => self.switch_agent(provider, window, cx),
            Step::Ollama => cx.open_url("https://ollama.com/download"),
            Step::LmStudio => cx.open_url("https://lmstudio.ai/download"),
            Step::TurnOn => {
                self.update_user_setting(CURSOR, serde_json::json!(true));
                self.look_for_agents(true, cx);
            }
            Step::AddServer => self.agent_ask("Address of the Server, Such as http://localhost:8080", "http://", window, cx, |wb, address, _, cx| wb.add_local_server(&address, cx)),
        }
        cx.notify();
    }

    pub(super) fn sign_in_agent(&mut self, provider: Provider, window: &mut Window, cx: &mut Context<Self>) {
        self.type_agent_command(sign_in_command(provider), window, cx);
    }

    /// The command in a terminal of its own. The user reads it and presses Enter.
    fn type_agent_command(&mut self, command: &str, window: &mut Window, cx: &mut Context<Self>) {
        let Some(home) = crate::home_dir().filter(|_| !command.is_empty()) else { return };
        self.create_terminal_in(home, window, cx);
        if let Some(terminal) = self.terminal_view.active_instance_mut() {
            terminal.send_text(command, false);
        }
        self.agent_chat.active_mut().notice = Some("Press Enter in the terminal to run the command, then come back here.".into());
    }

    fn add_local_server(&mut self, address: &str, cx: &mut Context<Self>) {
        let mut servers = self.setting(LOCAL_SERVERS).as_object().cloned().unwrap_or_default();
        let name = free_name(server_name(address), |name| servers.contains_key(name));
        let known = self.local_servers().len();
        servers.insert(name.clone(), address.into());
        let servers = serde_json::Value::Object(servers);
        if agent_runtime::servers(&servers).iter().all(|server| server.name != name) {
            self.agent_chat.active_mut().notice = Some("Enter the address of a server, such as http://localhost:8080.".into());
            return;
        }
        self.update_user_setting(LOCAL_SERVERS, servers);
        debug_assert!(self.local_servers().len() >= known);
        self.agent_chat.active_mut().notice = Some(format!("{name} is there. Choose Local and one of its models in the agent menu."));
        cx.notify();
    }

    /// The first look, a moment after the window has opened: a quick question can come before the panel was open.
    pub(crate) fn look_for_agents_soon(&self, cx: &mut Context<Self>) {
        let soon = cx.background_executor().timer(std::time::Duration::from_secs(3));
        cx.spawn(async move |wb, cx| {
            soon.await;
            let _ = wb.update(cx, |wb, cx| wb.look_for_agents(false, cx));
        })
        .detach();
    }

    /// Finds out off the main thread which agents this computer has.
    pub(super) fn look_for_agents(&mut self, again: bool, cx: &mut Context<Self>) {
        let now = cx.background_executor().now();
        if !again && self.agent_chat.looked.is_some_and(|before| now.duration_since(before) < FRESH) {
            return;
        }
        self.agent_chat.looked = Some(now);
        // A test says itself what is there.
        if cfg!(test) {
            return;
        }
        let clis = [Provider::Codex, Provider::Claude, Provider::Cursor].map(|provider| (provider, self.guest_cli(provider, cx)));
        let ports = self.setting(DETECT_SERVERS) != serde_json::json!(false);
        let found = cx.background_spawn(async move { agent_runtime::look(&clis, ports) });
        cx.spawn(async move |wb, cx| {
            let found = found.await;
            let _ = wb.update(cx, |wb, cx| {
                if wb.agent_chat.found.as_ref() != Some(&found) {
                    wb.agent_chat.found = Some(found);
                    wb.refresh_agent_menu(cx);
                    cx.notify();
                }
            });
        })
        .detach();
    }
}

#[cfg(test)]
mod tests {
    use super::super::super::islands::tests::{Folder, set};
    use super::super::review::tests::{chat, done};
    use super::*;

    #[test]
    fn a_server_gets_a_name_from_its_address() {
        for (address, name) in [("http://localhost:11434", "Ollama"), ("http://127.0.0.1:1234/v1", "LM Studio"), ("https://models.example.com/v1", "models.example.com"), ("http://box:8080", "box:8080")] {
            assert_eq!(server_name(address), name);
        }
    }

    #[gpui::test]
    fn agents_show_when_they_are_there_and_a_chat_keeps_its_server(cx: &mut gpui::TestAppContext) {
        let folder = Folder::new("agent-found");
        let (wb, cx) = chat(&folder, Provider::Codex, vec![done("Hello", "Hi", None)], cx);
        let ready = |cx: &mut gpui::VisualTestContext| wb.read_with(cx, |wb, _| AGENTS.map(|agent| wb.agent_ready(agent)));
        assert_eq!(ready(cx), [true, true, false, false], "nothing is known yet");
        let usual = agent_runtime::usual_servers();
        wb.update(cx, |wb, _| wb.agent_chat.found = Some(agent_runtime::Found { installed: vec![Provider::Claude, Provider::Cursor], servers: usual[..1].to_vec() }));
        assert_eq!(ready(cx), [false, true, true, true]);
        set(&wb, CURSOR, serde_json::json!(false), cx);
        assert!(!ready(cx)[2]);
        wb.update(cx, |wb, cx| {
            assert_eq!(wb.local_servers(), usual[..1]);
            // Its server is off now. The chat still knows it by name.
            let session = wb.agent_chat.active_mut();
            (session.provider, session.model) = (Provider::Local, Some(usual[1].model_id("coder")));
            assert_eq!(wb.local_servers().len(), 2);
            wb.add_local_server("nonsense", cx);
            assert!(wb.agent_chat.active().notice.as_deref().is_some_and(|notice| notice.starts_with("Enter the address")));
            wb.add_local_server("http://box:8080", cx);
            assert!(wb.local_servers().iter().any(|server| server.name == "box:8080"));
        });
    }
}
