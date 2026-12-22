//! A table, a view or a query result in a tab of its own (`port/extensions/databases/tabs.js`).

use gpui::{AnyElement, Context, Window, div, prelude::*};

use super::state::ObjectTab;
use super::{Colors, Page, Workbench};

impl Workbench {
    pub(super) fn object_tab_body(&self, _page: &Page, _tab: &ObjectTab, _colors: Colors, _window: &mut Window, _cx: &mut Context<Self>) -> AnyElement {
        div().id("database-object").debug_selector(|| "database-object".into()).flex_1().into_any_element()
    }
}
