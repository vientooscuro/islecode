//! The run widget of the islands design's title bar (`rscode.runWidget.enabled`): the selected launch configuration,
//! Run and Debug, or Restart and Stop while a session runs. The Run and Debug view's selection and commands.

use gpui::{ClickEvent, Context, Div, Rgba, Stateful, Window, div, prelude::*, px};

use super::Workbench;
use super::hover::HoverOptions;
use super::quick_access::start_debug::DebugPick;
use crate::commands::Outcome;
use crate::debug::session::State;
use crate::menus::MenuAction;

const SETTING: &str = "rscode.runWidget.enabled";
const BAR: &str = "islands-run-widget";
const SELECT_COMMAND: &str = "rscode.runWidget.select";
pub(super) const EDIT_SCHEME: &str = "rscode.runWidget.editScheme";
const CONFIGURE_COMMAND: &str = "workbench.action.debug.configure";

/// The language whose file icon stands for a debug type.
fn debug_type_language(debug_type: &str) -> Option<&'static str> {
    Some(match debug_type {
        "debugpy" | "python" => "python",
        "node" | "pwa-node" | "node-terminal" | "chrome" | "pwa-chrome" | "msedge" | "pwa-msedge" | "extensionHost" | "bun" => "javascript",
        "lldb" | "codelldb" => "rust",
        _ => return None,
    })
}

impl Workbench {
    pub(super) fn run_widget(&self, cx: &mut Context<Self>) -> Option<Div> {
        if self.setting(SETTING) != true || self.workspace().is_none_or(|workspace| workspace.folders.is_empty()) {
            return None;
        }
        let foreground = self.color("titleBar.activeForeground");
        let start = self.color("debugIcon.startForeground");
        let (folder, selected) = self.selected_launch();
        let configured = selected.is_some();
        let debug_type = match self.selected_dynamic() {
            Some((_, _, debug_type)) => Some(debug_type),
            None => folder.zip(selected.as_ref()).and_then(|(folder, name)| {
                let launch = self.folder_launch(&folder);
                launch.configurations.iter().find(|config| config["name"] == name.as_str()).and_then(|config| config["type"].as_str().map(str::to_owned))
            }),
        };
        let language = debug_type.as_deref().and_then(debug_type_language);
        let icon = language.and_then(|language| self.file_icons.as_ref()?.language_icon(language, self.theme.kind, 13., 16., foreground));
        let name = selected.unwrap_or_else(|| "Add Configuration...".into());
        let hover = self.color("toolbar.hoverBackground");
        let configuration = div()
            .id("run-widget-configuration")
            .debug_selector(|| "run-widget-configuration".into())
            .role(gpui::Role::Button)
            .aria_label(format!("Run Configuration: {name}"))
            .h(px(30.))
            .px(px(6.))
            .flex()
            .items_center()
            .rounded(px(super::islands::CELL_RADIUS))
            .cursor_pointer()
            .hover(move |button| button.bg(hover))
            .text_size(px(13.))
            .text_color(foreground)
            .children(icon.map(|icon| icon.mr(px(6.))))
            .child(div().max_w(px(220.)).truncate().child(name))
            .when(configured, |button| button.child(self.icon("chevron-down", 16., 14., foreground)))
            .on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| match configured {
                true => workbench.show_run_configurations(window, cx),
                false => drop(workbench.execute_command(EDIT_SCHEME, Vec::new(), window, cx)),
            }));
        let mut items = vec![self.action_bar_item(BAR, "configuration", configuration, cx)];
        let buttons = match self.debug.state() {
            State::Inactive => [("play", "Run Without Debugging", "workbench.action.debug.run", start), ("bug", "Start Debugging", "workbench.action.debug.start", start)],
            _ => [
                ("debug-restart", "Restart", "workbench.action.debug.restart", self.color("debugIcon.restartForeground")),
                ("debug-stop", "Stop", "workbench.action.debug.stop", self.color("debugIcon.stopForeground")),
            ],
        };
        items.extend(buttons.map(|(icon, title, command, color)| self.run_button(icon, title, command, color, cx)));
        Some(self.action_bar(BAR, false, div().debug_selector(|| "run-widget".into()).flex().items_center().gap(px(4.)).mr(px(10.)).children(items), cx))
    }

    fn run_button(&self, icon: &str, title: &'static str, command: &'static str, color: Rgba, cx: &mut Context<Self>) -> Stateful<Div> {
        let button = self
            .title_icon_button(command, icon, color)
            .role(gpui::Role::Button)
            .aria_label(title)
            .child(self.action_hover(title, command, HoverOptions::instant()))
            .on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| {
                let outcome = workbench.execute_command(command, Vec::new(), window, cx);
                super::quick_access::show_failure(command.to_owned(), outcome, window, cx);
            }));
        self.action_bar_item(BAR, command, button, cx)
    }

    /// The configurations of every folder and the recent dynamic ones, as Select and Start Debugging lists them; a
    /// pick only selects. The editor and the raw configuration remain separate commands.
    pub(super) fn run_configuration_menu(&mut self) -> Vec<MenuAction> {
        let (folder, selected) = self.selected_launch();
        let dynamic = self.selected_dynamic().map(|(_, name, debug_type)| (name, debug_type));
        let mut actions = Vec::new();
        for (index, (label, description, pick)) in self.debug_configuration_picks().into_iter().enumerate() {
            let checked = match &pick {
                DebugPick::Launch { folder: root, name } => dynamic.is_none() && selected.as_ref() == Some(name) && folder.as_ref() == Some(root),
                DebugPick::RecentDynamic { name, debug_type } => dynamic.as_ref().is_some_and(|(selected, selected_type)| selected == name && selected_type == debug_type),
                _ => false,
            };
            let id = format!("{SELECT_COMMAND}.{index}");
            self.commands.register(id.clone(), move |workbench, _, _, cx| {
                workbench.select_debug_pick(&pick);
                cx.notify();
                Outcome::done()
            });
            let title = description.map_or(label.clone(), |folder| format!("{label} ({folder})"));
            actions.push(MenuAction::Command { id, title, enabled: true, checked, alt: None });
        }
        if !actions.is_empty() {
            actions.push(MenuAction::Separator);
        }
        actions.push(MenuAction::Command { id: EDIT_SCHEME.into(), title: "Edit Scheme…".into(), enabled: true, checked: false, alt: None });
        actions.push(MenuAction::Command { id: CONFIGURE_COMMAND.into(), title: "Edit Configurations...".into(), enabled: true, checked: false, alt: None });
        actions
    }

    fn show_run_configurations(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let actions = self.run_configuration_menu();
        let context = self.key_context(window);
        let anchor = self.drawn_action_bar_item_bounds(BAR, "configuration", cx);
        self.show_context_menu_actions(actions, &context, anchor, Vec::new(), window, cx);
    }
}

#[cfg(test)]
mod tests;
