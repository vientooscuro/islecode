//! What a view of the islands design shows while it has nothing to list: an icon, a title, one line that says what
//! will be here and at most two quiet buttons, in the middle of the view. The classic design keeps upstream's texts.

use std::rc::Rc;

use gpui::{AnyElement, AvailableSpace, ClickEvent, Context, Div, FontWeight, IntoElement, Pixels, Role, SharedString, Size, Stateful, Window, canvas, div, point, prelude::*, px, size};

use super::Workbench;
use super::peek_view::UI_FONT;

/// The text wraps at this width in a wide panel.
const TEXT_WIDTH: f32 = 320.;
const ICON_SIZE: f32 = 28.;
const PADDING: f32 = 16.;

type Run = Rc<dyn Fn(&mut Workbench, &mut Window, &mut Context<Workbench>)>;

#[derive(Clone)]
pub(super) struct EmptyAction {
    id: &'static str,
    label: SharedString,
    run: Run,
}

impl EmptyAction {
    /// A button that runs `command`, in the main window also from the Commit window.
    pub(super) fn command(label: impl Into<SharedString>, command: &'static str) -> Self {
        Self::new(command, label, move |workbench, window, cx| match workbench.auxiliary_windows.main_window.is_some_and(|main| main != window.window_handle()) {
            true => workbench.in_main_window(cx, move |workbench, window, cx| drop(workbench.execute_command(command, Vec::new(), window, cx))),
            false => drop(workbench.execute_command(command, Vec::new(), window, cx)),
        })
    }

    pub(super) fn new(id: &'static str, label: impl Into<SharedString>, run: impl Fn(&mut Workbench, &mut Window, &mut Context<Workbench>) + 'static) -> Self {
        Self { id, label: label.into(), run: Rc::new(run) }
    }
}

pub(super) struct EmptyState {
    /// The debug selector, and the action bar of the buttons.
    id: &'static str,
    icon: &'static str,
    title: SharedString,
    text: SharedString,
    actions: Vec<EmptyAction>,
}

impl EmptyState {
    pub(super) fn new(id: &'static str, icon: &'static str, title: impl Into<SharedString>, text: impl Into<SharedString>) -> Self {
        Self { id, icon, title: title.into(), text: text.into(), actions: Vec::new() }
    }

    pub(super) fn action(mut self, action: EmptyAction) -> Self {
        debug_assert!(self.actions.len() < 2, "{} has two actions at most", self.id);
        self.actions.push(action);
        self
    }
}

/// What a view has room for, from everything to the title alone.
#[derive(Clone, Copy)]
struct Detail {
    icon: bool,
    text: bool,
    actions: bool,
}

const DETAILS: [Detail; 4] = [
    Detail { icon: true, text: true, actions: true },
    Detail { icon: false, text: true, actions: true },
    Detail { icon: false, text: false, actions: true },
    Detail { icon: false, text: false, actions: false },
];

impl Workbench {
    /// `state` in the middle of the room its parent, a flex column, has left. The content is laid out in the room it
    /// gets while drawing, so the first frame already leaves out what does not fit: the icon, then the text, then the
    /// buttons.
    pub(super) fn empty_state(&self, state: EmptyState, cx: &mut Context<Self>) -> Stateful<Div> {
        let workbench = cx.entity();
        let id = state.id;
        let label = format!("{}. {}", state.title, state.text);
        let bar = self.action_bar(id, false, div().size_full(), cx);
        let content = canvas(
            move |bounds, window, cx| {
                let (mut content, height) = workbench.update(cx, |workbench, cx| workbench.fitting_empty_state(&state, bounds.size, window, cx));
                content.prepaint_at(bounds.origin + point(px(0.), ((bounds.size.height - height) / 2.).max(px(0.))), window, cx);
                content
            },
            |_, mut content, window, cx| content.paint(window, cx),
        );
        div().id(id).debug_selector(move || id.to_owned()).role(Role::Group).aria_label(label).flex_1().min_w_0().min_h_0().overflow_hidden().child(bar.child(content.size_full()))
    }

    /// The Git tool windows without a repository: a folder to open, or to make a repository of with the git extension.
    pub(super) fn no_repository_state(&self, id: &'static str, text: &'static str) -> EmptyState {
        let state = EmptyState::new(id, "repo", "No Git Repository", text);
        match self.folder {
            None => state.action(EmptyAction::command("Open Folder...", "workbench.action.files.openFolder")),
            Some(_) if self.commands.get("git.init").is_some() => state.action(EmptyAction::command("Initialize Repository", "git.init")),
            Some(_) => state,
        }
    }

    fn fitting_empty_state(&self, state: &EmptyState, room: Size<Pixels>, window: &mut Window, cx: &mut Context<Self>) -> (AnyElement, Pixels) {
        let mut details = DETAILS.into_iter().peekable();
        loop {
            let detail = details.next().expect("the last detail is taken");
            let mut content = self.empty_state_content(state, detail, cx).w(room.width).into_any_element();
            let height = content.layout_as_root(size(AvailableSpace::Definite(room.width), AvailableSpace::MinContent), window, cx).height;
            if height <= room.height || details.peek().is_none() {
                return (content, height);
            }
        }
    }

    fn empty_state_content(&self, state: &EmptyState, detail: Detail, cx: &mut Context<Self>) -> Div {
        let id = state.id;
        let muted = self.color("descriptionForeground");
        let icon = detail.icon.then(|| self.icon(state.icon, ICON_SIZE, ICON_SIZE, muted).opacity(0.6).mb(px(4.)).debug_selector(move || format!("{id}-icon")));
        let text = (detail.text && !state.text.is_empty())
            .then(|| div().max_w(px(TEXT_WIDTH)).text_size(px(12.)).line_height(px(17.)).text_color(muted).debug_selector(move || format!("{id}-text")).child(state.text.clone()));
        let actions = (detail.actions && !state.actions.is_empty()).then(|| {
            let buttons = state.actions.iter().map(|action| self.empty_state_button(id, action, cx));
            div().max_w_full().mt(px(6.)).flex().flex_wrap().justify_center().gap(px(8.)).children(buttons)
        });
        div()
            .px(px(PADDING))
            .py(px(8.))
            .flex()
            .flex_col()
            .items_center()
            .gap(px(4.))
            // The Debug Console draws its content in the code font.
            .font_family(UI_FONT)
            .text_center()
            .children(icon)
            .child(div().max_w_full().text_size(px(13.)).line_height(px(18.)).font_weight(FontWeight::MEDIUM).text_color(self.foreground_or("foreground")).debug_selector(move || format!("{id}-title")).child(state.title.clone()))
            .children(text)
            .children(actions)
    }

    fn empty_state_button(&self, bar: &'static str, action: &EmptyAction, cx: &mut Context<Self>) -> Stateful<Div> {
        let EmptyAction { id, label, run } = action.clone();
        let hover = self.color("button.secondaryHoverBackground");
        let button = div()
            .id(id)
            .debug_selector(move || id.to_owned())
            .role(Role::Button)
            .aria_label(label.clone())
            .max_w_full()
            .h(px(26.))
            .px(px(self.button_padding(12., 26.)))
            .flex()
            .items_center()
            .rounded(px(self.button_radius(4.)))
            .border_1()
            .border_color(self.color("button.secondaryBorder"))
            .text_size(px(12.))
            .line_height(px(16.))
            .bg(self.color("button.secondaryBackground"))
            .text_color(self.color("button.secondaryForeground"))
            .cursor_pointer()
            .hover(move |button| button.bg(hover))
            .child(div().min_w_0().truncate().child(label))
            .on_click(cx.listener(move |workbench, _: &ClickEvent, window, cx| run(workbench, window, cx)));
        self.action_bar_item(bar, id, button, cx)
    }
}

#[cfg(test)]
mod tests {
    use gpui::{Bounds, TestAppContext, VisualTestContext};
    use serde_json::json;

    use super::*;
    use crate::workbench::islands::tests::{Folder, click, run, shown, window};
    use crate::workbench::layout::Part;

    fn resize(workbench: &gpui::Entity<Workbench>, part: Part, size: f32, cx: &mut VisualTestContext) {
        workbench.update_in(cx, |workbench, _, cx| {
            workbench.part_grid.grid.as_mut().expect("laid out by the first render").resize(part, size);
            cx.notify();
        });
        cx.run_until_parked();
    }

    fn inside(outer: Bounds<Pixels>, inner: Bounds<Pixels>) -> bool {
        inner.left() >= outer.left() && inner.right() <= outer.right() && inner.top() >= outer.top() && inner.bottom() <= outer.bottom()
    }

    #[gpui::test]
    fn a_narrow_side_bar_shows_everything_and_the_button_runs_its_command(cx: &mut TestAppContext) {
        let folder = Folder::new("empty-testing");
        let (workbench, cx) = window(&folder, "islands", cx);
        run(&workbench, "workbench.view.testing", cx);
        resize(&workbench, Part::SideBar, 220., cx);
        let view = shown(cx, "testing-empty").expect("the empty state shows");
        assert!(view.size.width <= px(220.));
        for part in ["testing-empty-icon", "testing-empty-title", "testing-empty-text", "testing.searchForTestExtension"] {
            let bounds = shown(cx, part).unwrap_or_else(|| panic!("{part} shows"));
            assert!(inside(view, bounds), "{part}: {bounds:?} in {view:?}");
        }
        let (above, below) = (shown(cx, "testing-empty-icon").unwrap().top() - view.top(), view.bottom() - shown(cx, "testing.searchForTestExtension").unwrap().bottom());
        assert!((above - below).abs() <= px(2.), "centered: {above:?} above, {below:?} below");
        click("testing.searchForTestExtension", cx);
        workbench.read_with(cx, |workbench, _| assert_eq!(workbench.side_bar_view, crate::workbench::search_view::SideBarView::Extensions));
    }

    /// The icon goes first, then the text; the title stays in the view.
    #[gpui::test]
    fn a_low_panel_drops_the_icon_then_the_text(cx: &mut TestAppContext) {
        let folder = Folder::new("empty-low");
        let (workbench, cx) = window(&folder, "islands", cx);
        run(&workbench, "workbench.actions.view.problems", cx);
        let mut state = |height: f32| {
            resize(&workbench, Part::Panel, height, cx);
            let view = shown(cx, "problems-empty").expect("the empty state shows");
            assert!(inside(view, shown(cx, "problems-empty-title").expect("the title stays")), "{height}");
            (shown(cx, "problems-empty-icon").is_some(), shown(cx, "problems-empty-text").is_some())
        };
        assert_eq!(state(300.), (true, true));
        assert_eq!(state(120.), (false, true));
        // With a button there is no room for the text either.
        workbench.update_in(cx, |workbench, window, cx| drop(workbench.execute_command("workbench.panel.repl.view.focus", Vec::new(), window, cx)));
        cx.run_until_parked();
        assert!(shown(cx, "debug-console-empty-text").is_none() && shown(cx, "debug-console-empty-title").is_some());
    }

    #[gpui::test]
    fn the_classic_design_keeps_upstreams_texts(cx: &mut TestAppContext) {
        let folder = Folder::new("empty-classic");
        let (workbench, cx) = window(&folder, "classic", cx);
        run(&workbench, "workbench.actions.view.problems", cx);
        run(&workbench, "workbench.view.search", cx);
        assert!(shown(cx, "problems-empty").is_none() && shown(cx, "search-empty").is_none());
    }

    #[gpui::test]
    fn an_extensions_welcome_wins_over_the_empty_testing_view(cx: &mut TestAppContext) {
        let folder = Folder::new("empty-welcome");
        let (workbench, cx) = window(&folder, "islands", cx);
        run(&workbench, "workbench.view.testing", cx);
        assert!(shown(cx, "testing-empty").is_some());
        workbench.update(cx, |workbench, cx| {
            let description = json!({ "contributes": { "viewsWelcome": [{ "view": "testing", "contents": "[$(gear) Configure Tests](command:test.configure)" }] } });
            workbench.extensions = vec![exthost::scan::ScannedExtension { id: "test.python".into(), location: "/x".into(), description: description.into() }];
            cx.notify();
        });
        cx.run_until_parked();
        assert!(shown(cx, "testing-empty").is_none() && shown(cx, "codicon-gear").is_some());
    }

    #[gpui::test]
    fn search_shows_it_until_there_is_a_query(cx: &mut TestAppContext) {
        let folder = Folder::new("empty-search");
        let (workbench, cx) = window(&folder, "islands", cx);
        run(&workbench, "workbench.view.search", cx);
        assert!(shown(cx, "search-empty").is_some());
        cx.simulate_input("os");
        cx.run_until_parked();
        assert!(shown(cx, "search-empty").is_none());
    }
}
