//! The Components page: the platforms of the Xcode in use, the Metal Toolchain and the runtimes that are left.

use super::super::super::extension_editor::from_now;
use super::*;
use crate::xcode_settings::components::{Kind, Platform, State};

const PLATFORMS_CARD: usize = 0;
const OTHER_COMPONENTS_CARD: usize = 1;
const OTHER_PLATFORMS_CARD: usize = 2;
const IN_XCODE: &str = "Predictive Code Completion, Codex, Claude Agent and Developer Documentation";

pub(super) fn controls(components: &Components, downloads: &HashMap<String, Download>, deleting: &HashSet<String>) -> Vec<(usize, Control)> {
    let of = |card: usize, component: &Component| -> Vec<(usize, Control)> {
        let id = component.id();
        let busy = is_busy(component, downloads, deleting);
        let mut controls = Vec::new();
        if downloads.contains_key(&id) {
            controls.push((card, Control::Cancel(id.clone())));
        } else if component.state == State::Missing && !busy {
            controls.push((card, Control::Get(id.clone())));
        }
        if has_details(component) && !busy {
            controls.push((card, Control::Details(id)));
        }
        controls
    };
    let mut controls: Vec<_> = components.platforms.iter().flat_map(|platform| of(PLATFORMS_CARD, platform)).collect();
    controls.extend(of(OTHER_COMPONENTS_CARD, &components.metal));
    controls.push((OTHER_COMPONENTS_CARD, Control::OpenXcode));
    controls.extend(components.others.iter().flat_map(|other| of(OTHER_PLATFORMS_CARD, other)));
    controls
}

fn has_details(component: &Component) -> bool {
    !component.build.is_empty() && component.state != State::Missing
}

pub(super) fn popup(component: &Component, control: Control) -> XcodePopup {
    let mut items = Vec::new();
    if let Some(path) = &component.path {
        items.push(Item::new("Reveal in Finder", false, Choice::Reveal(path.clone())));
    }
    if component.deletable {
        items.push(Item::new("Delete...", false, Choice::Delete(component.id())));
    }
    let mut popup = XcodePopup::new(control, items);
    popup.facts = vec![("Build", component.build.clone()), ("Identifier", component.identifier.clone())];
    popup.facts.extend(component.path.as_ref().map(|path| ("Path", path.to_string_lossy().into_owned())));
    popup
}

/// The dialog's message and detail; the size is what the disk gets back.
pub(super) fn delete_question(component: &Component) -> (String, String) {
    let size = component.size.map(|size| format!("It takes {}. ", size_label(size))).unwrap_or_default();
    let again = match component.kind {
        Kind::Runtime(_) => "Simulators that use it stop working until it is installed again.",
        Kind::Platform(_) => "Simulators that use it stop working until you get it again.",
        Kind::MetalToolchain => "Metal shaders do not build until you get it again.",
    };
    (format!("Delete {}?", component.name), format!("{size}{again}"))
}

/// Gigabytes of a thousand megabytes, as Finder, Xcode and the disk count them; `format_size` counts in 1024.
fn size_label(size: u64) -> String {
    let megabytes = size as f64 / 1e6;
    match megabytes < 1000. {
        true => crate::nls::localize_args("vs/workbench/contrib/update/common/updateUtils#update.megabytes", "{0} MB", &[&format!("{megabytes:.0}")]),
        false => crate::nls::localize_args("vs/workbench/contrib/update/common/updateUtils#update.gigabytes", "{0} GB", &[&format!("{:.2}", megabytes / 1000.)]),
    }
}

impl Workbench {
    pub(super) fn components_cards(&self, components: &Components, framed: Option<&Control>, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let section = |title: &'static str, note: Option<String>, rows: Vec<AnyElement>| {
            let mut card = self.xcode_card("xcode-card-components");
            for (index, row) in rows.into_iter().enumerate() {
                card = card.when(index > 0, |card| card.child(self.xcode_line())).child(row);
            }
            let title = div().flex().gap(px(8.)).child(div().flex_none().font_weight(FontWeight::SEMIBOLD).child(title)).children(note.map(|note| self.xcode_text(note, true)));
            div().flex().flex_col().gap(px(8.)).child(title).child(card).into_any_element()
        };
        let rows = |list: &[Component], cx: &mut Context<Self>| list.iter().map(|component| self.component_row(component, framed, cx)).collect::<Vec<_>>();
        let mut cards = vec![
            section("Platforms", Some(components.xcode.title()), rows(&components.platforms, cx)),
            section("Other Components", None, vec![self.component_row(&components.metal, framed, cx), self.in_xcode_row(framed, cx)]),
        ];
        if !components.others.is_empty() {
            cards.push(section("Other Installed Platforms", None, rows(&components.others, cx)));
        }
        cards
    }

    fn component_row(&self, component: &Component, framed: Option<&Control>, cx: &mut Context<Self>) -> AnyElement {
        let xcode = &self.settings_editor.xcode;
        let id = component.id();
        let download = xcode.downloads.get(&id);
        let deleting = xcode.deleting.contains(&id);
        let busy = is_busy(component, &xcode.downloads, &xcode.deleting);
        let installed = matches!(component.state, State::Installed | State::BuiltIn);
        let color = if installed { self.color("textLink.foreground") } else { self.color("descriptionForeground") };
        let note = match (&component.state, download) {
            (_, Some(download)) if download.line.is_empty() => Some("Starting the download...".to_owned()),
            (_, Some(download)) => Some(download.line.clone()),
            (State::BuiltIn, _) => Some("Built-in".into()),
            (State::Installed, _) => component.size.map(size_label),
            (State::Missing, _) => Some("Not installed".into()),
            (State::Unknown(message), _) => Some(message.clone()),
        };
        let trailing = match download {
            Some(download) => Some(download.share.map_or_else(String::new, |share| format!("{share:.0}%"))),
            None if deleting => Some("Deleting...".to_owned()),
            None => component.last_used.map(|date| format!("Last used {}", from_now(date as f64))),
        };
        let bar = download.map(|download| {
            let share = download.share.unwrap_or(0.) / 100.;
            div()
                .id(SharedString::from(format!("xcode-progress-{id}")))
                .role(gpui::Role::ProgressIndicator)
                .aria_label(format!("Downloading {}", component.name))
                .when_some(download.share, |bar, share| bar.aria_numeric_value(share as f64).aria_min_numeric_value(0.).aria_max_numeric_value(100.))
                .mt(px(4.))
                .h(px(3.))
                .rounded(px(1.5))
                .bg(self.settings_divider())
                .child(div().h_full().w(gpui::relative(share)).rounded(px(1.5)).bg(self.color("progressBar.background")))
        });
        let action = match download {
            Some(_) => Some(self.xcode_named_button(Control::Cancel(id.clone()), "Cancel", format!("Cancel Downloading {}", component.name), framed, cx)),
            None if component.state == State::Missing && !busy => Some(self.xcode_named_button(Control::Get(id.clone()), "Get", format!("Get {}", component.name), framed, cx)),
            None => None,
        };
        let details = (has_details(component) && !busy).then(|| self.xcode_icon_button(Control::Details(id.clone()), "info", self.foreground_or("icon.foreground"), format!("Details of {}", component.name), framed, cx));
        div()
            .debug_selector(|| format!("xcode-component-{id}"))
            .min_h(px(38.))
            .flex()
            .items_center()
            .gap(px(10.))
            .child(self.icon(component_icon(component.kind), 22., 18., color).flex_none())
            .child(div().flex_1().min_w_0().child(self.xcode_text(component.name.clone(), false)).children(note.map(|note| self.xcode_text(note, true))).children(bar))
            .children(trailing.map(|text| self.xcode_text(text, true).flex_none()))
            .children(action)
            .children(details)
            .into_any_element()
    }

    /// The components no tool lists or gets.
    fn in_xcode_row(&self, framed: Option<&Control>, cx: &mut Context<Self>) -> AnyElement {
        div()
            .min_h(px(38.))
            .flex()
            .items_center()
            .gap(px(10.))
            .child(self.icon("extensions", 22., 18., self.color("descriptionForeground")).flex_none())
            .child(div().flex_1().min_w_0().child(IN_XCODE))
            .child(self.xcode_named_button(Control::OpenXcode, "Manage in Xcode", "Manage the Other Components in Xcode".into(), framed, cx))
            .into_any_element()
    }
}

fn component_icon(kind: Kind) -> &'static str {
    match kind {
        Kind::MetalToolchain => "tools",
        Kind::Platform(platform) | Kind::Runtime(platform) => match platform {
            Platform::MacOs => "device-desktop",
            Platform::Ios => "device-mobile",
            Platform::WatchOs => "watch",
            Platform::TvOs => "vm",
            Platform::VisionOs => "eye",
        },
    }
}
