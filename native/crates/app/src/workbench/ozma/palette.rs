//! OzmaCRM utils_colors.ts::editorialThemes and styles/editorial_table_list.scss.
use super::{View, Workbench};
use crate::theme::{color_mix, parse_hex};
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
    pub control: Rgba,
    pub text: Rgba,
    pub muted: Rgba,
    pub accent: Rgba,
    pub link: Rgba,
    pub on_accent: Rgba,
    pub selected: Rgba,
}

impl Workbench {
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
                input: if islands { self.color("input.background") } else { surface },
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
            _ => return (parse_hex(name), None),
        };
        (Some(background), Some(rgb(if matches!(name, "light" | "warning" | "info") { 0x141413 } else { 0xffffff })))
    } else {
        (value["background"].as_str().and_then(parse_hex), value["foreground"].as_str().and_then(parse_hex))
    }
}
