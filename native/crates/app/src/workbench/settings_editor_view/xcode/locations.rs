//! The Locations page: Derived Data, Archives, Compilation Cache, Command Line Tools and Custom Paths.

use std::path::PathBuf;

use super::*;
use crate::xcode_settings::application_of;
use crate::xcode_settings::locations::PlaceKind;

const TOOLS_CARD: usize = 3;
const PATHS_CARD: usize = 4;

pub(super) fn controls(locations: &Locations, selected_path: Option<&str>) -> Vec<(usize, Control)> {
    let mut controls = Vec::new();
    for (card, location) in [Location::DerivedData, Location::Archives, Location::CompilationCache].into_iter().enumerate() {
        controls.push((card, Control::Location(location)));
        if locations.place(location).exists {
            controls.push((card, Control::Reveal(location)));
        }
        if location == Location::DerivedData {
            controls.push((card, Control::BuildLocation));
        }
    }
    controls.push((TOOLS_CARD, Control::CommandLineTools));
    if tools_path(locations).is_some() {
        controls.push((TOOLS_CARD, Control::RevealTools));
    }
    controls.extend(locations.paths.iter().map(|path| (PATHS_CARD, Control::Path(path.name.clone()))));
    controls.push((PATHS_CARD, Control::AddPath));
    if selected(locations, selected_path) {
        controls.push((PATHS_CARD, Control::RemovePath));
    }
    controls
}

fn selected(locations: &Locations, selected_path: Option<&str>) -> bool {
    locations.paths.iter().any(|path| Some(path.name.as_str()) == selected_path)
}

/// The Xcode of xcode-select, or the folder of the Command Line Tools.
pub(super) fn tools_path(locations: &Locations) -> Option<PathBuf> {
    let selected = locations.selected.as_deref()?;
    Some(application_of(selected).unwrap_or_else(|| selected.into()))
}

pub(super) fn popup(locations: &Locations, control: &Control) -> Option<XcodePopup> {
    let items = match control {
        Control::Location(location) => {
            let place = locations.place(*location);
            let mut items = vec![Item::new("Default", place.kind == PlaceKind::Default, Choice::Default(*location)), Item::new("Custom...", place.kind == PlaceKind::Custom, Choice::Folder(*location))];
            if *location == Location::CompilationCache {
                items.push(Item { starts_group: true, ..Item::new("Automatic Size", locations.cache_limit.is_none(), Choice::AutomaticLimit) });
                items.push(Item::new("Custom Limit...", locations.cache_limit.is_some(), Choice::Ask(Question::CacheLimit)));
            }
            items
        }
        Control::BuildLocation => vec![
            Item::new("Unique", locations.build == BuildLocation::Unique, Choice::Build(BuildLocation::Unique)),
            Item::new("Shared Folder...", matches!(locations.build, BuildLocation::Shared(_)), Choice::Ask(Question::SharedFolder)),
            Item::new("Legacy", locations.build == BuildLocation::Legacy, Choice::Build(BuildLocation::Legacy)),
        ],
        Control::CommandLineTools => {
            let current = locations.selected_xcode();
            locations.xcodes.iter().map(|xcode| Item { note: xcode.app.display().to_string(), ..Item::new(xcode.title(), Some(xcode) == current, Choice::Use(xcode.clone())) }).collect()
        }
        _ => return None,
    };
    let mut popup = XcodePopup::new(control.clone(), items);
    match (control, &locations.build) {
        (Control::Location(location), _) => popup.facts.push(("Path", locations.place(*location).path.clone())),
        (Control::BuildLocation, BuildLocation::Shared(folder)) => popup.facts.push(("Folder", folder.clone())),
        // Its paths are Xcode's to edit; choosing another entry leaves it.
        (Control::BuildLocation, BuildLocation::Custom) => popup.facts.push(("Current", "Custom paths set in Xcode".into())),
        _ => {}
    }
    Some(popup)
}

impl Workbench {
    pub(super) fn locations_cards(&self, locations: &Locations, framed: Option<&Control>, cx: &mut Context<Self>) -> Vec<AnyElement> {
        vec![
            self.location_card(locations, Location::DerivedData, framed, cx),
            self.location_card(locations, Location::Archives, framed, cx),
            self.location_card(locations, Location::CompilationCache, framed, cx),
            self.tools_card(locations, framed, cx),
            self.paths_card(locations, framed, cx),
        ]
    }

    fn location_card(&self, locations: &Locations, location: Location, framed: Option<&Control>, cx: &mut Context<Self>) -> AnyElement {
        let place = locations.place(location);
        let title = match (location, locations.cache_limit) {
            (Location::CompilationCache, None) => "Compilation Cache (Automatic size)".to_owned(),
            (Location::CompilationCache, Some(limit)) => format!("Compilation Cache ({limit} GB)"),
            _ => location.title().to_owned(),
        };
        let selector = match location {
            Location::DerivedData => "xcode-card-derived-data",
            Location::Archives => "xcode-card-archives",
            Location::CompilationCache => "xcode-card-cache",
        };
        let info = self.xcode_icon_button(Control::Location(location), "info", self.foreground_or("icon.foreground"), format!("{} Location Options", location.title()), framed, cx);
        let arrow = place.exists.then(|| self.reveal_arrow(Control::Reveal(location), location.title(), framed, cx));
        let build = (location == Location::DerivedData).then(|| self.xcode_button(Control::BuildLocation, "Build Location...", framed, cx));
        self.xcode_card(selector)
            .child(div().flex().items_center().gap(px(8.)).child(div().flex_1().min_w_0().flex().child(self.xcode_text(title, false))).child(self.xcode_text(place.kind.label(), true).flex_none()).child(info))
            .child(div().min_h(px(24.)).flex().items_center().gap(px(4.)).child(div().flex_1().min_w_0().flex().items_center().gap(px(4.)).child(self.xcode_text(place.path.clone(), true)).children(arrow)).children(build))
            .into_any_element()
    }

    fn reveal_arrow(&self, control: Control, title: &str, framed: Option<&Control>, cx: &mut Context<Self>) -> Stateful<Div> {
        self.xcode_icon_button(control, "arrow-circle-right", self.color("textLink.foreground"), format!("Reveal {title} in Finder"), framed, cx)
    }

    fn tools_card(&self, locations: &Locations, framed: Option<&Control>, cx: &mut Context<Self>) -> AnyElement {
        let current = locations.selected_xcode().map_or_else(|| if locations.selected.is_some() { "Command Line Tools".to_owned() } else { "None".to_owned() }, Xcode::title);
        let open = matches!(&self.settings_editor.popup, Some(Popup::Xcode(popup)) if popup.control == Control::CommandLineTools);
        let color = self.foreground_or("icon.foreground");
        let chevrons = div().flex_none().flex().flex_col().child(self.icon("chevron-up", 14., 11., color).h(px(9.))).child(self.icon("chevron-down", 14., 11., color).h(px(9.)));
        let field = self.select_field(210., open).child(self.xcode_text(current.clone(), false)).child(chevrons);
        let select = self.xcode_control(Control::CommandLineTools, format!("Command Line Tools: {current}"), field, framed, cx);
        let path = tools_path(locations).map(|path| {
            div().flex().items_center().gap(px(4.)).child(self.xcode_text(path.to_string_lossy().into_owned(), true)).child(self.reveal_arrow(Control::RevealTools, "Command Line Tools", framed, cx))
        });
        let note = "Command line tools like 'xcodebuild' will use this version of the tools. Changing this setting is the same as using 'xcode-select' from the command-line.";
        self.xcode_card("xcode-card-tools")
            .child(div().flex().items_center().gap(px(8.)).child(div().flex_1().min_w_0().flex().child(self.xcode_text("Command Line Tools", false))).child(select))
            .children(path)
            .child(self.xcode_line())
            .child(div().text_color(self.color("descriptionForeground")).child(note))
            .into_any_element()
    }

    pub(super) fn xcode_line(&self) -> Div {
        div().flex_none().h(px(1.)).bg(self.settings_divider())
    }

    fn paths_card(&self, locations: &Locations, framed: Option<&Control>, cx: &mut Context<Self>) -> AnyElement {
        let dimmed = self.color("descriptionForeground");
        let selected_path = self.settings_editor.xcode.selected_path.as_deref();
        let rows = locations.paths.iter().map(|path| {
            let active = selected_path == Some(path.name.as_str());
            let name = if path.display_name == path.name { path.name.clone() } else { format!("{} ({})", path.display_name, path.name) };
            let row = div()
                .px(px(8.))
                .py(px(3.))
                .flex()
                .gap(px(12.))
                .border_color(transparent())
                .when(active, |row| row.bg(self.color("list.activeSelectionBackground")).text_color(self.foreground_or("list.activeSelectionForeground")))
                .child(div().w(px(180.)).flex_none().truncate().child(name))
                .child(div().flex_1().min_w_0().truncate().when(!active, |text| text.text_color(dimmed)).child(path.path.clone()));
            self.xcode_control(Control::Path(path.name.clone()), format!("{}: {}", path.name, path.path), row, framed, cx).aria_selected(active)
        });
        let rows: Vec<_> = rows.collect();
        let list = match rows.is_empty() {
            true => div().py(px(14.)).flex().justify_center().text_color(dimmed).child("No Custom Paths"),
            false => div().flex().flex_col().children(rows),
        };
        let icon = self.foreground_or("icon.foreground");
        let add = self.xcode_icon_button(Control::AddPath, "add", icon, "Add Custom Path".into(), framed, cx);
        let remove = match selected(locations, selected_path) {
            true => self.xcode_icon_button(Control::RemovePath, "remove", icon, "Remove Custom Path".into(), framed, cx).into_any_element(),
            false => self.icon("remove", 22., 16., self.color("disabledForeground")).flex_none().into_any_element(),
        };
        self.xcode_card("xcode-card-paths")
            .child("Custom Paths")
            .child(self.xcode_line())
            .child(list)
            .child(self.xcode_line())
            .child(div().flex().items_center().gap(px(4.)).child(add).child(remove))
            .into_any_element()
    }
}
