//! Workspace recommendations actions (extensionsActions.ts, extensionsViews.ts, extensionRecommendationNotificationService.ts):
//! the startup prompt, Install Workspace Recommended Extensions and the two Configure Recommended Extensions commands.

use crate::nls::localize_key;
use std::path::{Path, PathBuf};

use config::json::{ParseOptions, Segment, parse_tree};
use config::json_edit::{FormattingOptions, apply_edits, set_property};
use exthost::stores::ExtensionInfo;
use gpui::{Context, Window};
use serde_json::{Value, json};

use super::Workbench;
use super::model_events::Cursor;
use crate::editor::Reveal;
use crate::commands::Outcome;
use crate::editor::{Position, Selection, VerticalReveal};
use crate::extension_recommendations as recommendations;
use crate::main_thread_quick_open::Owner;
use crate::notifications::{Action, Notification, Run, Severity};
use crate::quick_input::{Entry, Event, Glyph, Item, Kind, QuickInput, path_label};

/// extensionsFileTemplate.ts `ExtensionsConfigurationInitialContent`.
const EXTENSIONS_CONFIGURATION_INITIAL_CONTENT: &str = "{\n\t// See https://go.microsoft.com/fwlink/?LinkId=827846 to learn about workspace recommendations.\n\t// Extension identifier format: ${publisher}.${name}. Example: vscode.csharp\n\n\t// List of extensions which should be recommended for users of this workspace.\n\t\"recommendations\": [\n\t\t\n\t],\n\t// List of extensions recommended by {product} that should not be recommended for users of this workspace.\n\t\"unwantedRecommendations\": [\n\t\t\n\t]\n}";
/// extensionRecommendationsService.ts `promptWorkspaceRecommendations` waits 5 s after activation.
const PROMPT_DELAY: std::time::Duration = std::time::Duration::from_secs(5);

impl Workbench {
    pub(super) fn register_workspace_recommendations_commands(&mut self) {
        self.commands.register("workbench.extensions.action.installWorkspaceRecommendedExtensions", |workbench, _, _, cx| {
            workbench.install_workspace_recommendations(cx);
            Outcome::done()
        });
        self.commands.register("workbench.extensions.action.configureWorkspaceRecommendedExtensions", |workbench, _, window, cx| {
            let workspace = workbench.settings.lock().unwrap().workspace.clone();
            let Some(workspace) = workspace else { return Outcome::done() };
            match (&workspace.file, workspace.folders.first()) {
                (Some(file), _) => workbench.open_extensions_file(&RecommendationTarget::Workspace(file.clone()), window, cx),
                (None, Some(folder)) => folder.local_path().map_or_else(Outcome::done, |folder| workbench.open_extensions_file(&RecommendationTarget::Folder(folder.to_path_buf()), window, cx)),
                (None, None) => Outcome::done(),
            }
        });
        self.commands.register("workbench.extensions.action.configureWorkspaceFolderRecommendedExtensions", |workbench, _, window, cx| {
            let workspace = workbench.settings.lock().unwrap().workspace.clone();
            let Some(workspace) = workspace else { return Outcome::done() };
            // workspaceExtensionsConfig.ts reads and writes a folder's extensions.json through the file service: a
            // folder of another scheme has no provider here, so it is left out.
            let folders: Vec<_> = workspace.folders.iter().filter_map(|folder| Some((folder, folder.local_path()?))).collect();
            match folders.as_slice() {
                [] => Outcome::done(),
                [(_, folder)] => workbench.open_extensions_file(&RecommendationTarget::Folder(folder.to_path_buf()), window, cx),
                // `PICK_WORKSPACE_FOLDER_COMMAND_ID`.
                folders => {
                    let items = folders
                        .iter()
                        .enumerate()
                        .map(|(handle, (folder, _))| {
                            let parent = folder.fs_path().parent().map(|parent| path_label(parent, Some(&workspace))).unwrap_or_default();
                            let description = (parent != folder.name).then_some(parent);
                            Entry::Item(Item { handle: handle as i64, label: folder.name.clone(), description, glyph: Some(Glyph::Icon("folder")), ..Item::default() })
                        })
                        .collect();
                    let mut input = QuickInput::new(0, Kind::QuickPick);
                    input.placeholder = Some(localize_key(Some("vs/workbench/browser/actions/workspaceCommands#workspaceFolderPickerPlaceholder"), "Select workspace folder").into_owned());
                    input.match_on_description = true;
                    input.set_items(items);
                    let id = workbench.quick_inputs.add(input, Owner::ExtensionsFolder(folders.iter().map(|(_, folder)| folder.to_path_buf()).collect()));
                    workbench.show_quick_input(id, window, cx);
                    workbench.flush_quick_input_events(window, cx);
                    Outcome::done()
                }
            }
        });
        self.commands.register("_extensions.productRecommendations.review", |workbench, args, window, cx| {
            if let [Value::String(source), Value::String(id)] = args.as_slice()
                && workbench.product_recommendations().iter().any(|(store, extension)| store == source && extension == id)
            {
                workbench.search_extensions(&format!("@store:{source} @id:{id}"), window, cx);
            }
            Outcome::done()
        });
        self.commands.register("_extensions.workspaceRecommendations.dontShowAgain", |workbench, _, _, _| {
            workbench.workspace_storage.lock().unwrap().set(recommendations::DONOT_SHOW_WORKSPACE_RECOMMENDATIONS_KEY, "true".into());
            Outcome::done()
        });
        self.commands.register("_extensions.workspaceRecommendations.install", |workbench, args, window, cx| {
            let ids: Vec<String> = args.iter().filter_map(Value::as_str).map(str::to_owned).collect();
            workbench.search_extensions("@recommended", window, cx);
            for id in ids {
                drop(workbench.install_from_gallery(id, None, false, None, cx));
            }
            Outcome::done()
        });
    }

    pub fn extensions_folder_pick_event(&mut self, id: i64, event: Event, window: &mut Window, cx: &mut Context<Self>) {
        match event {
            Event::Accept(_) => {
                let Some(handle) = self.quick_inputs.get(id).and_then(|input| input.selected_handles().first().copied()) else { return };
                let Some(Owner::ExtensionsFolder(folders)) = self.quick_inputs.owner(id) else { return };
                let folder = folders[handle as usize].clone();
                self.hide_quick_input_by_id(id, window, cx);
                let outcome = self.open_extensions_file(&RecommendationTarget::Folder(folder), window, cx);
                super::quick_access::show_failure(localize_key(Some("vs/workbench/contrib/extensions/browser/extensionsActions#configureWorkspaceFolderRecommendedExtensions"), "Configure Recommended Extensions (Workspace Folder)").into(), outcome, window, cx);
            }
            Event::Hide => self.quick_inputs.remove(id),
            _ => {}
        }
    }

    fn product_recommendations(&self) -> Vec<(String, String)> {
        recommendations::product_recommendations(crate::product::get("extensionDistribution"), crate::product::get("extensionStores"), &self.stores)
    }

    fn prompt_product_recommendations(&mut self, tips: Vec<(String, String)>, cx: &mut Context<Self>) {
        if self.ignores_recommendation_notifications() {
            return;
        }
        for (source, id) in tips {
            if self.extensions_viewlet.installed.iter().any(|extension| extension.id.eq_ignore_ascii_case(&id)) {
                continue;
            }
            let Some(key) = recommendations::pending_product_tip(&self.profile_storage.lock().unwrap(), &source, &id) else { continue };
            let mut notification = Notification::new(Severity::Info, format!("{} recommends the '{id}' extension from '{source}'.", crate::product::name_long()));
            notification.sticky = true;
            notification.primary = vec![Action {
                id: "workbench.notification.choice.0".into(),
                label: "Show Extension".into(),
                run: Run::Command("_extensions.productRecommendations.review".into(), vec![json!(source), json!(id)]),
            }];
            if self.notify(notification).is_some() {
                self.profile_storage.lock().unwrap().set(&key, "true".into());
                cx.notify();
            }
        }
    }

    /// Share the upstream workspace prompt delay. Product tips need no workspace or startup query.
    pub(super) fn schedule_workspace_recommendations_prompt(&mut self, cx: &mut Context<Self>) {
        let product = crate::product::get("extensionDistribution").as_object().is_some_and(|rules| !rules.is_empty());
        let workspace = self.settings.lock().unwrap().workspace.is_some();
        if !workspace && !product {
            return;
        }
        cx.spawn(async move |workbench, cx| {
            cx.background_executor().timer(PROMPT_DELAY).await;
            let Ok(delay) = workbench.update(cx, |workbench, cx| {
                if product {
                    workbench.prompt_product_recommendations(workbench.product_recommendations(), cx);
                }
                workbench.registry_startup_delay(cx)
            }) else { return };
            if workspace {
                if !delay.is_zero() {
                    cx.background_executor().timer(delay).await;
                }
                let _ = workbench.update(cx, |workbench, cx| workbench.prompt_workspace_recommendations(cx));
            }
        })
        .detach();
    }

    fn prompt_workspace_recommendations(&mut self, cx: &mut Context<Self>) {
        if self.workspace_storage.lock().unwrap().get(recommendations::DONOT_SHOW_WORKSPACE_RECOMMENDATIONS_KEY) == Some("true") || self.ignores_recommendation_notifications() {
            return;
        }
        let ids = self.uninstalled_workspace_recommendations();
        if ids.is_empty() {
            return;
        }
        let stores = self.stores.clone();
        let fetch = cx.background_executor().spawn(async move {
            let infos: Vec<ExtensionInfo> = ids.iter().map(|id| ExtensionInfo { id: id.clone(), uuid: None, version: None, pre_release: false }).collect();
            stores.get_extensions(&infos, true)
        });
        cx.spawn(async move |workbench, cx| {
            let found = match fetch.await {
                Ok(found) => found,
                Err(error) => return eprintln!("[extensions] workspace recommendations: {error:#}"),
            };
            if found.is_empty() {
                return;
            }
            let _ = workbench.update(cx, |workbench, cx| {
                let named: Vec<(String, String)> = found.iter().map(|gallery| (gallery.display_name.clone(), gallery.publisher_display_name.clone())).collect();
                let ids: Vec<Value> = found.iter().map(|gallery| json!(gallery.id)).collect();
                let mut notification = Notification::new(Severity::Info, recommendations::prompt_message(&named));
                notification.sticky = true;
                notification.primary = vec![
                    Action { id: "workbench.notification.choice.0".into(), label: localize_key(Some("vs/workbench/contrib/extensions/browser/extensionRecommendationNotificationService#install"), "Install").into(), run: Run::Command("_extensions.workspaceRecommendations.install".into(), ids) },
                    Action { id: "workbench.notification.choice.1".into(), label: localize_key(Some("vs/workbench/contrib/extensions/browser/extensionRecommendationNotificationService#show recommendations"), "Show Recommendations").into(), run: Run::Command("workbench.extensions.action.showRecommendedExtensions".into(), Vec::new()) },
                ];
                notification.secondary = vec![Action {
                    id: "workbench.notification.choice.2".into(),
                    label: localize_key(Some("vs/workbench/contrib/extensions/browser/extensionRecommendationNotificationService#donotShowAgain"), "Don't Show Again for this Repository").into(),
                    run: Run::Command("_extensions.workspaceRecommendations.dontShowAgain".into(), Vec::new()),
                }];
                workbench.notify(notification);
                cx.notify();
            });
        })
        .detach();
    }

    /// `hasToIgnoreRecommendationNotifications`.
    fn ignores_recommendation_notifications(&self) -> bool {
        self.setting("extensions.ignoreRecommendations") == true || self.setting("extensions.showRecommendationsOnlyOnDemand") == true
    }

    fn uninstalled_workspace_recommendations(&self) -> Vec<String> {
        let local = self.local_extensions();
        self.workspace_recommendations().into_iter().filter(|id| !local.iter().any(|extension| extension.identifier().id.eq_ignore_ascii_case(id))).collect()
    }

    /// `installWorkspaceRecommendations`.
    fn install_workspace_recommendations(&mut self, cx: &mut Context<Self>) {
        let ids = self.uninstalled_workspace_recommendations();
        if ids.is_empty() {
            self.notify(Notification::new(Severity::Info, localize_key(Some("vs/workbench/contrib/extensions/browser/extensionsViews#no local extensions"), "There are no extensions to install.")));
            cx.notify();
            return;
        }
        for id in ids {
            drop(self.install_from_gallery(id, None, false, None, cx));
        }
    }

    /// `openExtensionsFile`: the folder's extensions.json, created from the template when missing, with the cursor
    /// after the last recommendation.
    fn open_extensions_file(&mut self, target: &RecommendationTarget, window: &mut Window, cx: &mut Context<Self>) -> Outcome {
        let home = self.settings.lock().unwrap().user_home().to_path_buf();
        let path = target.path(&home);
        let created = !path.exists();
        if created {
            let inherited = target.config(&home);
            let mut content = EXTENSIONS_CONFIGURATION_INITIAL_CONTENT.replace("{product}", crate::product::name_long());
            for (key, ids) in [("recommendations", inherited.recommendations), ("unwantedRecommendations", inherited.unwanted_recommendations)] {
                if let Some(ids) = ids {
                    content = replace_ids(&content, key, &ids);
                }
            }
            let written = std::fs::create_dir_all(path.parent().expect("a config dir")).and_then(|()| std::fs::write(&path, content));
            if let Err(error) = written {
                return Outcome::error(format!("writing {}: {error}", path.display()));
            }
        }
        self.open_at_recommendations(path, &[Segment::Key("recommendations".into())], created, window, cx);
        Outcome::done()
    }

    /// workspaceExtensionsConfig.ts `toggleRecommendation`: removes the extension from the folders and workspace file
    /// recommending it, else adds it to the picked ones (`pickWorkspaceOrFolders` asks only when there is a choice).
    pub(super) fn toggle_workspace_recommendation(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        let id = id.to_lowercase();
        let Some(workspace) = self.settings.lock().unwrap().workspace.clone() else { return };
        let home = self.settings.lock().unwrap().user_home().to_path_buf();
        let recommends = |config: &recommendations::ExtensionsConfig| config.recommendations.iter().flatten().any(|recommended| recommended.eq_ignore_ascii_case(&id));
        let workspace_recommended = workspace.file.as_deref().map(|file| recommendations::workspace_config(&home, file)).is_some_and(|config| recommends(&config));
        // A folder of another scheme has its extensions.json behind its file system provider: left out.
        let local_folders: Vec<_> = workspace.folders.iter().filter_map(|folder| Some((folder, folder.local_path()?))).collect();
        let recommended_folders: Vec<_> = local_folders.iter().copied().filter(|(_, path)| recommends(&recommendations::read_folder_config(&home, path))).collect();
        let add = !workspace_recommended && recommended_folders.is_empty();
        let (folders, workspace_file, placeholder) = match add {
            true => (local_folders, workspace.file.clone(), localize_key(Some("vs/workbench/services/extensionRecommendations/common/workspaceExtensionsConfig#select for add"), "Add extension recommendation to")),
            false => (recommended_folders, workspace.file.clone().filter(|_| workspace_recommended), localize_key(Some("vs/workbench/services/extensionRecommendations/common/workspaceExtensionsConfig#select for remove"), "Remove extension recommendation from")),
        };
        let mut targets: Vec<_> = folders.iter().map(|(_, path)| RecommendationTarget::Folder(path.to_path_buf())).collect();
        targets.extend(workspace_file.map(RecommendationTarget::Workspace));
        if targets.is_empty() {
            return;
        }
        if targets.len() == 1 {
            return self.notify_recommendation_write(write_recommendation(&home, &targets[0], &id, add), cx);
        }
        let mut items: Vec<Entry> = folders.iter().enumerate().map(|(handle, (folder, _))| Entry::Item(Item { handle: handle as i64, label: folder.name.clone(), description: Some(localize_key(Some("vs/workbench/services/extensionRecommendations/common/workspaceExtensionsConfig#workspace folder"), "Workspace Folder").into()), glyph: Some(Glyph::Icon("folder")), ..Item::default() })).collect();
        if targets.len() > folders.len() {
            items.push(Entry::Separator(None));
            items.push(Entry::Item(Item { handle: folders.len() as i64, label: localize_key(Some("vs/workbench/services/extensionRecommendations/common/workspaceExtensionsConfig#workspace"), "Workspace").into(), glyph: Some(Glyph::Icon("multiple-windows")), ..Item::default() }));
        }
        let mut input = QuickInput::new(0, Kind::QuickPick);
        input.placeholder = Some(placeholder.into());
        input.can_select_many = true;
        input.set_items(items);
        let picked = self.choose(input, window, cx);
        cx.spawn(async move |workbench, cx| {
            let Some(picked) = picked.await.ok().and_then(Result::ok) else { return };
            let handles: Vec<usize> = picked.as_array().into_iter().flatten().filter_map(Value::as_u64).map(|handle| handle as usize).collect();
            let written = handles.iter().try_for_each(|&handle| write_recommendation(&home, &targets[handle], &id, add));
            drop(workbench.update(cx, |workbench, cx| workbench.notify_recommendation_write(written, cx)));
        })
        .detach();
    }

    fn notify_recommendation_write(&mut self, written: std::io::Result<()>, cx: &mut Context<Self>) {
        if let Err(error) = written {
            self.notify_error(error.to_string());
        }
        cx.notify();
    }

    /// `getSelectionPosition`: after the last entry of the array at `path`, else just inside its bracket.
    fn open_at_recommendations(&mut self, path: PathBuf, json_path: &[Segment], pinned: bool, window: &mut Window, cx: &mut Context<Self>) {
        let text = std::fs::read_to_string(&path).unwrap_or_default();
        self.open_file(path, pinned, window, cx);
        let tree = parse_tree(&text, &mut Vec::new(), ParseOptions { allow_trailing_comma: true, ..ParseOptions::default() });
        let Some(array) = tree.find(tree.root, json_path) else { return };
        let array = tree.node(array);
        let offset = match array.children.last() {
            Some(&last) => tree.node(last).offset + tree.node(last).length,
            None => array.offset + 1,
        };
        let before = &text[..offset];
        let line_start = before.rfind('\n').map_or(0, |index| index + 1);
        let position = Position::new(before.matches('\n').count(), before[line_start..].chars().count());
        let viewport = self.editors.viewport;
        let Some(editor) = self.editors.active_mut() else { return };
        editor.set_selections(vec![Selection::caret(position)]);
        editor.reveal_range(position, position, VerticalReveal::CenterIfOutsideViewport, viewport);
        self.cursor_position_changed(Cursor { moved: true, source: "api", reveal: Reveal::Nothing }, cx);
        cx.notify();
    }
}

fn replace_ids(text: &str, key: &str, ids: &[String]) -> String {
    let options = FormattingOptions { tab_size: 4, insert_spaces: false, eol: "\n".into() };
    apply_edits(text, &set_property(text, &[Segment::Key(key.into())], Some(&json!(ids)), &options))
}

enum RecommendationTarget {
    Folder(PathBuf),
    Workspace(PathBuf),
}

impl RecommendationTarget {
    fn path(&self, home: &Path) -> PathBuf {
        let key = match self {
            Self::Folder(folder) | Self::Workspace(folder) => folder,
        };
        config::service::folder_config_dir(home, key).join("extensions.json")
    }

    fn config(&self, home: &Path) -> recommendations::ExtensionsConfig {
        match self {
            Self::Folder(folder) => recommendations::read_folder_config(home, folder),
            Self::Workspace(file) => recommendations::workspace_config(home, file),
        }
    }
}

fn write_recommendation(home: &Path, target: &RecommendationTarget, id: &str, add: bool) -> std::io::Result<()> {
    let file = &target.path(home);
    let mut text = match std::fs::read_to_string(file) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => "{}".into(),
        Err(error) => return Err(error),
    };
    let mut value = recommendations::read_json(file).unwrap_or_default();
    let inherited = target.config(home);
    for (key, ids) in [("recommendations", inherited.recommendations), ("unwantedRecommendations", inherited.unwanted_recommendations)] {
        if let Some(ids) = ids.filter(|_| value.get(key).is_none()) {
            text = replace_ids(&text, key, &ids);
            value[key] = json!(ids);
        }
    }
    let config = &value;
    let path = |key: &str, index: usize| vec![Segment::Key(key.into()), Segment::Index(index)];
    let index_in = |key: &str| config[key].as_array().and_then(|ids| ids.iter().position(|entry| entry.as_str().is_some_and(|entry| entry.eq_ignore_ascii_case(id))));
    let mut writes = Vec::new();
    if add {
        writes.push((path("recommendations", usize::MAX), Some(json!(id))));
        writes.extend(index_in("unwantedRecommendations").map(|index| (path("unwantedRecommendations", index), None)));
    } else {
        writes.extend(index_in("recommendations").map(|index| (path("recommendations", index), None)));
    }
    if writes.is_empty() {
        return Ok(());
    }
    let options = FormattingOptions { tab_size: 4, insert_spaces: false, eol: "\n".into() };
    for (path, value) in writes {
        let edits = set_property(&text, &path, value.as_ref(), &options);
        text = apply_edits(&text, &edits);
    }
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(file, text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_sync::HostSync;
    use crate::languages::Languages;
    use crate::theme::load_theme;
    use exthost::scan::scan_extension;
    use gpui::TestAppContext;

    #[gpui::test]
    fn product_distribution_offers_review_once_and_skips_builtins(cx: &mut TestAppContext) {
        let root = Path::new(env!("VSCODE_SRC")).to_path_buf();
        let builtin = scan_extension(&root.join("extensions/theme-defaults"), true).unwrap();
        let theme = load_theme(std::slice::from_ref(&builtin), "Dark Modern").unwrap();
        let (workbench, cx) = cx.add_window_view(|_, cx| Workbench::new(theme, root, None, Languages::new(&[]), crate::default_settings(), HostSync::new(std::sync::mpsc::channel().0), cx));
        workbench.update_in(cx, |workbench, window, cx| {
            let tips = vec![("test".into(), builtin.id.clone()), ("test".into(), "pub.theme".into())];
            workbench.extensions_viewlet.installed.push(builtin);
            let before = workbench.notifications.model.items.len();
            workbench.prompt_product_recommendations(tips.clone(), cx);
            assert_eq!(workbench.notifications.model.items.len(), before + 1);
            let item = &workbench.notifications.model.items[0];
            assert_eq!(item.primary.len(), 1);
            assert_eq!(item.primary[0].run, Run::Command("_extensions.productRecommendations.review".into(), vec![json!("test"), json!("pub.theme")]));
            workbench.close_notification(item.key, window, cx);
            workbench.prompt_product_recommendations(tips, cx);
            assert_eq!(workbench.notifications.model.items.len(), before);
        });
    }
}
