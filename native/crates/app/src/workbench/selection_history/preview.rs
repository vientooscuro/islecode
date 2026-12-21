//! Two read-only fragments with their source line numbers. Split and unified use the same hunk mappings.

use gpui::{AnyElement, ClickEvent, Div, PathBuilder, Rgba, Role, ScrollEvent, StyledText, canvas, div, uniform_list};

use super::*;
use super::comparison::Row;
use crate::diff_editor::ZoneSide;
use crate::editor::expand_tabs;
use crate::theme::color_mix;
use crate::workbench::editor_view::diff_editor_view::char_ranges;

impl HistoryWindow {
    fn gutter_width(&self) -> f32 {
        if self.options.line_numbers { (self.source.metrics.char_width * 12. + 16.).max(110.) } else { 20. }
    }

    fn horizontal_limit(&self, window: &Window) -> f32 {
        let panes = if self.options.layout == Layout::Split { 2. } else { 1. };
        let width = (f32::from(window.viewport_size().width) - self.gutter_width()) / panes;
        let columns = self.preview.as_ref().map_or(0, |diff| diff.columns);
        (columns as f32 * self.source.metrics.char_width + 30. - width).max(0.)
    }

    pub(super) fn diff_view(&self, wb: &Workbench, height: f32, cx: &Context<Self>) -> Div {
        let body = div().relative().flex_1().min_h_0().overflow_hidden().debug_selector(|| "history-diff-body".into());
        let Some(diff) = self.preview.as_ref().filter(|preview| preview.rows > 0) else {
            let message = self.status.as_deref().unwrap_or("The selection did not exist in these revisions.");
            return body.flex().items_center().justify_center().text_color(wb.color("descriptionForeground"))
                .px(px(18.)).debug_selector(|| "history-status".into()).child(message.to_owned());
        };
        let metrics = self.source.metrics;
        let split = self.options.layout == Layout::Split;
        let lengths = self.sides().map(|revision| revision.map_or(0, |side| side.lines.len()));
        let longest = lengths[0].max(lengths[1]);
        let compact = split && !self.options.collapse && longest as f32 * metrics.line_height <= height;
        let count = if compact { longest } else { diff.rows };
        let gutter = self.gutter_width();
        let center = div().absolute().top_0().bottom_0().w(px(gutter)).border_x_1().border_color(wb.git_line())
            .when(split, |lane| lane.left(gpui::relative(0.5)).ml(px(-gutter / 2.)))
            .when(compact, |lane| lane.child(connect_changes(wb, diff, metrics.line_height)));
        let mut list = uniform_list("history-diff", count, cx.processor(move |view, range: Range<usize>, window, cx| {
            let Some(owner) = view.owner.upgrade() else { return Vec::new() };
            let Some(diff) = &view.preview else { return Vec::new() };
            let wb = owner.read(cx);
            let left = view.left.min(view.horizontal_limit(window));
            // Tokenize consecutive visible lines together, skipping folded spans.
            let mut until = [0, 0];
            let sides = view.sides();
            let visible = range.len();
            range.filter(|&row| row < diff.rows).map(|row| {
                let content = if compact {
                    let [before, after] = lengths.map(|len| (row < len).then_some(row));
                    Row::Lines { before, after, change: None }
                } else {
                    diff.row(row)
                };
                if let Row::Lines { before, after, .. } = content {
                    for (side, index) in [before, after].into_iter().enumerate() {
                        if let (Some(line), Some(revision)) = (index, sides[side]) && line >= until[side] {
                            until[side] = (line + visible).min(revision.lines.len());
                            view.tokens[side].tokenize_viewport(&revision.lines, line, until[side] - 1);
                        }
                    }
                }
                view.diff_row(wb, diff, (row, content), compact, left, cx)
            }).collect()
        })).track_scroll(&self.diff_scroll).size_full();
        list.style().restrict_scroll_to_axis = Some(true);
        body.text_color(wb.color("editor.foreground")).font_family(metrics.font_family).font_weight(metrics.font_weight)
            .text_size(px(metrics.font_size)).line_height(px(metrics.line_height))
            .on_scroll(cx.listener(Self::horizontal_scroll))
            .child(center).child(list)
    }

    fn horizontal_scroll(&mut self, event: &ScrollEvent, window: &mut Window, cx: &mut Context<Self>) {
        let delta = event.delta.pixel_delta(px(self.source.metrics.line_height));
        let dx = if event.modifiers.shift && delta.x == px(0.) { delta.y } else { delta.x };
        if dx != px(0.) {
            let max = self.horizontal_limit(window);
            self.left = (self.left.min(max) - f32::from(dx)).clamp(0., max);
            cx.stop_propagation();
            cx.notify();
        }
    }

    fn diff_row(&self, wb: &Workbench, diff: &Comparison, (row, content): (usize, Row), compact: bool, left: f32, cx: &Context<Self>) -> AnyElement {
        let metrics = self.source.metrics;
        let line = div().w_full().h(px(metrics.line_height)).flex().overflow_hidden().whitespace_nowrap()
            .on_scroll(cx.listener(Self::horizontal_scroll));
        let (before, after, change) = match content {
            Row::Fold(count) => {
                return line.id(("history-expand", row)).justify_center().items_center().cursor_pointer()
                    .bg(wb.color("diffEditor.unchangedRegionBackground")).text_color(wb.foreground_or("diffEditor.unchangedRegionForeground"))
                    .role(Role::Button).aria_label("Expand Unchanged Lines").child(format!("{count} Unchanged Lines"))
                    .on_click(cx.listener(|view, _: &ClickEvent, window, cx| view.action(Action::Collapse, window, cx))).into_any_element();
            }
            Row::Lines { before, after, change } => (before, after, change),
        };
        let split = self.options.layout == Layout::Split;
        let changed = change.map(|index| &diff.changes[index]);
        let paired = split && before.is_some() && after.is_some() && changed.is_some();
        let sides = self.sides();
        let numbers = [0, 1].map(|side| sides[side].and_then(|revision| [before, after][side].map(|line| revision.start + line + 1)));
        let lane = self.gutter(wb, numbers, changed, paired);
        let code = |side, index| {
            if compact && let Some(hunk) = diff.change_at(side, row) {
                let start = [hunk.original, hunk.modified][side].start - 1;
                let paired = row - start < hunk.original.len().min(hunk.modified.len());
                self.code(wb, side, index, Some(hunk), paired, left)
            } else {
                self.code(wb, side, index, changed, paired, left)
            }
        };
        let line = if split {
            line.child(code(0, before)).child(lane).child(code(1, after))
        } else {
            line.child(lane).child(if after.is_some() { code(1, after) } else { code(0, before) })
        };
        let current = if compact {
            diff.changes.get(self.change).is_some_and(|hunk| {
                let range = if hunk.original.is_empty() { hunk.modified } else { hunk.original };
                row + 1 == range.start
            })
        } else {
            diff.targets.get(self.change) == Some(&row)
        };
        line.when(current, |line| {
            line.relative().debug_selector(|| "history-current-difference".into())
                .child(div().absolute().left_0().top_0().bottom_0().w(px(3.)).bg(wb.color("focusBorder")))
        }).into_any_element()
    }

    fn code(&self, wb: &Workbench, side: usize, index: Option<usize>, change: Option<&diff::LineRangeMapping>, paired: bool, left: f32) -> Div {
        let mut pane = div().relative().flex_1().min_w_0().h_full().overflow_hidden();
        let (Some(line), Some(revision)) = (index, self.sides()[side]) else { return pane };
        let text = &revision.lines[line];
        let tab = self.source.tab_size;
        let origin = if side == 0 && self.options.layout == Layout::Split { 17. } else { 3. } - left;
        if let Some(change) = change {
            let which = if side == 0 { ZoneSide::Original } else { ZoneSide::Modified };
            if paired {
                pane = pane.bg(color_mix(wb.color("editorGutter.modifiedBackground"), 0.21, wb.color("editor.background")));
            } else {
                pane = pane.children(wb.line_background(which));
            }
            if !change.original.is_empty() && !change.modified.is_empty() {
                for (x, width) in char_ranges(change, which, line + 1, text, tab, self.source.metrics.char_width, false) {
                    pane = pane.child(wb.char_background(which, origin + x, width));
                }
            }
        }
        let tokens = &self.tokens[side];
        let styles = tokens.viewport_token_styles(&wb.theme, &revision.lines, line, tab);
        let styled = StyledText::new(expand_tabs(text, tab)).with_highlights(styles);
        let number = revision.start + line + 1;
        pane.debug_selector(move || format!("history-code-{side}-{number}"))
            .child(div().absolute().top_0().left(px(origin)).whitespace_nowrap().child(styled))
    }

    fn gutter(&self, wb: &Workbench, numbers: [Option<usize>; 2], change: Option<&diff::LineRangeMapping>, paired: bool) -> Div {
        let split = self.options.layout == Layout::Split;
        let inserted = numbers[0].is_none();
        let mut lane = div().relative().flex_none().w(px(self.gutter_width())).h_full().flex().items_center()
            .text_size(px((self.source.metrics.font_size - 1.).max(10.))).text_color(wb.color("editorLineNumber.foreground"));
        if let Some(hunk) = change {
            let color = if split && !hunk.original.is_empty() && !hunk.modified.is_empty() {
                "editorGutter.modifiedBackground"
            } else if inserted {
                "editorGutter.addedBackground"
            } else {
                "editorGutter.deletedBackground"
            };
            let fill = color_mix(wb.color(color), 0.44, wb.color("editor.background"));
            if !split || paired {
                lane = lane.bg(fill);
            } else {
                lane = lane.child(bridge(inserted, fill));
            }
            lane = lane.text_color(wb.color("editorLineNumber.activeForeground"));
        }
        if self.options.line_numbers {
            for (side, number) in numbers.into_iter().enumerate() {
                lane = lane.child(div().flex_1().text_center().when_some(number, |label, number| {
                    label.debug_selector(move || format!("history-number-{side}-{number}")).child(number.to_string())
                }));
            }
        }
        if !split {
            let sign = change.map(|_| if inserted { "+" } else { "-" });
            lane = lane.child(div().w(px(18.)).text_center().children(sign));
        }
        lane
    }
}

/// The center gutter is one canvas when both revisions fit. A single strip connects
/// the top and bottom of a change, including an empty range on either side.
fn connect_changes(wb: &Workbench, diff: &Comparison, height: f32) -> impl IntoElement {
    let changes = diff.changes.iter().map(|change| {
        let color = if change.original.is_empty() {
            "editorGutter.addedBackground"
        } else if change.modified.is_empty() {
            "editorGutter.deletedBackground"
        } else {
            "editorGutter.modifiedBackground"
        };
        (change.original, change.modified, color_mix(wb.color(color), 0.44, wb.color("editor.background")))
    }).collect::<Vec<_>>();
    canvas(
        |_, _, _| (),
        move |bounds, _, window, _| {
            let at = |x: f32, line: usize| point(bounds.left() + bounds.size.width * x, bounds.top() + px((line - 1) as f32 * height));
            for &(left, right, color) in &changes {
                let mut path = PathBuilder::fill();
                path.move_to(at(0., left.start));
                path.line_to(at(0.38, left.start));
                path.cubic_bezier_to(at(0.62, right.start), at(0.47, left.start), at(0.53, right.start));
                path.line_to(at(1., right.start));
                path.line_to(at(1., right.end));
                path.line_to(at(0.62, right.end));
                path.cubic_bezier_to(at(0.38, left.end), at(0.53, right.end), at(0.47, left.end));
                path.line_to(at(0., left.end));
                path.close();
                if let Ok(path) = path.build() {
                    window.paint_path(path, color);
                }
            }
        },
    ).absolute().inset_0()
}

/// Taper an unpaired line toward the side where it has no counterpart.
fn bridge(inserted: bool, color: Rgba) -> impl IntoElement {
    canvas(
        |_, _, _| (),
        move |bounds, _, window, _| {
            let (start, end) = if inserted { (bounds.left(), bounds.right()) } else { (bounds.right(), bounds.left()) };
            let at = |fraction| start + (end - start) * fraction;
            let (top, bottom) = (bounds.top(), bounds.bottom());
            let mut path = PathBuilder::fill();
            path.move_to(point(at(0.38), top));
            path.cubic_bezier_to(point(at(0.62), bottom), point(at(0.47), top), point(at(0.53), bottom));
            path.line_to(point(end, bottom));
            path.line_to(point(end, top));
            path.close();
            if let Ok(path) = path.build() {
                window.paint_path(path, color);
            }
        },
    ).absolute().inset_0()
}
