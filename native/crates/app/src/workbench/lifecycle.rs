//! workbench/services/lifecycle and the shutdown handling around it: `onBeforeShutdown` vetoes from window.ts
//! (`window.confirmBeforeClose`) and the native working copy backup tracker (workingCopyBackupTracker.ts: auto save,
//! then the "Do you want to save" confirm), the Quit menu's `confirmBeforeQuit` (menubar.ts), then the shutdown.

use futures::channel::oneshot;
use gpui::{App, AsyncApp, AsyncWindowContext, Context, PromptLevel, WeakEntity, Window, WindowHandle};
use serde_json::{Value, json};

use super::Workbench;
use super::ozma::Drafts;
use super::actions::{file_names_message, save_confirm_text};
use crate::commands::Outcome;
use crate::dialog;
use crate::windows_state::{self, LastClosedWindow, NextExactRestore, WindowState};

/// `ShutdownReason`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum ShutdownReason {
    /// The window closes.
    Close,
    /// The application quits.
    Quit,
    /// The window reloads.
    Reload,
    /// The window loads another workspace.
    Load,
}

#[derive(Default)]
pub struct Lifecycle {
    /// A shutdown waits for its vetoes.
    pub(super) shutting_down: bool,
    /// The window passed its vetoes and closes now.
    pub(super) window_closed: bool,
    pub(super) backups: super::backup_tracker::BackupTracker,
    pub(super) host_shutdown: Option<exthost::HostShutdown>,
    /// Answers once the window's extension host session let go of its storage (host.rs).
    pub(super) session_ended: Option<oneshot::Receiver<()>>,
    /// The title, document edited state and represented file last set on the window.
    pub(super) title: String,
    pub(super) document_edited: bool,
    pub(super) represented_filename: Option<std::path::PathBuf>,
    /// The project that takes this one's place once the vetoes pass, while they are asked.
    pub(super) replacement: Option<Replacement>,
}

pub(super) struct Replacement {
    pub(super) path: std::path::PathBuf,
    pub(super) files: super::command_line::FilesToOpen,
    /// The user asked to keep this project and open the other beside it.
    in_new_tab: bool,
}

impl Replacement {
    pub(super) fn new(path: std::path::PathBuf, files: super::command_line::FilesToOpen) -> Self {
        Replacement { path, files, in_new_tab: false }
    }
}

/// `ConfirmResult` of `showSaveConfirm`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum ConfirmResult {
    Save,
    DontSave,
    Cancel,
    /// Leaves this project as it is and opens the other in a new tab.
    NewTab,
}

impl Workbench {
    /// The names of the modified working copies (`workingCopyService.modifiedWorkingCopies`): dirty editors, then
    /// dirty notebooks, whose tabs are not dirty editors.
    fn modified_working_copy_names(&self) -> Vec<String> {
        let mut names: Vec<String> = self.dirty_editors_in_groups().into_iter().map(|(group, index)| self.editor_name(&self.group_editors(group)[index])).collect();
        names.extend(self.host.notebooks.models.iter().filter(|model| model.dirty).map(|model| crate::notebook::label(&model.uri)));
        names
    }
    pub(super) fn register_lifecycle_commands(&mut self) {
        // menubar.ts: the Quit item asks first with `window.confirmBeforeClose`; the command itself does not.
        self.commands.register("workbench.action.quit", |_, args, window, cx| {
            let from_menu = args.first().is_some_and(|options| options["from"] == "menu");
            let keyboard = window.modifiers().modified();
            cx.spawn_in(window, async move |workbench, cx| {
                if from_menu && !confirm_before_quit(&workbench, keyboard, cx).await {
                    return;
                }
                quit_all_windows(cx).await;
            })
            .detach();
            Outcome::done()
        });
        // `CloseWindowAction` / nativeHostService.closeWindow: the window closes as its close button closes it.
        self.commands.register("workbench.action.closeWindow", |workbench, _, window, cx| {
            // An editor window closes alone (auxiliaryWindowService.ts: it has no lifecycle of its own).
            if let Some(part) = workbench.auxiliary_part_of_window(window) {
                workbench.close_auxiliary_window(part, cx);
                return Outcome::done();
            }
            workbench.close_window(window, cx);
            Outcome::done()
        });
    }

    /// The window's close button asks the lifecycle first, as Electron's `close` event does in windowImpl.ts.
    pub fn watch_window_close(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        cx.set_global(LastClosedWindow(None));
        window.on_window_should_close(cx, |window, cx| {
            let Some(Some(root)) = window.root::<Workbench>() else { return true };
            root.update(cx, |workbench, cx| {
                if workbench.lifecycle.window_closed {
                    return true;
                }
                workbench.close_window(window, cx);
                false
            })
        });
    }

    fn close_window(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.shutdown(ShutdownReason::Close, window, cx, |workbench, window, cx| {
            let kept_window = workbench.detach_project_tab(window, cx);
            if !kept_window && cx.windows().into_iter().filter(|handle| handle.downcast::<Workbench>().is_some()).count() == 1 {
                let state = workbench.window_state(window, cx);
                cx.set_global(LastClosedWindow(Some(state)));

                // The app can quit from the Dock with no workbench left to save its state.
                save_windows_state(cx);
            }
            workbench.lifecycle.window_closed = true;
            workbench.delete_wait_markers();
            workbench.remove_auxiliary_windows(cx);
            if !kept_window {
                window.remove_window();
            }
        });
    }

    /// `lifecycleService.shutdown`: the `onBeforeShutdown` vetoes, then `then` unless one vetoed.
    pub(super) fn shutdown(&mut self, reason: ShutdownReason, window: &mut Window, cx: &mut Context<Self>, then: impl FnOnce(&mut Workbench, &mut Window, &mut Context<Self>) + 'static) {
        if !Self::owns_window_focus(window, cx) {
            self.lifecycle.replacement = None;
            return;
        }
        let veto = self.veto_shutdown(reason, window, cx);
        cx.spawn_in(window, async move |workbench, cx| {
            if let Ok(Some(discarded)) = veto.await {
                let Ok(Some((_guard, drain))) = workbench.update(cx, |workbench, cx| {
                    if !workbench.ozma.can_shutdown(&discarded) {
                        workbench.lifecycle.shutting_down = false;
                        return None;
                    }
                    Some((workbench.ozma.pause_for_drain(), workbench.drain_extension_locks(cx)))
                }) else { return };
                drain.await;
                let _ = workbench.update_in(cx, |workbench, window, cx| {
                    workbench.lifecycle.shutting_down = false;
                    workbench.will_save_state();
                    let window_count = cx.windows().into_iter().filter(|handle| handle.downcast::<Workbench>().is_some()).count();
                    workbench.persist_terminal_state_on_shutdown(reason, window_count + workbench.inactive_projects().count());
                    then(workbench, window, cx)
                });
            }
        })
        .detach();
    }

    /// storageService's `onWillSaveState`, on shutdown and before a storage switch: a webview's state changes without
    /// an editor change.
    pub(super) fn will_save_state(&mut self) {
        self.save_editor_part_state();
        self.save_suggest_memory();
        self.save_code_lens_cache();
        self.save_pending_comments();
    }

    /// The `onBeforeShutdown` vetoes of this window. None vetoes shutdown. Keep the approved
    /// discards until the last window and host have finished waiting.
    fn veto_shutdown(&mut self, reason: ShutdownReason, window: &mut Window, cx: &mut Context<Self>) -> oneshot::Receiver<Option<Drafts>> {
        let (sender, receiver) = oneshot::channel();
        if self.lifecycle.shutting_down {
            let _ = sender.send(None);
            return receiver;
        }
        self.lifecycle.shutting_down = true;
        let keyboard = window.modifiers().modified();
        cx.spawn_in(window, async move |workbench, cx| {
            let approved = before_shutdown(&workbench, reason, keyboard, cx).await;
            // Close and reload must keep the target selected while its extension locks drain.
            if approved.is_none() || reason == ShutdownReason::Quit {
                let _ = workbench.update(cx, |workbench, _| workbench.lifecycle.shutting_down = false);
            }
            let vetoed = approved.is_none();
            let _ = sender.send(approved);
            let _ = workbench.update_in(cx, |workbench, window, cx| {
                let replacement = workbench.lifecycle.replacement.take();
                if let Some(replacement) = replacement.filter(|replacement| vetoed && replacement.in_new_tab) {
                    workbench.open_in_new_tab(replacement.path, replacement.files, window, cx);
                }
            });
        })
        .detach();
        receiver
    }

    /// `toWindowState`.
    fn window_state(&self, window: &Window, cx: &App) -> WindowState {
        WindowState::of(self.workspace(), self.lifecycle.backups.home.clone(), Some(windows_state::ui_state(window, cx)))
    }

    /// `showSaveConfirm`: Save (Save All for more than one), Don't Save, Cancel; Don't Save without a dialog while
    /// extension tests run.
    pub(super) fn show_save_confirm(&mut self, names: &[String], window: &mut Window, cx: &mut Context<Self>) -> oneshot::Receiver<ConfirmResult> {
        let (sender, receiver) = oneshot::channel();
        if self.skip_dialogs || names.is_empty() {
            let _ = sender.send(ConfirmResult::DontSave);
            return receiver;
        }
        let (message, detail) = save_confirm_text(names);
        let save = if names.len() > 1 {
            crate::nls::localize_key(Some("vs/workbench/services/dialogs/browser/abstractFileDialogService#saveAll"), "&&Save All")
        } else {
            crate::nls::localize_key(Some("vs/workbench/services/dialogs/browser/abstractFileDialogService#save"), "&&Save")
        };
        let dont_save = crate::nls::localize_key(Some("vs/workbench/services/dialogs/browser/abstractFileDialogService#dontSave"), "Do&&n't Save");
        let cancel = crate::nls::localize_key(Some("vs/platform/dialogs/common/dialogs#cancelButton"), "Cancel");
        // Several projects fit in one Islands window, so another project need not close this one.
        let new_tab = self.lifecycle.replacement.is_some();
        let mut buttons: Vec<&str> = vec![&save, &dont_save];
        if new_tab {
            buttons.push("Open in New Tab");
        }
        buttons.push(&cancel);
        let answer = dialog::show_message_box(window, crate::dialog::InTests::Confirm, PromptLevel::Warning, &message, Some(&detail), &buttons, None, cx);
        cx.background_executor()
            .spawn(async move {
                let result = match answer.await {
                    Ok((0, _)) => ConfirmResult::Save,
                    Ok((1, _)) => ConfirmResult::DontSave,
                    Ok((2, _)) if new_tab => ConfirmResult::NewTab,
                    _ => ConfirmResult::Cancel,
                };
                let _ = sender.send(result);
            })
            .detach();
        receiver
    }
}

/// lifecycleMainService.ts `quit`: every window's `onBeforeShutdown` for quit in turn; the app quits unless one vetoes.
/// True when the app quits.
pub(super) async fn quit_all_windows(cx: &mut AsyncWindowContext) -> bool {
    let windows = cx.update(|_, cx| {
        let mut windows: Vec<WindowHandle<Workbench>> = cx.windows().into_iter().filter_map(|handle| handle.downcast::<Workbench>()).collect();
        windows.sort_by_key(|handle| handle.window_id().as_u64());
        windows
    });
    let windows = windows.unwrap_or_default();
    let mut projects = Vec::new();
    let mut discards = Vec::new();
    for handle in &windows {
        // Ask the originally selected project last so it remains selected for session restore.
        let Ok(tabs) = handle.update(cx, |workbench, _, cx| workbench.inactive_projects().cloned().chain([cx.entity()]).collect::<Vec<_>>()) else { continue };
        for tab in tabs {
            let id = tab.entity_id();
            let _ = handle.update(cx, |workbench, window, cx| {
                if id != cx.entity_id() {
                    workbench.activate_project_tab(id, window, cx);
                }
            });
            let Ok(Some(veto)) = handle.update(cx, |workbench, window, cx| (id == cx.entity_id()).then(|| workbench.veto_shutdown(ShutdownReason::Quit, window, cx))) else { return false };
            let Ok(Some(discarded)) = veto.await else { return false };
            projects.push(tab);
            discards.push(discarded);
        }
    }
    // A folder opened during a prompt or host drain has not passed its own shutdown vetoes.
    // Use app updates: a window update checks its window out, so handle.update would fail.
    let all_approved = |cx: &mut App| {
        cx.windows().into_iter().filter_map(|handle| handle.downcast::<Workbench>()).all(|handle| {
            handle.update(cx, |workbench, _, cx| projects.contains(&cx.entity()) && workbench.inactive_projects().all(|tab| projects.contains(tab))).unwrap_or(false)
        })
    };
    // Draining permanently stops a host granting locks. Recheck every draft before the
    // first drain and keep all UserViews read-only until the last host finishes.
    let Some((guards, drains)) = AsyncApp::update(cx, |cx| {
        if !all_approved(cx) || projects.iter().zip(&discards).any(|(project, discarded)| !project.read(cx).ozma.can_shutdown(discarded)) {
            return None;
        }
        let guards = projects.iter().map(|project| project.update(cx, |wb, _| wb.ozma.pause_for_drain())).collect::<Vec<_>>();
        let drains = projects.iter().map(|project| project.update(cx, |wb, cx| wb.drain_extension_locks(cx))).collect::<Vec<_>>();
        Some((guards, drains))
    }) else { return false };
    futures::future::join_all(drains).await;
    AsyncApp::update(cx, |cx| {
        if !all_approved(cx) {
            drop(guards);
            for project in &projects {
                project.update(cx, |_, cx| cx.notify());
            }
            return false;
        }
        save_windows_state(cx);
        for project in &projects {
            project.update(cx, |workbench, _| workbench.delete_wait_markers());
        }
        cx.quit();
        true
    })
}

/// AppKit can quit from the Dock without running the workbench's Quit command.
#[cfg(target_os = "macos")]
pub(crate) fn watch_macos_quit(cx: &App) {
    cx.on_app_quit(|cx| {
        if cx.windows().into_iter().any(|handle| handle.downcast::<Workbench>().is_some()) {
            save_windows_state(cx);
        }
        async {}
    }).detach();
}

/// windowsStateHandler.ts `saveWindowsState`: the last window closed, else the active window, else the first; all
/// windows when there are two or more.
fn save_windows_state(cx: &mut App) {
    let Some(app) = cx.try_global::<crate::AppState>() else { return };
    let user_data = app.user_data.clone();
    let mut last_active = cx.try_global::<LastClosedWindow>().and_then(|closed| closed.0.clone());
    let exact = cx.try_global::<NextExactRestore>().and_then(|next| next.0);
    let frontmost = cx.window_stack().into_iter().flatten().find_map(|handle| handle.downcast::<Workbench>()).map(|handle| handle.window_id());
    let mut active = None;
    let mut frontmost_state = None;
    let mut opened = Vec::new();
    for handle in cx.windows().into_iter().filter_map(|handle| handle.downcast::<Workbench>()) {
        let _ = handle.update(cx, |workbench, window, cx| {
            let minimized = exact.is_some() && windows_state::is_minimized(window);
            let state_for = |project: &Workbench| {
                let mut state = project.window_state(window, cx);
                if let Some(ui) = &mut state.ui {
                    ui.minimized = minimized;
                }
                state
            };
            // Open the selected project last on restore, inserting it at its original index.
            let tab_index = |id| workbench.project_tabs.entries().iter().position(|entry| entry.id == id).map(|index| (handle.window_id().as_u64(), index));
            for project in workbench.inactive_projects() {
                let inactive = project.read(cx);
                if !inactive.extension_development {
                    let mut state = state_for(inactive);
                    state.project_tab = tab_index(project.entity_id());
                    opened.push(state);
                }
            }
            if !workbench.extension_development {
                let mut state = state_for(workbench);
                state.project_tab = tab_index(cx.entity_id());
                if window.is_window_active() {
                    active = Some(state.clone());
                } else if Some(handle.window_id()) == frontmost {
                    frontmost_state = Some(state.clone());
                }
                opened.push(state);
            }
        });
    }
    last_active = last_active.or(active).or(frontmost_state).or_else(|| opened.first().cloned());
    if opened.len() < 2 {
        opened.clear();
    }
    windows_state::save(&user_data, last_active.as_ref(), &opened, exact);
}

/// The `onBeforeShutdown` participants in order. A veto returns None.
async fn before_shutdown(workbench: &WeakEntity<Workbench>, reason: ShutdownReason, keyboard: bool, cx: &mut AsyncWindowContext) -> Option<Drafts> {
    if reason == ShutdownReason::Close && !confirm_before_close(workbench, keyboard, cx).await {
        return None;
    }
    if super::workspace_editing::save_untitled_before_shutdown(workbench, reason, cx).await {
        return None;
    }
    if workbench.update_in(cx, |wb, window, cx| wb.ozma.blocked_tab().is_some_and(|tab| wb.veto_ozma_close(tab, window, cx))).unwrap_or(true) {
        return None;
    }
    // UserView drafts belong to a live connection and cannot be restored from a text backup.
    let prompt = workbench.update_in(cx, |wb, window, cx| {
        let drafts = wb.ozma.drafts();
        if drafts.is_empty() {
            return None;
        }
        let names: Vec<_> = drafts.keys().map(|&tab| wb.ozma_tab_name(tab)).collect();
        Some((drafts, wb.show_save_confirm(&names, window, cx)))
    }).ok()?;
    let mut discarded = Drafts::new();
    if let Some((drafts, answer)) = prompt {
        match answer.await.unwrap_or(ConfirmResult::Cancel) {
            ConfirmResult::Save => {
                for (tab, draft) in drafts {
                    let saved = workbench.update(cx, |wb, cx| {
                        draft.current(&wb.ozma).then(|| wb.with_ozma_tab(tab, |wb| wb.save_ozma(cx)))
                    }).ok()??;
                    if saved.await != Ok(true) {
                        return None;
                    }
                }
            }
            ConfirmResult::Cancel => return None,
            ConfirmResult::NewTab => {
                keep_project(workbench, cx);
                return None;
            }
            ConfirmResult::DontSave => discarded = drafts,
        }
    }
    if !workbench.read_with(cx, |wb, _| wb.ozma.can_shutdown(&discarded)).ok()? {
        return None;
    }
    let _ = workbench.update(cx, |workbench, cx| workbench.suspend_backups(true, cx));
    let veto = backup_tracker_before_shutdown(workbench, reason, cx).await;
    workbench.update(cx, |wb, cx| {
        wb.suspend_backups(false, cx);
        (!veto && wb.ozma.can_shutdown(&discarded)).then_some(discarded)
    }).ok()?
}

/// window.ts `onBeforeShutdown` with `confirmOnShutdown`: with `window.confirmBeforeClose` `always`, or
/// `keyboardOnly` and a modifier held, asks to close the window; "Do not ask me again" sets it to `never`.
async fn confirm_before_close(workbench: &WeakEntity<Workbench>, keyboard: bool, cx: &mut AsyncWindowContext) -> bool {
    let asked = workbench.update_in(cx, |workbench, window, cx| {
        if !asks_before_close(&workbench.setting("window.confirmBeforeClose"), keyboard) {
            return None;
        }
        Some(dialog::show_message_box(
            window,
            crate::dialog::InTests::Confirm,
            PromptLevel::Info,
            &crate::nls::localize_key(Some("vs/workbench/browser/window#closeWindowMessage"), "Are you sure you want to close the window?"),
            None,
            &[
                &crate::nls::localize_key(Some("vs/workbench/browser/window#closeWindowButtonLabel"), "&&Close Window"),
                &crate::nls::localize_key(Some("vs/platform/dialogs/common/dialogs#cancelButton"), "Cancel"),
            ],
            Some(&crate::nls::localize_key(Some("vs/workbench/browser/window#doNotAskAgain"), "Do not ask me again")),
            cx,
        ))
    });
    let Ok(Some(answer)) = asked else { return true };
    let Ok((button, checked)) = answer.await else { return false };
    if button == 0 && checked {
        let _ = workbench.update(cx, |workbench, _| workbench.update_setting("window.confirmBeforeClose", json!("never")));
    }
    button == 0
}

/// menubar.ts `confirmBeforeQuit`.
async fn confirm_before_quit(workbench: &WeakEntity<Workbench>, keyboard: bool, cx: &mut AsyncWindowContext) -> bool {
    let asked = workbench.update_in(cx, |workbench, window, cx| {
        if !asks_before_close(&workbench.setting("window.confirmBeforeClose"), keyboard) {
            return None;
        }
        Some(dialog::show_message_box(
            window,
            crate::dialog::InTests::Confirm,
            PromptLevel::Info,
            &crate::nls::localize_key(Some("vs/platform/menubar/electron-main/menubar#quitMessageMac"), "Are you sure you want to quit?"),
            None,
            &[
                &crate::nls::localize_key(Some("vs/platform/menubar/electron-main/menubar#quit"), "&&Quit"),
                &crate::nls::localize_key(Some("vs/platform/dialogs/common/dialogs#cancelButton"), "Cancel"),
            ],
            None,
            cx,
        ))
    });
    let Ok(Some(answer)) = asked else { return true };
    matches!(answer.await, Ok((0, _)))
}

fn asks_before_close(setting: &Value, keyboard: bool) -> bool {
    setting == "always" || (setting == "keyboardOnly" && keyboard)
}

/// NativeWorkingCopyBackupTracker `onFinalBeforeShutdown`: auto saves what auto save covers, then backs the rest
/// up for hot exit or asks about it; without modified editors the window's backups go.
async fn backup_tracker_before_shutdown(workbench: &WeakEntity<Workbench>, reason: ShutdownReason, cx: &mut AsyncWindowContext) -> bool {
    let Ok(auto_saves) = workbench.update(cx, |workbench, cx| {
        let dirty: Vec<(u32, usize)> = workbench.dirty_editors_in_groups().into_iter().filter(|&(group, index)| workbench.auto_saved_on_shutdown(&workbench.group_editors(group)[index])).collect();
        dirty.into_iter().map(|(group, index)| workbench.with_group(group, |workbench| workbench.save_editor(index, cx))).collect::<Vec<_>>()
    }) else {
        return false;
    };
    // An error saving is left to the steps below, as `doSaveAllBeforeShutdown` errors are only logged.
    futures::future::join_all(auto_saves).await;
    // `joinBackups`: a backup still being written lands before this one or the discard below.
    let Ok((text, documents)) = workbench.update(cx, |workbench, _| {
        let backups = &mut workbench.lifecycle.backups;
        (backups.text_operations(), backups.take_operations())
    }) else { return false };
    futures::future::join(futures::future::join_all(text), futures::future::join_all(documents)).await;
    let backed_up = workbench.update(cx, |workbench, cx| {
        if workbench.modified_working_copy_names().is_empty() {
            workbench.discard_all_backups();
            return Some((true, Vec::new()));
        }
        workbench.backs_up_on_shutdown(reason, cx).then(|| (workbench.backup_before_shutdown(), workbench.backup_documents_before_shutdown(cx)))
    });
    let backed_up = match backed_up {
        Ok(Some((text, custom))) => Some(text && futures::future::join_all(custom).await.iter().all(|backup| matches!(backup, Ok(Some(_))))),
        Ok(None) => None,
        Err(_) => Some(true),
    };
    match backed_up {
        Some(true) => false,
        Some(false) => backup_failed(workbench, reason, cx).await,
        None => confirm_before_shutdown(workbench, cx).await,
    }
}

/// `showErrorDialog` after a failed backup: OK vetoes, "Quit Anyway" (or Close, Reload) goes on.
async fn backup_failed(workbench: &WeakEntity<Workbench>, reason: ShutdownReason, cx: &mut AsyncWindowContext) -> bool {
    let force = match reason {
        ShutdownReason::Close | ShutdownReason::Load => {
            crate::nls::localize_key(Some("vs/workbench/services/workingCopy/electron-browser/workingCopyBackupTracker#shutdownForceClose"), "Close Anyway")
        }
        ShutdownReason::Quit => crate::nls::localize_key(Some("vs/workbench/services/workingCopy/electron-browser/workingCopyBackupTracker#shutdownForceQuit"), "Quit Anyway"),
        ShutdownReason::Reload => crate::nls::localize_key(Some("vs/workbench/services/workingCopy/electron-browser/workingCopyBackupTracker#shutdownForceReload"), "Reload Anyway"),
    };
    let answer = workbench.update_in(cx, |workbench, window, cx| {
        // Extension development never blocks a shutdown on backups.
        if workbench.extension_development {
            return None;
        }
        let names = workbench.modified_working_copy_names();
        let advice = crate::nls::localize_key(
            Some("vs/workbench/services/workingCopy/electron-browser/workingCopyBackupTracker#backupErrorDetails"),
            "Try saving or reverting the editors with unsaved changes first and then try again.",
        );
        let detail = format!("{}\n{advice}", file_names_message(&names));
        Some(dialog::show_message_box(
            window,
            crate::dialog::InTests::Refuse,
            PromptLevel::Critical,
            &crate::nls::localize_key(
                Some("vs/workbench/services/workingCopy/electron-browser/workingCopyBackupTracker#backupTrackerBackupFailed"),
                "The following editors with unsaved changes could not be saved to the backup location.",
            ),
            Some(&detail),
            &[&crate::nls::localize_key(Some("vs/workbench/services/workingCopy/electron-browser/workingCopyBackupTracker#ok"), "&&OK"), &force],
            None,
            cx,
        ))
    });
    let Ok(Some(answer)) = answer else { return false };
    !matches!(answer.await, Ok((1, _)))
}


/// `confirmBeforeShutdown`: Save saves every modified editor and vetoes unless all saved, Don't Save reverts them,
/// Cancel vetoes.
async fn confirm_before_shutdown(workbench: &WeakEntity<Workbench>, cx: &mut AsyncWindowContext) -> bool {
    let Ok(confirm) = workbench.update_in(cx, |workbench, window, cx| {
        let names = workbench.modified_working_copy_names();
        workbench.show_save_confirm(&names, window, cx)
    }) else {
        return false;
    };
    match confirm.await.unwrap_or(ConfirmResult::Cancel) {
        ConfirmResult::Save => {
            let Ok(saves) = workbench.update(cx, |workbench, cx| {
                let dirty = workbench.dirty_editors_in_groups();
                let mut saves: Vec<_> = dirty.into_iter().map(|(group, index)| workbench.with_group(group, |workbench| workbench.save_editor(index, cx))).collect();
                saves.extend(workbench.save_dirty_notebook_editors(cx));
                saves
            }) else {
                return false;
            };
            let saved = futures::future::join_all(saves).await;
            !saved.into_iter().all(|saved| saved == Ok(true))
        }
        ConfirmResult::DontSave => {
            let _ = workbench.update(cx, |workbench, cx| {
                for (group, index) in workbench.dirty_editors_in_groups() {
                    workbench.with_group(group, |workbench| workbench.revert_editor(index, cx));
                }
                workbench.revert_dirty_notebooks(cx);
            });
            false
        }
        ConfirmResult::Cancel => true,
        ConfirmResult::NewTab => {
            keep_project(workbench, cx);
            true
        }
    }
}

/// Vetoes the replacement of this project; the other opens in a tab once the veto is known.
fn keep_project(workbench: &WeakEntity<Workbench>, cx: &mut AsyncWindowContext) {
    let _ = workbench.update(cx, |workbench, _| {
        if let Some(replacement) = &mut workbench.lifecycle.replacement {
            replacement.in_new_tab = true;
        }
    });
}

#[cfg(test)]
mod tests;
