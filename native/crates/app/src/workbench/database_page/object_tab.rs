//! A table, a view or a query result in a tab of its own (`port/extensions/databases/tabs.js`).

use gpui::{AnyElement, Context, Window, div, prelude::*, px};

use super::state::ObjectTab;
use super::{Colors, Page, Workbench};

impl Workbench {
    /// The results section over the whole tab; its toolbar has the tab's name and buttons.
    pub(super) fn object_tab_body(&self, page: &Page, _tab: &ObjectTab, colors: Colors, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let gap = px(if self.islands_design() && !self.theme.kind.is_high_contrast() { 5. } else { 0. });
        div()
            .id("database-object")
            .debug_selector(|| "database-object".into())
            .flex_1()
            .min_h_0()
            .min_w_0()
            .px(gap)
            .pb(gap)
            .flex()
            .child(self.database_results(page, colors, window, cx))
            .into_any_element()
    }
}
