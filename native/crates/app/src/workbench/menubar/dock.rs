//! The Dock menu of the running app: menubar.ts `install`'s New Window, then the port's own items for the developer
//! tools of the Mac. While the app does not run, the Dock asks `port/macos/dock-menu/DockMenu.m` instead, which lists the
//! same tools: change both together, `port/tools/macos/dock-menu.test.ts` compares them.

#[cfg(test)]
mod tests;

use std::path::{Path, PathBuf};

use gpui::{App, Menu, MenuItem};

use super::{RunMenuCommand, main_label, menu_window, native_label, update_menu_window};
use crate::xcode_settings::locations::{Location, existing_folder};
use crate::xcode_settings::{Call, Developer, SystemTools, Tools, application_of, selected_developer_dir};

/// Titles and bundles inside an Xcode. Xcode 27 has Device Hub where older ones have Simulator.
const MAIN_TOOLS: [(&str, &str); 3] = [("Simulator", "Simulator.app"), ("Device Hub", "DeviceHub.app"), ("Instruments", "Instruments.app")];
const MORE_TOOLS: [(&str, &str); 5] = [
    ("Accessibility Inspector", "Accessibility Inspector.app"),
    ("Create ML", "Create ML.app"),
    ("FileMerge", "FileMerge.app"),
    ("Icon Composer", "Icon Composer.app"),
    ("Reality Composer Pro", "Reality Composer Pro.app"),
];
const SYSTEM_TOOLS: [(&str, &str); 2] = [("Activity Monitor", "/System/Applications/Utilities/Activity Monitor.app"), ("Console", "/System/Applications/Utilities/Console.app")];
/// Where an Xcode keeps them.
const TOOL_FOLDERS: [&str; 2] = ["Contents/Applications", "Contents/Developer/Applications"];

#[derive(Clone, Debug, PartialEq)]
enum Target {
    NewTerminal,
    Xcode,
    /// A bundle inside an Xcode, looked up on the click: the window's project can have its own Xcode.
    Tool(&'static str),
    Path(PathBuf),
}

/// Opens an item of the Dock menu.
#[derive(Clone, Debug, PartialEq, gpui::Action)]
#[action(namespace = menubar, no_json)]
struct OpenDockItem {
    target: Target,
}

/// What this Mac has.
#[derive(Default)]
struct Installed {
    /// The Xcode of xcode-select first.
    xcodes: Vec<PathBuf>,
    folders: Vec<(&'static str, PathBuf)>,
}

impl Installed {
    /// Runs tools: on the background executor only.
    fn load(tools: &dyn Tools, home: &Path) -> Installed {
        let folders = [("Derived Data", Location::DerivedData), ("Archives", Location::Archives)];
        Installed {
            xcodes: xcodes(tools, None),
            folders: folders.into_iter().filter_map(|(title, location)| Some((title, existing_folder(tools, home, location)?))).collect(),
        }
    }
}

/// The installed Xcodes, `chosen` first, then the one of xcode-select.
fn xcodes(tools: &dyn Tools, chosen: Option<PathBuf>) -> Vec<PathBuf> {
    let selected = selected_developer_dir(tools, Developer::Selected).ok().and_then(|folder| application_of(&folder));
    let mut found: Vec<PathBuf> = Vec::new();
    for app in chosen.into_iter().chain(selected).chain(tools.applications()) {
        if !found.contains(&app) && app.is_dir() {
            found.push(app);
        }
    }
    found
}

/// The tool in the first Xcode that has it, so an older Xcode beside a newer one still gives its Simulator.
fn find_tool(xcodes: &[PathBuf], bundle: &str) -> Option<PathBuf> {
    xcodes.iter().flat_map(|xcode| TOOL_FOLDERS.map(|folder| xcode.join(folder).join(bundle))).find(|path| path.is_dir())
}

fn item(title: &str, target: Target) -> MenuItem {
    MenuItem::action(title.to_owned(), OpenDockItem { target })
}

fn items(installed: &Installed) -> Vec<MenuItem> {
    let tools = |tools: &[(&'static str, &'static str)]| -> Vec<MenuItem> {
        tools.iter().filter(|(_, bundle)| find_tool(&installed.xcodes, bundle).is_some()).map(|&(title, bundle)| item(title, Target::Tool(bundle))).collect()
    };
    let mut more = tools(&MORE_TOOLS);
    let system = SYSTEM_TOOLS.iter().filter(|(_, path)| Path::new(path).is_dir()).map(|&(title, path)| item(title, Target::Path(path.into())));
    let folders = installed.folders.iter().map(|(title, path)| item(title, Target::Path(path.clone())));
    for group in [system.collect::<Vec<_>>(), folders.collect()] {
        if !more.is_empty() && !group.is_empty() {
            more.push(MenuItem::separator());
        }
        more.extend(group);
    }

    let mut items = vec![
        MenuItem::action(native_label(&main_label("miNewWindow", "New &&Window")), RunMenuCommand { id: "workbench.action.newWindow".into() }),
        item("New Terminal", Target::NewTerminal),
    ];
    let mut developer: Vec<MenuItem> = (!installed.xcodes.is_empty()).then(|| item("Xcode", Target::Xcode)).into_iter().collect();
    developer.extend(tools(&MAIN_TOOLS));
    if !more.is_empty() {
        developer.push(MenuItem::submenu(Menu::new("More Developer Tools").items(more)));
    }
    if !developer.is_empty() {
        items.push(MenuItem::separator());
        items.extend(developer);
    }
    items
}

/// Shows New Window and New Terminal at once and the tools as soon as they are found.
pub(super) fn install(cx: &mut App) {
    cx.on_action(|action: &OpenDockItem, cx| {
        let target = action.target.clone();
        // With the window active, GPUI calls this inside its `window.update`, where a nested update fails.
        cx.defer(move |cx| open(target, cx));
    });
    cx.set_dock_menu(items(&Installed::default()));
    // A test runs no tools of the machine.
    if cfg!(test) {
        return;
    }
    cx.spawn(async move |cx| {
        let installed = cx.background_executor().spawn(async { Installed::load(&SystemTools, &crate::home_dir().unwrap_or_default()) }).await;
        cx.update(|cx| cx.set_dock_menu(items(&installed)));
    })
    .detach();
}

fn open(target: Target, cx: &mut App) {
    if target == Target::NewTerminal {
        // A click in the Dock menu does not bring the app to the front.
        cx.activate(true);
        return cx.dispatch_action(&RunMenuCommand { id: "workbench.action.terminal.new".into() });
    }
    let mut chosen = None;
    if let Some(window) = menu_window(cx) {
        update_menu_window(window, cx, |workbench, _, _| chosen = workbench.xcode_developer_dir.as_deref().and_then(application_of));
    }
    cx.background_executor()
        .spawn(async move {
            if let Err(error) = open_call(&SystemTools, &target, chosen).and_then(|call| SystemTools.run(&call)) {
                eprintln!("Cannot open {target:?} from the Dock menu: {error}");
            }
        })
        .detach();
}

fn open_call(tools: &dyn Tools, target: &Target, chosen: Option<PathBuf>) -> Result<Call, String> {
    let path = match target {
        Target::Path(path) => Some(path.clone()),
        Target::Xcode => xcodes(tools, chosen).into_iter().next(),
        Target::Tool(bundle) => find_tool(&xcodes(tools, chosen), bundle),
        Target::NewTerminal => None,
    };
    let path = path.ok_or("not installed")?;
    Ok(Call::new("/usr/bin/open", [path.to_string_lossy()]))
}
