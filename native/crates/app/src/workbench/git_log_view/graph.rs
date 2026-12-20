//! All visible rows, including WIP, share the same reference, graph and subject columns.
//! GraphRow is computed as the page loads. Painting reads only visible rows.

use super::*;

const SUBJECT_MIN: f32 = 158.;
const LABEL_PAD: f32 = 7.;
const WORKING_LANE: f32 = 16.;
const FIRST_LANE: f32 = 38.;
const LANE_WIDTH: f32 = 22.;
const NODE_RADIUS: f32 = 10.;

#[derive(Clone, Copy)]
pub(super) struct Columns {
    pub(super) refs: f32,
    pub(super) graph: f32,
    pub(super) author: f32,
    pub(super) date: f32,
    pub(super) hash: f32,
    pub(super) left: bool,
    spacing: f32,
}

impl Columns {
    pub(super) fn new(width: f32, lanes: u16, options: Options) -> Self {
        let mut budget = (width - SUBJECT_MIN - COLUMN_GAP * 2.).max(0.);
        // Leave a gap between parallel strokes even with all the optional columns turned on.
        let minimum = FIRST_LANE + NODE_RADIUS + 3. + 3. * f32::from(lanes.saturating_sub(1));
        let refs = (width * 0.15).clamp(96., 240.).min((budget - minimum).max(56.)).min(budget);
        budget -= refs;
        let mut take = |active: bool, wanted: f32| {
            if active && budget >= wanted + COLUMN_GAP + minimum {
                budget -= wanted + COLUMN_GAP;
                wanted
            } else {
                0.
            }
        };
        let author = take(options.author && width >= AUTHOR_FROM, if width < LOG_ROOM { AUTHOR_NARROW } else { AUTHOR_WIDTH });
        let date = take(options.date && width >= DATE_FROM, if width < LOG_ROOM { DATE_NARROW } else { DATE_WIDTH });
        let hash = take(options.hash, HASH_WIDTH);
        let graph = (width * 0.34).clamp(minimum, 420.).min(budget).floor();
        let spacing = ((graph - FIRST_LANE - NODE_RADIUS - 3.) / f32::from(lanes.saturating_sub(1).max(1))).clamp(0., LANE_WIDTH);
        Self { refs, graph, author, date, hash, left: options.labels_left, spacing }
    }

    fn lane(self, column: u16) -> f32 {
        FIRST_LANE + f32::from(column) * self.spacing
    }
}

impl Workbench {
    pub(super) fn git_columns(&self, window: &Window) -> Columns {
        let [.., width] = self.git_pane_widths(window);
        Columns::new(width, self.git.log.walk.lanes, self.git.options)
    }

    pub(super) fn log_heading(&self, window: &Window) -> Div {
        let columns = self.git_columns(window);
        let border = self.git_line();
        let label = |text: &'static str, id: &'static str| {
            div().h_full().pl(px(LABEL_PAD)).flex().items_center().border_r_1().border_color(border).overflow_hidden()
                .debug_selector(move || id.to_owned()).child(div().truncate().child(text))
        };
        let reference = || label("BRANCH / TAG", "git-header-refs").w(px(columns.refs)).flex_none();
        div().flex().items_center().whitespace_nowrap().flex_none().overflow_hidden().h(px(23.)).bg(self.color("activityBar.background"))
            .text_size(px(11.)).font_weight(gpui::FontWeight::MEDIUM).text_color(self.foreground_or("descriptionForeground"))
            .when(columns.left, |bar| bar.child(reference()))
            .child(label("GRAPH", "git-header-graph").w(px(columns.graph)).flex_none())
            .child(label("COMMIT MESSAGE", "git-header-message").flex_1().min_w_0())
            .when(!columns.left, |bar| bar.child(reference()))
            .when(columns.author > 0., |bar| bar.child(label("AUTHOR", "git-header-author").w(px(columns.author + COLUMN_GAP)).flex_none()))
            .when(columns.date > 0., |bar| bar.child(label("DATE", "git-header-date").w(px(columns.date + COLUMN_GAP)).flex_none()))
            .when(columns.hash > 0., |bar| bar.child(label("HASH", "git-header-hash").w(px(columns.hash + COLUMN_GAP)).flex_none()))
    }

    pub(super) fn lane_color(&self, color: u8) -> Rgba {
        let index = usize::from(color % git_log::LANE_COLORS);
        if self.theme.kind.is_high_contrast() || self.theme.kind.is_light() {
            return self.foreground_or(["charts.blue", "charts.purple", "charts.red", "charts.orange", "charts.green", "charts.yellow"][index]);
        }
        gpui::rgb([0x2982ff, 0xab48ec, 0xd63fae, 0xff6d41, 0x38aba1, 0xe9b13f][index])
    }

    pub(super) fn reference_cell(&self, row: usize, columns: Columns, color: Rgba) -> Div {
        let panel = self.color("panel.background");
        let fill = if self.theme.kind.is_high_contrast() { panel } else { color_mix(color, 0.22, panel) };
        let mut cell = div().flex().items_center().whitespace_nowrap().flex_none().w(px(columns.refs)).overflow_hidden().gap(px(4.)).px(px(LABEL_PAD)).text_size(px(12.));
        let Some(labels) = self.git.log.commits.get(row).and_then(|commit| self.git.labels.get(&commit.id)) else { return cell };
        let Some(first) = labels.first() else { return cell };
        let icon = match first.kind {
            RefKind::Local => "git-branch",
            RefKind::Remote => "cloud",
            RefKind::Tag => "tag",
        };
        let foreground = self.foreground_or("foreground");
        let badge = || div().h(px(22.)).rounded(px(3.)).bg(fill).flex().items_center().px(px(5.)).text_color(foreground)
            .when(self.theme.kind.is_high_contrast(), |badge| badge.border_1().border_color(color));
        cell = cell.debug_selector(move || format!("git-labels-{row}"))
            .child(badge().min_w_0().gap(px(4.)).child(div().min_w_0().truncate().text_ellipsis_start().child(first.text.clone())).child(self.icon(icon, 14., 13., foreground).flex_none()));
        if labels.len() > 1 {
            cell = cell.child(badge().flex_none().child(format!("+{}", labels.len() - 1)));
        }
        let names = labels.iter().map(|label| label.text.as_ref()).collect::<Vec<&str>>().join("\n");
        cell.relative().child(self.hover_target(("git-ref-names", row), HoverContent::Text(names), HoverOptions::mouse()))
    }

    pub(super) fn commit_graph(&self, row: usize, columns: Columns, color: Rgba, background: Rgba) -> Div {
        let commit = &self.git.log.commits[row];
        let node = self.git.log.graph.get(row);
        let column = node.map_or(0, |node| node.column);
        let x = columns.lane(column);
        let lines = node.map(|node| node.lines.iter().map(|line| (*line, self.lane_color(line.color))).collect::<Vec<_>>()).unwrap_or_default();
        let hc = self.theme.kind.is_high_contrast();
        let merge = commit.parents.len() > 1;
        let head = self.git.refs.head == Some(commit.id);
        let marked = self.git.options.highlight && self.git.log.current.get(row).copied().unwrap_or(false);
        let ribbon = (!hc).then(|| color_mix(color, if marked { 0.16 } else { 0.085 }, background));
        let labeled = self.git.options.labels_left && self.git.labels.contains_key(&commit.id);
        let link = color_mix(color, 0.38, background);
        let show_author = !merge && columns.spacing >= NODE_RADIUS * 1.8 && node.is_some();
        let radius = if show_author { NODE_RADIUS } else if head { 6. } else { 5. };
        let working = self.working_color();
        let pending = self.git.log.walk.head_row.is_some_and(|index| row <= index) && self.git.working.has_changes();
        let graph = canvas(
            |_, _, _| (),
            move |bounds, _, window, _| {
                let lane = |column: u16| bounds.left() + px(columns.lane(column));
                let (top, middle, bottom) = (bounds.top(), bounds.center().y, bounds.bottom());
                let center = point(lane(column), middle);
                if let Some(ribbon) = ribbon {
                    band(bounds, center.x, ribbon, color, window);
                }
                if labeled {
                    window.paint_quad(gpui::fill(Bounds::from_corners(point(bounds.left(), middle - px(0.5)), center + point(px(0.), px(0.5))), link));
                }
                if pending {
                    let end = if head { middle } else { bottom };
                    let left = bounds.left() + px(WORKING_LANE);
                    dashed(window, left, top, end, working);
                    if head {
                        window.paint_quad(gpui::fill(Bounds::from_corners(point(left, middle - px(0.75)), center + point(px(0.), px(0.75))), working));
                    }
                }
                for (line, color) in lines {
                    let (from, to) = match line.half {
                        Half::Upper => (point(lane(line.from), top), point(lane(line.to), middle)),
                        Half::Lower => (point(lane(line.from), middle), point(lane(line.to), bottom)),
                    };
                    if line.from == line.to {
                        window.paint_quad(gpui::fill(Bounds::from_corners(from - point(px(0.9), px(0.)), to + point(px(0.9), px(0.))), color));
                    } else {
                        let mut path = PathBuilder::stroke(px(1.8));
                        path.move_to(from);
                        let bend = (to.y - from.y) * 0.76;
                        match line.half {
                            Half::Upper => path.cubic_bezier_to(to, point(from.x, from.y + bend), point(from.x, to.y)),
                            Half::Lower => path.cubic_bezier_to(to, point(to.x, from.y), point(to.x, to.y - bend)),
                        }
                        if let Ok(path) = path.build() {
                            window.paint_path(path, color);
                        }
                    }
                }
                disc(window, center, radius, color);
                if show_author || head {
                    disc(window, center, radius - 2., background);
                    if !show_author {
                        disc(window, center, 2.5, color);
                    }
                }
            },
        );
        let mut frame = div().flex_none().relative().h_full().w(px(columns.graph)).overflow_hidden().child(graph.size_full());
        if show_author {
            let author = initials(&commit.author);
            frame = frame.child(div().absolute().left(px(x - radius)).top_0().w(px(radius * 2.)).h_full().flex().items_center().justify_center()
                .text_color(self.foreground_or("foreground")).text_size(px(9.)).font_weight(gpui::FontWeight::MEDIUM).child(author));
        }
        frame
    }

    pub(super) fn working_graph(&self, columns: Columns, changes: bool, background: Rgba) -> Div {
        let color = self.working_color();
        let ribbon = color_mix(color, 0.35, background);
        let connect = changes && self.git.log.walk.head_row.is_some();
        let graph = canvas(
            |_, _, _| (),
            move |bounds, _, window, _| {
                let center = point(bounds.left() + px(WORKING_LANE), bounds.center().y);
                band(bounds, center.x, ribbon, color, window);
                if connect {
                    dashed(window, center.x, center.y, bounds.bottom(), color);
                }
                disc(window, center, NODE_RADIUS, background);
                for i in 0..14 {
                    let angle = i as f32 * std::f32::consts::TAU / 14.;
                    disc(window, center + point(px(angle.cos() * 9.), px(angle.sin() * 9.)), 1., color);
                }
            },
        );
        div().flex_none().h_full().w(px(columns.graph)).overflow_hidden().child(graph.size_full())
    }
}

fn initials(name: &str) -> String {
    let mut words = name.split_whitespace();
    let first = words.next().and_then(|word| word.chars().next());
    let last = words.next_back().and_then(|word| word.chars().next());
    first.into_iter().chain(last).map(|ch| ch.to_uppercase().next().unwrap_or(ch)).collect()
}

fn disc(window: &mut Window, center: gpui::Point<gpui::Pixels>, radius: f32, color: Rgba) {
    let size = point(px(radius), px(radius));
    window.paint_quad(gpui::fill(Bounds::from_corners(center - size, center + size), color).corner_radii(px(radius)));
}

fn band(bounds: Bounds<gpui::Pixels>, left: gpui::Pixels, fill: Rgba, accent: Rgba, window: &mut Window) {
    let top = bounds.top() + px(3.);
    let end = bounds.bottom_right() - point(px(0.), px(3.));
    window.paint_quad(gpui::fill(Bounds::from_corners(point(left, top), end), fill));
    window.paint_quad(gpui::fill(Bounds::from_corners(point(end.x - px(2.), top), end), accent));
}

fn dashed(window: &mut Window, x: gpui::Pixels, mut y: gpui::Pixels, end: gpui::Pixels, color: Rgba) {
    while y < end {
        let bottom = (y + px(2.)).min(end);
        window.paint_quad(gpui::fill(Bounds::from_corners(point(x - px(0.8), y), point(x + px(0.8), bottom)), color));
        y += px(4.);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn narrow_graphs_keep_dense_lanes_distinct_before_optional_metadata() {
        let options = Options { author: true, date: true, hash: true, ..Options::default() };
        for (width, lanes) in [(544., 12), (LOG_MINIMUM, git_log::MAX_COLUMNS)] {
            let layout = Columns::new(width, lanes, options);
            assert!(layout.spacing >= 3.);
            assert!(layout.lane(lanes - 1) + NODE_RADIUS <= layout.graph);
            assert!(layout.graph + layout.refs + layout.author + layout.date + layout.hash + SUBJECT_MIN <= width);
        }
        assert_eq!(initials("Ana María Ruiz"), "AR");
        assert_eq!(initials("张"), "张");
    }
}
