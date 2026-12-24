//! The Islands design's documentation card, after IntelliJ IDEA's quick documentation: under the text of a hover from an
//! extension stands the file its symbol is defined in, as a row of Open Quickly, with Edit Source and More.
//! A symbol that is a module itself shows the file's size, type and times. The Classic design keeps upstream's hover.

use std::path::{Path, PathBuf};
use std::time::SystemTime;

use gpui::{ClickEvent, Context, Div, FontWeight, Pixels, Point, SharedString, Stateful, Window, div, prelude::*, px};
use serde_json::{Value, json};

use super::super::Workbench;
use super::super::hover::{HoverContent, HoverOptions};
use super::super::popover;
use super::{Anchor, Participant, Part, PartStop, Shown};
use crate::commands::Outcome;
use crate::menus::MenuAction;
use crate::references_model::Location;

const OPEN_DEFINITION: &str = "rscode.documentation.goToDefinition";
const OPEN_DEFINITION_ASIDE: &str = "rscode.documentation.goToDefinitionAside";
const COPY_REFERENCE: &str = "rscode.documentation.copyReference";
/// The rows' own horizontal padding.
const PADDING: f32 = 14.;
/// What a long path takes before it is cut in its middle.
const PLACE_WIDTH: f32 = 380.;

/// What the card says beside the providers' text.
#[derive(Clone, Debug)]
pub(in crate::workbench) struct Documentation {
    definition: Location,
    pub(super) path: PathBuf,
    /// The module's dotted name in Python, else the file's path in its workspace folder.
    pub(super) container: SharedString,
    /// The workspace folder's or the library's name.
    pub(super) owner: SharedString,
    /// The file's name, or the module's in Python, and the folder it is in or its library.
    pub(super) title: SharedString,
    pub(super) place: SharedString,
    pub(super) in_library: bool,
    /// The symbol is the file itself.
    pub(super) module: Option<Module>,
}

#[derive(Clone, Debug, PartialEq)]
pub(super) struct Module {
    pub(super) size: u64,
    pub(super) modified: Option<i64>,
    pub(super) created: Option<i64>,
}

/// A definition without a name of its own at a file's first position stands for the whole file.
fn is_module(definition: &Location) -> bool {
    let selection = definition.selection();
    selection.start == (1, 1) && selection.end == (1, 1)
}

/// Reads the disk: the packages above a Python file, and a module's size and times.
fn describe(definition: Location, roots: &[(PathBuf, String)]) -> Option<Documentation> {
    let resource = &definition.resource;
    let path = (resource["scheme"] == "file").then(|| PathBuf::from(crate::uri::json_fs_path(resource)))?;
    let root = roots.iter().filter(|(root, _)| path.starts_with(root)).max_by_key(|(root, _)| root.as_os_str().len());
    let relative = root.and_then(|(root, _)| path.strip_prefix(root).ok());
    let library = crate::external_libraries::library_of(relative.unwrap_or(&path));
    let file_name = || path.file_name().unwrap_or_default().to_string_lossy().into_owned();
    let python = path.extension().is_some_and(|extension| extension == "py" || extension == "pyi");
    let container = match python {
        true => crate::external_libraries::python_module(&path).unwrap_or_else(file_name),
        false => relative.filter(|relative| library.is_none() && !relative.as_os_str().is_empty()).map_or_else(file_name, |relative| relative.to_string_lossy().into_owned()),
    };
    let in_library = library.is_some() || root.is_none();
    let owner = library.or_else(|| root.map(|(_, name)| name.clone())).or_else(|| Some(path.parent()?.file_name()?.to_string_lossy().into_owned())).unwrap_or_default();
    let title = if python { container.clone() } else { file_name() };
    let folder = relative.filter(|_| !in_library).and_then(Path::parent).filter(|folder| !folder.as_os_str().is_empty());
    let place = folder.map_or_else(|| owner.clone(), |folder| Path::new(&owner).join(folder).to_string_lossy().into_owned());
    let module = is_module(&definition).then(|| std::fs::metadata(&path).ok()).flatten().map(|metadata| {
        let seconds = |time: std::io::Result<SystemTime>| time.ok()?.duration_since(SystemTime::UNIX_EPOCH).ok().map(|time| time.as_secs() as i64);
        Module { size: metadata.len(), modified: seconds(metadata.modified()), created: seconds(metadata.created()) }
    });
    Some(Documentation { definition, path, container: container.into(), owner: owner.into(), title: title.into(), place: place.into(), in_library, module })
}

/// The first and the last rendered rows with an extension's text, which carry the card's header and footer.
pub(in crate::workbench) fn card_rows(parts: &[&Part]) -> Option<(usize, usize)> {
    let provided = |part: &&Part| part.participant == Participant::Markdown && part.source.is_some();
    Some((parts.iter().position(provided)?, parts.iter().rposition(provided)?))
}

impl Shown {
    pub(in crate::workbench) fn documentation(&self) -> Option<&Documentation> {
        self.documentation.as_ref()
    }
}

impl Workbench {
    /// Asks for the definition at the anchor while the providers answer; the hover never waits for it.
    pub(super) fn request_documentation(&self, serial: usize, anchor: Anchor, position: Value, cx: &mut Context<Self>) -> Option<gpui::Task<()>> {
        let editor = self.hover_editor(anchor.model_id).filter(|_| self.islands_design())?;
        let definitions = self.provide_locations(super::super::goto_symbol::DEFINITION, editor, position, false, cx);
        let roots: Vec<(PathBuf, String)> = self.workspace().into_iter().flat_map(|workspace| &workspace.folders).filter_map(|folder| Some((folder.local_path()?.to_path_buf(), folder.name.clone()))).collect();
        Some(cx.spawn(async move |workbench, cx| {
            let Some(definition) = definitions.await.into_iter().next() else { return };
            let Some(documentation) = cx.background_executor().spawn(async move { describe(definition, &roots) }).await else { return };
            let _ = workbench.update(cx, |workbench, cx| workbench.documentation_answered(serial, documentation, cx));
        }))
    }

    fn documentation_answered(&mut self, serial: usize, documentation: Documentation, cx: &mut Context<Self>) {
        let Some(operation) = self.operation(serial) else { return };
        operation.documentation = Some(documentation.clone());
        let anchor = operation.anchor;
        let Some(shown) = self.content_hover.shown.as_mut().filter(|shown| shown.anchor == anchor) else { return };
        shown.documentation = Some(documentation);
        // The card lays itself out at its new size, as `handleContentsChanged` does.
        if self.content_hover.size.is_none() {
            self.content_hover.natural_width.set(None);
        }
        cx.notify();
    }

    pub(super) fn register_documentation_commands(&mut self) {
        // The menu passes the file's URI, for the shared path commands, then the definition's link.
        for (command, aside) in [(OPEN_DEFINITION, false), (OPEN_DEFINITION_ASIDE, true)] {
            self.commands.register(command, move |workbench, args, window, cx| {
                let Some(definition) = args.get(1).and_then(Location::from_dto) else { return Outcome::error("Illegal argument") };
                workbench.open_definition(&definition, aside, window, cx);
                Outcome::done()
            });
        }
        self.commands.register(COPY_REFERENCE, |workbench, args, _, cx| {
            let Some(reference) = args.get(2).and_then(Value::as_str) else { return Outcome::error("Illegal argument") };
            workbench.copy_hover_part(reference.to_owned(), cx);
            Outcome::done()
        });
    }

    fn open_definition(&mut self, definition: &Location, aside: bool, window: &mut Window, cx: &mut Context<Self>) {
        self.hide_content_hover(cx);
        self.open_reference(definition, aside, true, window, cx, |_, _, _, _| ());
    }

    /// Enter on one of the card's own elements; False for the row's other stops.
    pub(super) fn run_documentation_stop(&mut self, stop: PartStop, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Some(documentation) = self.content_hover.shown.as_ref().and_then(|shown| shown.documentation.clone()) else { return false };
        match stop {
            PartStop::DocumentationModule => {
                self.hide_content_hover(cx);
                self.open_file(documentation.path, true, window, cx);
            }
            PartStop::DocumentationSource => self.open_definition(&documentation.definition, false, window, cx),
            PartStop::DocumentationMore => {
                let bounds = self.content_hover.widget_bounds.get().unwrap_or_default();
                self.show_documentation_menu(bounds.bottom_right().map(px), window, cx);
            }
            _ => return false,
        }
        true
    }

    fn show_documentation_menu(&mut self, position: Point<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        let Some(documentation) = self.content_hover.shown.as_ref().and_then(|shown| shown.documentation.as_ref()) else { return };
        let line = documentation.definition.selection().start.0;
        let reference = if documentation.module.is_some() { documentation.container.to_string() } else { format!("{}:{line}", documentation.container) };
        let args = vec![documentation.definition.resource.clone(), documentation.definition.link.clone(), json!(reference)];
        let command = |id: &str, title: &str| MenuAction::Command { id: id.into(), title: title.into(), enabled: true, checked: false, alt: None };
        let reveal = if cfg!(target_os = "macos") { "Reveal in Finder" } else if cfg!(windows) { "Reveal in File Explorer" } else { "Open Containing Folder" };
        let actions = vec![
            command(OPEN_DEFINITION, "Go to Definition"),
            command(OPEN_DEFINITION_ASIDE, "Open Definition to the Side"),
            MenuAction::Separator,
            command(COPY_REFERENCE, "Copy Reference"),
            command("copyFilePath", "Copy Path"),
            command("revealFileInOS", reveal),
        ];
        let context = self.key_context(window);
        self.show_context_menu_actions(actions, &context, gpui::Bounds::new(position, Default::default()), args, window, cx);
    }

    /// The title of a symbol that is a module itself. Of any other the footer says where it is.
    pub(in crate::workbench) fn documentation_header(&self, documentation: &Documentation) -> Option<Div> {
        documentation.module.as_ref()?;
        let kind = div().flex_none().text_color(self.foreground_or("descriptionForeground")).child("Module");
        let title = div().px(px(PADDING)).pt(px(10.)).pb(px(4.)).flex().items_center().gap(px(6.)).child(kind);
        Some(title.child(div().min_w_0().font_weight(FontWeight::SEMIBOLD).child(documentation.container.clone())))
    }

    /// The file the symbol is defined in, as Open Quickly shows a file: its icon, its name and where it is. A click opens it.
    fn documentation_file(&self, documentation: &Documentation, stop: Option<PartStop>, cx: &mut Context<Self>) -> Stateful<Div> {
        let muted = self.foreground_or("descriptionForeground");
        let icon = self.quick_input_file_icon_sized(&documentation.path, false, false, 26., muted);
        let name = div().truncate().text_size(px(13.)).line_height(px(17.)).font_weight(FontWeight::MEDIUM).child(documentation.title.clone());
        let place = div().max_w(px(PLACE_WIDTH)).truncate().text_ellipsis_middle().text_size(px(12.)).line_height(px(16.)).text_color(muted).child(documentation.place.clone());
        div()
            .id("documentation-module")
            .debug_selector(|| "documentation-module".into())
            .role(gpui::Role::Link)
            .aria_label(documentation.container.clone())
            .relative()
            .flex_1()
            .min_w_0()
            .px(px(8.))
            .py(px(4.))
            .flex()
            .items_center()
            .gap(px(10.))
            .rounded(px(popover::ROW_RADIUS))
            .cursor_pointer()
            .hover(|file| file.bg(self.color("list.hoverBackground")))
            .children(icon.map(|icon| div().size(px(26.)).flex_none().flex().items_center().justify_center().child(icon)))
            .child(div().flex_1().min_w_0().flex().flex_col().child(name).child(place))
            .when(stop == Some(PartStop::DocumentationModule), |file| file.child(self.focus_outline().rounded(px(popover::ROW_RADIUS))))
            .on_click(cx.listener(|workbench, _: &ClickEvent, window, cx| {
                cx.stop_propagation();
                workbench.run_documentation_stop(PartStop::DocumentationModule, window, cx);
            }))
    }

    /// Where the symbol is defined with the card's actions; for a module its details, then the project or library.
    pub(in crate::workbench) fn documentation_footer(&self, documentation: &Documentation, stop: Option<PartStop>, line_height: f32, cx: &mut Context<Self>) -> Div {
        let dim = self.foreground_or("descriptionForeground");
        let rule = || self.editor_card_rule("editorHoverWidget.background");
        let mut footer = div().flex().flex_col();
        if let Some(module) = &documentation.module {
            let time = |time: Option<i64>| time.map(|time| super::super::git_log_view::date_text(time, "%d.%m.%Y, %H:%M"));
            let language = self.languages.language_of(&documentation.path, "");
            let details = [
                ("Size:", Some(super::super::media_preview::format_size(module.size))),
                ("Type:", Some(self.languages.name(language).to_owned())),
                ("Modified:", time(module.modified)),
                ("Created:", time(module.created)),
            ];
            let rows = details.into_iter().filter_map(|(label, value)| Some(div().flex().gap(px(8.)).child(div().w(px(70.)).flex_none().text_color(dim).child(label)).child(value?)));
            footer = footer.child(rule()).child(div().px(px(PADDING)).py(px(8.)).flex().flex_col().children(rows));
        }
        let owner_icon = match documentation.in_library {
            true => Some(self.icon("library", 16., 16., dim)),
            false => self.file_icons.as_ref().and_then(|icons| icons.folder_icon(crate::file_icons::FolderIcon { path: Path::new(documentation.owner.as_ref()), is_root: true, expanded: false }, self.theme.kind, 13., line_height, dim)),
        };
        let button = |id: &'static str, icon: &str, title: &'static str, own: PartStop| {
            div()
                .id(id)
                .debug_selector(move || id.into())
                .role(gpui::Role::Button)
                .aria_label(title)
                .relative()
                .size(px(26.))
                .flex_none()
                .flex()
                .items_center()
                .justify_center()
                .rounded(px(7.))
                .cursor_pointer()
                .hover(|button| button.bg(self.color("toolbar.hoverBackground")))
                .child(self.icon(icon, 16., 15., dim))
                .child(self.hover_target(id, HoverContent::Text(title.into()), HoverOptions::mouse()))
                .when(stop == Some(own), |button| button.child(self.focus_outline().rounded(px(7.))))
        };
        let edit = button("documentation-source", "edit", "Edit Source", PartStop::DocumentationSource).on_click(cx.listener(|workbench, _: &ClickEvent, window, cx| {
            cx.stop_propagation();
            workbench.run_documentation_stop(PartStop::DocumentationSource, window, cx);
        }));
        let more = button("documentation-more", "kebab-vertical", "More Actions...", PartStop::DocumentationMore).on_click(cx.listener(|workbench, event: &ClickEvent, window, cx| {
            cx.stop_propagation();
            workbench.show_documentation_menu(event.position(), window, cx);
        }));
        let place = match documentation.module {
            Some(_) => div().flex_1().min_w_0().px(px(8.)).flex().items_center().gap(px(6.)).text_color(dim).children(owner_icon).child(div().min_w_0().truncate().child(documentation.owner.clone())).into_any_element(),
            None => self.documentation_file(documentation, stop, cx).into_any_element(),
        };
        // The file's row is as far from the card's edges as the rows of a list.
        footer.child(rule()).child(div().p(px(6.)).flex().items_center().gap(px(2.)).child(place).child(edit).child(more))
    }
}

#[cfg(test)]
mod tests;
