//! The query workspace of the Databases panel: the catalog, the query and its results.

use gpui::{AnyElement, Context, Window, div, prelude::*};

use super::state::{Effect, Session, Workspace};
use super::{Colors, Page, PageId, Workbench};

impl Workbench {
    /// The text of the page's query editor, which the state takes with each message and action.
    pub(super) fn database_editor_text(&self, _page: &Page) -> String {
        String::new()
    }

    /// The effects about the query editor, the grid, the explorer and the agent, of the workspace and of the tabs.
    pub(super) fn apply_work_effect(&mut self, id: PageId, effect: Effect, window: &mut Window, cx: &mut Context<Self>) {
        self.apply_results_effect(id, &effect, window, cx);
    }

    /// Below the notice, in a column that fills the tab.
    pub(super) fn work_body(&self, page: &Page, _workspace: &Workspace, _session: &Session, colors: Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        div().id("database-work").debug_selector(|| "database-work".into()).flex_1().min_h_0().flex().child(self.database_results(page, colors, window, cx)).into_any_element()
    }
}
