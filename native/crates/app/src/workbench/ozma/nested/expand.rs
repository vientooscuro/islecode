//! Expand a loaded NestedUserView in place. As in VS Code's
//! toggleMaximizedPanel, restore the original container on collapse.
use super::{Child, Layout, Model, View, Workbench};
use crate::workbench::hover::{HoverContent, HoverOptions};
use gpui::{AnyElement, Context, Div, KeyDownEvent, Window, prelude::*};

impl View {
    pub(in crate::workbench::ozma) fn expanded_scope(&self) -> Option<usize> {
        self.nested.expanded.last().copied()
    }

    // A menu may outlive a placement, a collapsed section or the expanded panel.
    pub(in crate::workbench::ozma) fn scope_available(&self, scope: usize) -> bool {
        self.model_at(scope).is_some_and(|model| self.placement_available(model))
    }

    // A redirect can arrive before the child has an installed model.
    pub(in crate::workbench::ozma) fn placement_available<'a>(&'a self, mut model: &'a Model) -> bool {
        if !self.visible() {
            return false;
        }
        let expanded = self.expanded_scope().unwrap_or(0);
        let mut in_panel = false;
        loop {
            let scope = model.scope;
            in_panel |= scope == expanded;
            if model.attrs["disabled"] == true || model.attrs["soft_disabled"] == true {
                return false;
            }
            if scope == 0 {
                return in_panel;
            }
            let Some(child) = self.placement(scope) else { return false };
            let Some(parent) = self.model_at(child.parent) else { return false };
            let grid = self.grid_at(child.parent);
            let (row, col) = (child.row, child.col);
            if parent.deleted(row) || parent.attr(row, col, "disabled") == true
                || !self.form_layout(parent, row).iter().enumerate().any(|(block, b)| {
                    b.sections.iter().enumerate().any(|(section, s)| {
                        !grid.collapsed.contains(&(row, block, section))
                            && s.fields.iter().chain(&s.right).chain(&s.inset).any(|f| f.col == col && !f.disabled)
                    })
                })
            {
                return false;
            }
            model = parent;
        }
    }

    // A mirrored deletion keeps dirty models for undo, but can hide a panel
    // anywhere in the chain, including a parent that was never expanded.
    pub(super) fn trim_expanded(&mut self) {
        let mut ancestor = 0;
        for (index, &scope) in self.nested.expanded.iter().enumerate() {
            let mut current = scope;
            while current != ancestor {
                let Some(child) = self.expandable(current) else {
                    self.nested.expanded.truncate(index);
                    self.frames.hide();
                    return;
                };
                current = child.parent;
            }
            ancestor = scope;
        }
    }

    fn expandable(&self, scope: usize) -> Option<&Child> {
        self.placement(scope).filter(|child| child.model.is_some())
    }

    fn placement(&self, scope: usize) -> Option<&Child> {
        let child = self.nested.entries.get(&scope)?;
        let parent = self.model_at(child.parent)?;
        let (row, col) = (child.row, child.col);
        let target = self.nested_target(parent, row, col)?;
        if child.soft_disabled || !self.allows_actions_at(child.parent)
            || !parent.form_visible(row, col) || parent.attr(row, col, "soft_disabled") == true
            || self.nested.placements.get(&(child.parent, row, col)) != Some(&scope)
            || !child.matches(&target, parent.value(row, col))
            || self.detail_at(child.parent).map_or(self.layout_at(child.parent) != Layout::Form, |detail| detail != row)
        {
            return None;
        }
        Some(child)
    }
}

impl Workbench {
    pub(in crate::workbench::ozma) fn ozma_expanded_panel(&self, view: &View, window: &Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        let child = view.expandable(view.expanded_scope()?)?;
        let parent = view.model_at(child.parent)?;
        Some(self.ozma_nested(view, parent, child.row, child.col, true, false, window, cx))
    }

    pub(super) fn ozma_expand_header(&self, header: Div, child: &Child, model: &Model, expanded: bool, cx: &mut Context<Self>) -> Div {
        let scope = model.scope;
        let (id, icon, label) = if expanded {
            ("ozma-collapse", "screen-normal", "Collapse Panel")
        } else {
            ("ozma-expand", "screen-full", "Expand Panel")
        };
        let focus = child.expand_focus.get_or_init(|| cx.focus_handle().tab_stop(true)).clone();
        let p = self.ozma_palette();
        let button = self.ozma_icon_button(model.ui_id(id), icon, label, cx, move |wb, window, cx| {
            wb.ozma_toggle_panel(scope, window, cx);
        })
            .track_focus(&focus)
            .aria_description("Alt+Enter")
            .focus_visible(move |el| el.border_1().border_color(p.focus))
            .relative()
            .child(self.hover_target("ozma-expand-tip", HoverContent::Text(format!("{label} (Alt+Enter)")), HoverOptions::mouse()));
        header.child(button).on_key_down(self.ozma_listener(cx, move |wb, event: &KeyDownEvent, window, cx| {
            let key = &event.keystroke;
            let mods = key.modifiers;
            let shortcut = key.key == "enter" && mods.alt && !mods.shift && !mods.platform && !mods.control;
            if shortcut || (focus.is_focused(window) && !mods.modified() && matches!(key.key.as_str(), "space" | "enter")) {
                window.prevent_default();
                cx.stop_propagation();
                wb.ozma_toggle_panel(scope, window, cx);
            }
        }))
    }

    pub(in crate::workbench::ozma) fn ozma_escape_panel(&mut self, scope: usize, window: &mut Window, cx: &mut Context<Self>) {
        let Some(view) = self.ozma.as_mut() else { return };
        let Some(child) = view.nested.entries.get(&scope) else { return };
        if child.detail.is_some() && child.target["new"] != true {
            view.set_detail(scope, None);
        } else if child.grid.sizes_open && child.detail.is_none() && !view.page_dirty(scope) {
            view.nested.entries.get_mut(&scope).unwrap().grid.sizes_open = false;
            view.remeasure_ancestors(scope);
        } else {
            self.ozma_toggle_panel(scope, window, cx);
            return;
        }
        view.frames.hide();
        window.focus(&view.focus, cx);
        cx.notify();
    }

    fn ozma_toggle_panel(&mut self, scope: usize, window: &mut Window, cx: &mut Context<Self>) {
        let Some(view) = self.ozma.as_mut().filter(|v| v.idle() && v.calendar.is_none() && v.input.view.marked.is_none()) else { return };
        let Some(child) = view.expandable(scope) else { return };
        let focus = child.expand_focus.get().cloned().unwrap_or_else(|| self.editor_focus.clone());
        if view.expanded_scope() == Some(scope) {
            view.nested.expanded.pop();
        } else {
            if view.expanded_scope().is_some_and(|active| !view.nested.contains(active, scope)) {
                return;
            }
            view.nested.expanded.push(scope);
        }
        // Native webviews live above GPUI until the next placement pass.
        view.frames.hide();
        window.focus(&focus, cx);
        cx.notify();
    }
}
