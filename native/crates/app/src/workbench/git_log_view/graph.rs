//! All visible rows, including WIP, share the same reference, graph and subject columns.
//! GraphRow is computed as the page loads. Painting reads only visible rows.

use super::*;
use crate::workbench::avatars::initials;
use gpui::ContentMask;

const SUBJECT_MIN: f32 = 158.;
const LABEL_PAD: f32 = 7.;
const COLUMN_MIN: f32 = 56.;
const WORKING_LANE: f32 = 16.;
const FIRST_LANE: f32 = 38.;
const LANE_WIDTH: f32 = 22.;
const NODE_RADIUS: f32 = 10.;
/// Closer lanes would run into the pictures. A graph that needs more room scrolls sideways.
const LEAST_LANE_WIDTH: f32 = 18.;
/// Beside the scrolled lanes: the nodes of the lanes out of sight, over the row's accent.
const PINNED_WIDTH: f32 = 28.;
const PINNED_LEFT: f32 = NODE_RADIUS + 3.;
pub(in crate::workbench) const GRAPH_SCROLL: &str = "git-graph";

#[derive(Clone, Copy)]
pub(super) struct Columns {
    pub(super) refs: f32,
    pub(super) graph: f32,
    pub(super) author: f32,
    pub(super) date: f32,
    pub(super) hash: f32,
    pub(super) left: bool,
    spacing: f32,
    /// The width of all lanes, and of the part of the column they show in.
    content: f32,
    lanes: f32,
    scroll: f32,
}

impl Columns {
    pub(super) fn new(width: f32, lanes: u16, options: Options) -> Self {
        // A width the user dragged wins over the automatic one while the message keeps its least width.
        let chosen = |width: f32| (width > 0.).then_some(width);
        let mut budget = (width - SUBJECT_MIN - COLUMN_GAP * 2.).max(0.);
        let edge = FIRST_LANE + NODE_RADIUS + 3.;
        let gaps = f32::from(lanes.saturating_sub(1));
        // With more lanes than fit, two and the pinned nodes keep their place.
        let minimum = edge + (LEAST_LANE_WIDTH * gaps).min(LEAST_LANE_WIDTH + PINNED_WIDTH);
        let least_graph = if options.graph_width > 0. { COLUMN_MIN } else { minimum };
        let refs = chosen(options.refs_width).map_or_else(|| (width * 0.15).clamp(96., 240.), |refs| refs.max(COLUMN_MIN)).min((budget - least_graph).max(COLUMN_MIN)).min(budget);
        budget -= refs;
        let mut take = |active: bool, dragged: f32, automatic: f32| {
            // A column dragged too wide takes what there is. One without a chosen width goes away when it does not fit.
            let wanted = chosen(dragged).map_or(automatic, |width| width.max(COLUMN_MIN).min((budget - COLUMN_GAP - least_graph).max(COLUMN_MIN)));
            if active && budget >= wanted + COLUMN_GAP + least_graph {
                budget -= wanted + COLUMN_GAP;
                wanted
            } else {
                0.
            }
        };
        let author = take(options.author && width >= AUTHOR_FROM, options.author_width, if width < LOG_ROOM { AUTHOR_NARROW } else { AUTHOR_WIDTH });
        let date = take(options.date && width >= DATE_FROM, options.date_width, if width < LOG_ROOM { DATE_NARROW } else { DATE_WIDTH });
        let hash = take(options.hash, options.hash_width, HASH_WIDTH);
        let graph = chosen(options.graph_width).map_or_else(|| (width * 0.34).clamp(minimum, 420.), |graph| graph.max(COLUMN_MIN)).min(budget).floor();
        let spacing = ((graph - edge) / gaps.max(1.)).clamp(LEAST_LANE_WIDTH, LANE_WIDTH);
        let content = edge + spacing * gaps;
        let lanes = if content > graph { (graph - PINNED_WIDTH).max(0.) } else { graph };
        Self { refs, graph, author, date, hash, left: options.labels_left, spacing, content, lanes, scroll: 0. }
    }

    pub(super) fn scrolled(self, scroll: f32) -> Self {
        Self { scroll: if self.overflows() { scroll.clamp(0., self.content - self.lanes) } else { 0. }, ..self }
    }

    fn overflows(self) -> bool {
        self.content > self.graph
    }

    pub(super) fn width(self, sash: Sash) -> f32 {
        match sash {
            Sash::Refs => self.refs,
            Sash::Graph => self.graph,
            Sash::Author => self.author,
            Sash::Date => self.date,
            Sash::Hash => self.hash,
            Sash::Branches | Sash::Details | Sash::Files => 0.,
        }
    }

    fn lane(self, column: u16) -> f32 {
        FIRST_LANE + f32::from(column) * self.spacing - self.scroll
    }

    /// Where a node on the lane at `x` shows, and whether that is at an edge because its lane is out of sight.
    fn node(self, x: f32) -> (f32, bool) {
        if !self.overflows() {
            (x, false)
        } else if x + NODE_RADIUS > self.lanes {
            (self.graph - PINNED_WIDTH / 2. - 1., true)
        } else {
            (x.max(PINNED_LEFT), x < PINNED_LEFT)
        }
    }
}

impl Columns {
    /// Paints what belongs to the lanes in the part of `bounds` they show in, with a shade where they go on under the
    /// pinned nodes.
    fn in_sight(self, bounds: Bounds<gpui::Pixels>, shade: Option<Rgba>, window: &mut Window, paint: impl FnOnce(&mut Window)) {
        if !self.overflows() {
            return paint(window);
        }
        let end = point(bounds.left() + px(self.lanes), bounds.bottom());
        window.with_content_mask(Some(ContentMask { bounds: Bounds::from_corners(bounds.origin, end) }), |window| {
            paint(window);
            if let Some(shade) = shade {
                let fade = gpui::linear_gradient(90., gpui::linear_color_stop(Rgba { a: 0., ..shade }, 0.), gpui::linear_color_stop(shade, 1.));
                window.paint_quad(gpui::fill(Bounds::from_corners(point(end.x - px(8.), bounds.top()), end), fade));
            }
        });
    }
}

impl Workbench {
    pub(super) fn git_columns(&self, window: &Window) -> Columns {
        let [.., width] = self.git_pane_widths(window);
        Columns::new(width, self.git.log.walk.lanes, self.git.options).scrolled(-f32::from(self.git.graph_scroll.offset().x))
    }

    /// Lies over the lanes for the sideways wheel and the scrollbar; the rows read the offset.
    pub(super) fn graph_scroller(&self, columns: Columns, cx: &mut Context<Self>) -> Option<Div> {
        columns.overflows().then(|| {
            let content = div().id("git-graph-scroll").size_full().overflow_x_scroll().track_scroll(&self.git.graph_scroll)
                .child(div().w(px(columns.content)).h_full().flex_none());
            div().absolute().top_0().bottom_0().left(px(if columns.left { columns.refs } else { 0. })).w(px(columns.lanes))
                .debug_selector(|| "git-graph-scroll".into()).child(content).child(self.scrollable_layer(GRAPH_SCROLL, &self.git.graph_scroll, cx))
        })
    }

    fn lanes_shade(&self) -> Option<Rgba> {
        (!self.theme.kind.is_high_contrast()).then(|| gpui::rgba(if self.theme.kind.is_light() { 0x00000018 } else { 0x00000050 }))
    }

    pub(super) fn log_heading(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let columns = self.git_columns(window);
        let border = self.git_line();
        let label = |text: &'static str, id: &'static str| {
            div().h_full().relative().pl(px(LABEL_PAD)).flex().items_center().border_r_1().border_color(border)
                .debug_selector(move || id.to_owned()).child(div().min_w_0().truncate().child(text))
        };
        let mut metadata = |text, id, sash, width: f32| (width > 0.).then(|| label(text, id).w(px(width + COLUMN_GAP)).flex_none().child(self.log_column_sash(sash, true, cx)));
        let trailing = [
            metadata("AUTHOR", "git-header-author", Sash::Author, columns.author),
            metadata("DATE", "git-header-date", Sash::Date, columns.date),
            metadata("HASH", "git-header-hash", Sash::Hash, columns.hash),
        ];
        let reference = label("BRANCH / TAG", "git-header-refs").w(px(columns.refs)).flex_none().child(self.log_column_sash(Sash::Refs, !columns.left, cx));
        let (left, right) = if columns.left { (Some(reference), None) } else { (None, Some(reference)) };
        div().flex().items_center().whitespace_nowrap().flex_none().overflow_hidden().h(px(23.)).bg(self.color("activityBar.background"))
            .text_size(px(11.)).font_weight(gpui::FontWeight::MEDIUM).text_color(self.foreground_or("descriptionForeground"))
            .children(left)
            .child(label("GRAPH", "git-header-graph").w(px(columns.graph)).flex_none().child(self.log_column_sash(Sash::Graph, false, cx)))
            .child(label("COMMIT MESSAGE", "git-header-message").flex_1().min_w_0())
            .children(right)
            .children(trailing.into_iter().flatten())
    }

    /// The sash on an edge of a heading: the left one of a column after the message, which takes the space that is left.
    fn log_column_sash(&self, sash: Sash, left: bool, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let size = self.sash_size().max(7.);
        let cover = div().absolute().top_0().bottom_0().w(px(size)).flex().justify_center().map(|cover| if left { cover.left(px(-size / 2.)) } else { cover.right(px(-size / 2.)) });
        let active = self.git_sash_active(sash);
        gpui::deferred(self.git_sash_handle(sash, cover, cx).child(div().w(px(2.)).h_full().when(active, |line| line.bg(self.git_sash_color()))))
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
        let (x, pinned) = columns.node(columns.lane(column));
        let lines = node.map(|node| node.lines.iter().map(|line| (*line, self.lane_color(line.color))).collect::<Vec<_>>()).unwrap_or_default();
        let hc = self.theme.kind.is_high_contrast();
        let merge = commit.parents.len() > 1;
        let head = self.git.refs.head == Some(commit.id);
        let marked = self.git.options.highlight && self.git.log.current.get(row).copied().unwrap_or(false);
        let ribbon = (!hc).then(|| color_mix(color, if marked { 0.16 } else { 0.085 }, background));
        let labeled = self.git.options.labels_left && self.git.labels.contains_key(&commit.id);
        let link = color_mix(color, 0.38, background);
        let show_author = !merge && node.is_some();
        let radius = if show_author { NODE_RADIUS } else if head { 6. } else { 5. };
        let node_color = if pinned { color_mix(color, 0.5, background) } else { color };
        let shade = self.lanes_shade();
        let working = self.working_color();
        let pending = self.git.log.walk.head_row.is_some_and(|index| row <= index) && self.git.working.has_changes();
        let graph = canvas(
            |_, _, _| (),
            move |bounds, _, window, _| {
                let lane = |column: u16| bounds.left() + px(columns.lane(column));
                let (top, middle, bottom) = (bounds.top(), bounds.center().y, bounds.bottom());
                let center = point(bounds.left() + px(x), middle);
                if let Some(ribbon) = ribbon {
                    band(bounds, center.x, ribbon, color, window);
                }
                if labeled {
                    window.paint_quad(gpui::fill(Bounds::from_corners(point(bounds.left(), middle - px(0.5)), center + point(px(0.), px(0.5))), link));
                }
                columns.in_sight(bounds, shade, window, |window| {
                    if pending {
                        let end = if head { middle } else { bottom };
                        let left = bounds.left() + px(WORKING_LANE - columns.scroll);
                        dashed(window, left, top, end, working);
                        if head {
                            window.paint_quad(gpui::fill(Bounds::from_corners(point(left, middle - px(0.75)), point(lane(column), middle + px(0.75))), working));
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
                });
                disc(window, center, radius, node_color);
                if show_author || head {
                    disc(window, center, radius - 2., background);
                    if !show_author {
                        disc(window, center, 2.5, node_color);
                    }
                }
            },
        );
        let mut frame = div().flex_none().relative().h_full().w(px(columns.graph)).overflow_hidden().child(graph.size_full());
        if show_author {
            let node = div().absolute().left(px(x - radius)).top_0().w(px(radius * 2.)).h_full().flex().items_center().justify_center().when(pinned, |node| node.opacity(0.5));
            // The disc under the picture stays as its ring in the lane's color.
            let inner = px(radius * 2. - 3.);
            frame = frame.child(match self.avatar_picture(&commit.email) {
                Some(picture) => node.child(gpui::img(picture).size(inner).rounded_full()),
                None => node.text_color(self.foreground_or("foreground")).text_size(px(9.)).font_weight(gpui::FontWeight::MEDIUM).child(initials(&commit.author)),
            });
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
                let lane = WORKING_LANE - columns.scroll;
                let center = point(bounds.left() + px(columns.node(lane).0), bounds.center().y);
                band(bounds, center.x, ribbon, color, window);
                columns.in_sight(bounds, None, window, |window| {
                    if connect {
                        dashed(window, bounds.left() + px(lane), center.y, bounds.bottom(), color);
                    }
                });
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
    fn narrow_graphs_keep_lanes_apart_and_pin_the_nodes_out_of_sight() {
        let options = Options { author: true, date: true, hash: true, ..Options::default() };
        for (width, lanes) in [(544., 12), (LOG_MINIMUM, git_log::MAX_COLUMNS)] {
            let layout = Columns::new(width, lanes, options);
            assert_eq!(layout.spacing, LEAST_LANE_WIDTH);
            assert_eq!(layout.node(layout.lane(0)), (FIRST_LANE, false));
            let (pinned, out) = layout.node(layout.lane(lanes - 1));
            assert!(out && pinned - NODE_RADIUS >= layout.lanes && pinned + NODE_RADIUS <= layout.graph);
            let end = layout.scrolled(f32::MAX);
            assert!(!end.node(end.lane(lanes - 1)).1, "the last lane scrolls into sight");
            assert_eq!(end.node(end.lane(0)), (PINNED_LEFT, true));
            assert!(layout.graph + layout.refs + layout.author + layout.date + layout.hash + SUBJECT_MIN <= width);
        }
    }

    #[test]
    fn lanes_that_fit_do_not_scroll() {
        let layout = Columns::new(1200., 10, Options::default()).scrolled(50.);
        assert!(layout.spacing > LEAST_LANE_WIDTH && !layout.overflows());
        assert_eq!(layout.lane(0), FIRST_LANE);
        assert!(layout.lane(9) + NODE_RADIUS <= layout.graph);
    }

    #[test]
    fn a_dragged_column_keeps_its_width_and_the_message_its_least_one() {
        let options = Options { author: true, date: true, hash: true, ..Options::default() };
        let automatic = Columns::new(1200., 3, options);
        let dragged = Columns::new(1200., 3, Options { refs_width: 300., graph_width: 90., author_width: 200., ..options });
        assert_eq!((dragged.refs, dragged.graph, dragged.author), (300., 90., 200.));
        assert_eq!((dragged.date, dragged.hash), (automatic.date, automatic.hash), "the others stay automatic");
        let wide = Columns::new(700., 3, Options { refs_width: 5000., graph_width: 5000., author_width: 5000., ..options });
        assert!(wide.graph >= 0. && wide.graph + wide.refs + wide.author + wide.date + wide.hash + SUBJECT_MIN <= 700.);
        let wide = Columns::new(700., 3, Options { author_width: 5000., ..options });
        assert!(wide.author > AUTHOR_NARROW, "a column dragged too wide takes what there is");
    }
}
