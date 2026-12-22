//! OzmaCRM utils_colors.ts::editorialThemes and styles/editorial_table_list.scss.
use super::{Model, View, Workbench};
use crate::theme::{color_mix, contrast_ratio, make_opaque};
use crate::workbench::editor_view::parse_css_color;
use gpui::{Rgba, rgb};
use serde_json::Value;

const DESIGN_KEY: &str = "islecode.ozma.userViewDesign";

#[derive(Default, Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Design {
    #[default]
    IsleCode,
    OzmaCrm,
    Classic,
}

impl Design {
    pub const ALL: [(Self, &'static str); 3] = [(Self::IsleCode, "IsleCode"), (Self::OzmaCrm, "OzmaCRM"), (Self::Classic, "Classic")];

    pub fn cards(self) -> bool {
        self != Self::Classic
    }

    pub fn native(self) -> bool {
        self == Self::IsleCode
    }

    pub fn key(self) -> &'static str {
        match self {
            Self::IsleCode => "islecode",
            Self::OzmaCrm => "ozmacrm",
            Self::Classic => "classic",
        }
    }

    pub fn from_key(key: Option<&str>) -> Self {
        Self::ALL.iter().find_map(|(d, _)| (Some(d.key()) == key).then_some(*d)).unwrap_or_default()
    }

    pub fn row_height(self, header: bool, compact: bool) -> f32 {
        match (self, header, compact) {
            (Self::IsleCode, true, _) => 32.,
            (Self::IsleCode, false, true) => 30.,
            (Self::IsleCode, false, false) => 40.,
            (Self::OzmaCrm, true, _) => 40.,
            (Self::OzmaCrm, false, true) => 37.,
            (Self::OzmaCrm, false, false) => 49.,
            (Self::Classic, true, _) => 53.,
            (Self::Classic, false, true) => 42.,
            (Self::Classic, false, false) => 64.,
        }
    }
}

impl View {
    fn apply_design(&mut self, design: Design) {
        if let Some(parent) = self.parent.as_deref_mut() {
            parent.apply_design(design);
        }
        for grid in std::iter::once(&mut self.grid).chain(self.nested.grids_mut()) {
            if self.design.cards() != design.cards() {
                for cache in &mut grid.fields {
                    cache.take();
                }
            }
            grid.list.remeasure();
            grid.forms.remeasure();
        }
        self.design = design;
    }
}

#[derive(Clone, Copy)]
pub(super) struct Palette {
    pub page: Rgba,
    pub surface: Rgba,
    pub header: Rgba,
    pub hover: Rgba,
    pub border: Rgba,
    pub card_border: Rgba,
    pub focus: Rgba,
    pub input: Rgba,
    pub input_focused: Rgba,
    pub field_line: Rgba,
    pub focus_line: Rgba,
    pub error_line: Rgba,
    pub control: Rgba,
    pub text: Rgba,
    pub muted: Rgba,
    pub accent: Rgba,
    pub link: Rgba,
    pub on_accent: Rgba,
    pub selected: Rgba,
}

impl Palette {
    // FormGridBlock.vue::sectionTitleStyle colors the heading, not the controls underneath.
    pub(super) fn section_fill(&self, section: &super::form::geometry::Section, design: Design, high_contrast: bool) -> Option<Rgba> {
        let Some(color) = section.color.filter(|_| !high_contrast) else {
            return (design.native() && section.title.is_some()).then_some(self.header);
        };
        if section.title.is_none() {
            return Some(Rgba { a: (color.a * 4.).min(0.6), ..color });
        }
        let base = if design.native() { self.header } else { self.surface };
        let alpha = if design.native() { color.a.min(0.18) } else { color.a };
        let tint = make_opaque(Rgba { a: alpha, ..color }, base);
        Some(if contrast_ratio(tint, self.text) >= 4.5 { tint } else { base })
    }

    pub(super) fn status_fill(&self, color: Rgba) -> Rgba {
        // Preserve the hue of pale CRM statuses on either surface. Reference chips
        // paint their own link color over this fill.
        let tint = gpui::Hsla { l: 0.5, a: color.a.min(0.16), ..color.into() };
        let fill = make_opaque(tint.into(), self.surface);
        if contrast_ratio(fill, self.link) >= 4.5 && contrast_ratio(fill, self.text) >= 4.5 {
            fill
        } else {
            make_opaque(gpui::Hsla { a: tint.a * 0.5, ..tint }.into(), self.surface)
        }
    }
}

impl Workbench {
    pub(super) fn ozma_cell_colors(&self, model: &Model, row: usize, col: usize, p: &Palette) -> (Option<Rgba>, Option<Rgba>) {
        if self.theme.kind.is_high_contrast() {
            return (None, None);
        }
        let (bg, fg) = variant(model.attr(row, col, "cell_variant"));
        let bg = bg.or_else(|| model.attr(row, col, "cell_color").as_str().and_then(parse_css_color));
        if self.ozma.as_ref().is_some_and(|view| !view.design.native()) {
            return (bg, fg);
        }
        let bg = bg.filter(|color| color.a > 0.).map(|color| p.status_fill(color));
        let surface = bg.unwrap_or(p.surface);
        let fg = fg.filter(|color| contrast_ratio(make_opaque(*color, surface), surface) >= 4.5);
        (bg, fg)
    }

    pub(super) fn ozma_design(&self) -> Design {
        Design::from_key(self.profile_storage.lock().unwrap().get(DESIGN_KEY))
    }

    pub(super) fn ozma_switch_design(&mut self, design: Design) {
        let Some(view) = self.ozma.as_mut().filter(|v| v.idle()) else { return };
        view.grid.columns.layouts = false;
        if view.design != design {
            view.apply_design(design);
            self.profile_storage.lock().unwrap().set(DESIGN_KEY, design.key().to_owned());
        }
    }

    pub(super) fn ozma_palette(&self) -> Palette {
        let design = self.ozma.as_ref().map(|v| v.design).unwrap_or_default();
        let hc = self.theme.kind.is_high_contrast();
        if design != Design::OzmaCrm || hc {
            let surface = self.color("editor.background");
            let islands = design.native() && !hc && self.islands_design();
            let text = self.color("foreground");
            let control = if hc {
                self.foreground_or("contrastBorder")
            } else {
                self.theme.color("input.border").filter(|c| c.a > 0.).unwrap_or_else(|| color_mix(text, 0.21, surface))
            };
            let border = if hc { control } else { color_mix(text, 0.13, surface) };
            let error = self.color("errorForeground");
            let header = if hc { surface } else { color_mix(text, 0.04, surface) };
            return Palette {
                page: if islands {
                    self.shell_background(true)
                } else if design.native() && !hc {
                    color_mix(self.shell_background(true), 0.52, surface)
                } else {
                    surface
                },
                surface,
                header,
                hover: self.color("list.hoverBackground"),
                border,
                card_border: if islands { self.island_card_border("editor.background") } else { border },
                focus: if hc { control } else { self.color("focusBorder") },
                input: if design.native() { self.field_fill(false) } else { surface },
                input_focused: if design.native() { self.field_fill(true) } else { surface },
                field_line: if design.native() { self.field_border(false, None, control) } else { control },
                focus_line: if design.native() { self.field_border(true, None, control) } else { self.color("focusBorder") },
                error_line: if design.native() { self.field_border(false, Some(error), control) } else { error },
                control,
                text,
                muted: self.foreground_or("descriptionForeground"),
                accent: self.color("button.background"),
                link: self.foreground_or("textLink.foreground"),
                on_accent: self.foreground_or("button.foreground"),
                selected: self.color("list.inactiveSelectionBackground"),
            };
        }
        let light = self.theme.kind.is_light();
        let c = |l, d| rgb(if light { l } else { d });
        let surface = c(0xffffff, 0x17181b);
        let table = self
            .ozma
            .as_ref()
            .is_some_and(|v| matches!(v.layout, super::Layout::Table | super::Layout::Menu) && v.detail.is_none());
        let accent = if table { c(0x4b58c7, 0xaebcff) } else { c(0x15635a, 0x5ee0cb) };
        Palette {
            page: c(0xf7f7f4, 0x0f1012),
            surface,
            header: c(0xfafaf7, 0x1a1b1f),
            hover: c(0xf9f8f5, 0x1c1d21),
            border: c(0xe6e5df, 0x28292c),
            card_border: c(0xe6e5df, 0x28292c),
            focus: accent,
            input: surface,
            input_focused: surface,
            field_line: c(0xd5d4cc, 0x353639),
            focus_line: accent,
            error_line: self.color("errorForeground"),
            control: c(0xd5d4cc, 0x353639),
            text: c(0x141413, 0xedeef0),
            muted: c(0x6b6b66, 0xa5a6ae),
            accent,
            link: accent,
            on_accent: if table { c(0xffffff, 0x151a34) } else { c(0xfdfdfb, 0x0f1012) },
            selected: color_mix(accent, 0.07, surface),
        }
    }
}

pub(super) fn variant(value: &Value) -> (Option<Rgba>, Option<Rgba>) {
    if let Some(name) = value.as_str() {
        let background = match name {
            "primary" => rgb(0x15635a),
            "secondary" => rgb(0x6c757d),
            "success" => rgb(0x198754),
            "danger" | "error" => rgb(0xdc3545),
            "warning" => rgb(0xffc107),
            "info" => rgb(0x0dcaf0),
            "light" => rgb(0xf8f9fa),
            "dark" => rgb(0x212529),
            _ => return (parse_css_color(name), None),
        };
        (Some(background), Some(rgb(if matches!(name, "light" | "warning" | "info") { 0x141413 } else { 0xffffff })))
    } else {
        (value["background"].as_str().and_then(parse_css_color), value["foreground"].as_str().and_then(parse_css_color))
    }
}
