//! A placeholder of the results section: its own branch brings the module.

use gpui::{AnyElement, Context, Window, div, prelude::*};

use super::state::Effect;
use super::{Colors, Page, PageId, Workbench};

#[derive(Default)]
pub(super) struct Results;

impl Workbench {
    pub(super) fn apply_results_effect(&mut self, _id: PageId, _effect: &Effect, _window: &mut Window, _cx: &mut Context<Self>) {}

    pub(super) fn database_results(&self, _page: &Page, _colors: Colors, _window: &mut Window, _cx: &mut Context<Self>) -> AnyElement {
        div().id("database-results").debug_selector(|| "database-results".into()).flex_1().into_any_element()
    }

    pub(super) fn filter_database_rows(&mut self, _id: PageId, _cx: &mut Context<Self>) {}
}
