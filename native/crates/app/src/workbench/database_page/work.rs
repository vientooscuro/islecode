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
    pub(super) fn apply_work_effect(&mut self, _id: PageId, _effect: Effect, _window: &mut Window, _cx: &mut Context<Self>) {}

    /// Below the notice, in a column that fills the tab.
    pub(super) fn work_body(&self, _page: &Page, _workspace: &Workspace, _session: &Session, _colors: Colors, _window: &mut Window, _cx: &mut Context<Self>) -> AnyElement {
        div().id("database-work").debug_selector(|| "database-work".into()).flex_1().into_any_element()
    }
}
