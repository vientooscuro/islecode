//! A table, a view or a query result in a tab of its own (`port/extensions/databases/tabs.js`).

use gpui::{AnyElement, Context, Window, div, prelude::*};
use serde_json::Value;

use super::{Colors, Page, PageId, Workbench};

impl Workbench {
    /// Every message of a `rscode.databases.tab` panel.
    pub(super) fn receive_object_tab(&mut self, _id: PageId, _message: &Value, _window: &mut Window, _cx: &mut Context<Self>) {}

    pub(super) fn object_tab_body(&self, _page: &Page, _colors: Colors, _window: &mut Window, _cx: &mut Context<Self>) -> AnyElement {
        div().id("database-object").debug_selector(|| "database-object".into()).flex_1().into_any_element()
    }
}
