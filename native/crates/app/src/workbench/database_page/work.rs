//! The query workspace of the Databases panel: the catalog, the query and its results.

use gpui::{AnyElement, Context, Window, div, prelude::*};
use serde_json::Value;

use super::{Colors, Page, PageId, Workbench};

impl Workbench {
    /// Every message about a session, and `sessions`, `connectError` and `home` after the page took its part of them.
    /// `catalog` with `show` has already put the workspace on the screen.
    pub(super) fn receive_work(&mut self, _id: PageId, _message: &Value, _window: &mut Window, _cx: &mut Context<Self>) {}

    /// Below the notice, in a column that fills the tab.
    pub(super) fn work_body(&self, _page: &Page, _colors: Colors, _window: &mut Window, _cx: &mut Context<Self>) -> AnyElement {
        div().id("database-work").debug_selector(|| "database-work".into()).flex_1().into_any_element()
    }
}
