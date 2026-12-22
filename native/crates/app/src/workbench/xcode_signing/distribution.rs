//! Export, Validate and Upload with the Apple Account. The app reads what a build is from the build itself, and one
//! question names it before it goes to App Store Connect, whoever asked for the upload.

use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use apple_id::upload::{App, BuildState, BuildUpload, NewBuild, SentUpload};
use apple_id::{Error, Secret};
use gpui::{AsyncWindowContext, Context};
use serde_json::{Value, json};

use super::{Job, Stop};
use crate::apple_account::Failure;
use crate::commands::Outcome;
use crate::notifications::{Notification, Severity};
use crate::workbench::Workbench;
use crate::workbench::dialog_view::{CustomDialog, DialogButton, DialogInput};
use crate::xcode_signing::distribution::{Altool, Build, Export, altool, copy_archive, export, export_options, exported_build, find_archive, is_app_specific, keep_export};
use crate::xcode_signing::{quoted, tool_words};
use crate::xcode_signing::staging::Staging;

/// Exports `{ archive, method, action }` with the Apple Account, where `action` is `export`, `validate` or `upload`. All of it
/// happens in a private folder of the app, which the caller never learns. Answers `{ done: true }`, with the `path` of a
/// kept export, `{ source: "xcode" }` when the user goes on with Xcode's account, `{ canceled: true }` or
/// `{ failed: true }`: the app shows why.
const DISTRIBUTE: &str = "_rscode.xcode.distribute";
/// `{ sent, total }` in bytes of the running upload, and the `lines` of the export after `{ from }`.
const PROGRESS: &str = "_rscode.xcode.distributionProgress";
const CANCEL: &str = "_rscode.xcode.cancelDistribution";

const STATE_POLL: Duration = Duration::from_secs(20);
const STATE_POLLS: usize = 90;

#[derive(Clone, Copy, PartialEq)]
enum Action {
    Export,
    Validate,
    Upload,
}

impl Workbench {
    pub(super) fn register_xcode_distribution(&mut self, cx: &mut Context<Self>) {
        // What a crash left. The tests have no folder of their own yet.
        #[cfg(not(test))]
        {
            let home = self.xcode_signing.home.clone();
            cx.background_executor().spawn(async move { crate::xcode_signing::staging::sweep(&home) }).detach();
        }
        #[cfg(test)]
        let _ = cx;
        self.commands.register(DISTRIBUTE, |workbench, args, window, cx| {
            let argument = args.into_iter().next().unwrap_or(Value::Null);
            let folders = workbench.workspace_folders();
            workbench.run_signing_job(window, cx, async move |job, cx| {
                let action = match argument["action"].as_str() {
                    Some("export") => Action::Export,
                    Some("validate") => Action::Validate,
                    Some("upload") => Action::Upload,
                    _ => return Err("The request has no action.".into()),
                };
                // Only the method that belongs to the action.
                let method = match action {
                    Action::Export => argument["method"].as_str().unwrap_or_default().to_owned(),
                    Action::Validate => "validation".into(),
                    Action::Upload => "app-store-connect".into(),
                };
                let path = argument["archive"].as_str().unwrap_or_default().to_owned();
                let prepared = async {
                    let (staging, archive, copy, export) = job
                        .local(cx, {
                            let method = method.clone();
                            move |kit| {
                                let archive = find_archive(kit, &path, &folders)?;
                                let staging = Staging::new(&kit.home)?;
                                let copy = copy_archive(kit, &archive, &staging)?;
                                // From here on only the copy is read.
                                let export = Export::read(kit, &copy, &method)?;
                                Ok((staging, archive, copy, export))
                            }
                        })
                        .await?;
                    let signing = job.sign(cx, &export.request).await?;
                    if action != Action::Export {
                        job.choose_for_upload(cx, &signing.team).await?;
                    }
                    Ok((staging, archive, copy, export_options(&method, &signing, export.cloud_kit)))
                };
                let (staging, archive, copy, options) = match prepared.await {
                    Ok(prepared) => prepared,
                    Err(stop) => return job.go_on(cx, stop, "The Apple Account could not sign the export", "Xcode's own account can export it instead, if you are signed in there.").await,
                };
                let folder = export(&job.kit, &staging, &copy, &options, job.developer.clone()).await;
                if job.kit.progress.is_stopped() {
                    return Ok(json!({ "canceled": true }));
                }
                let folder = folder?;
                let result = match action {
                    Action::Export => {
                        let name = archive.file_stem().unwrap_or_default().to_string_lossy().into_owned();
                        job.local(cx, move |kit| keep_export(kit, &folder, &name, &method)).await.map(Some)
                    }
                    Action::Validate => job.validate(cx, folder).await.map(|()| None),
                    Action::Upload => job.upload(cx, folder).await.map(|()| None),
                };
                drop(staging);
                match result {
                    Ok(path) => Ok(json!({ "done": true, "path": path })),
                    Err(Stop::Canceled) => Ok(json!({ "canceled": true })),
                    Err(Stop::Failed(message)) => Err(message),
                    Err(Stop::OtherTeam) => Ok(json!({ "source": "xcode", "reason": "team" })),
                }
            })
        });
        self.commands.register(PROGRESS, |workbench, args, _, _| {
            let from = args.first().and_then(|argument| argument["from"].as_u64()).unwrap_or(0);
            Outcome::Ready(Ok(workbench.xcode_signing.progress.json(from as usize)))
        });
        self.commands.register(CANCEL, |workbench, _, _, _| {
            workbench.xcode_signing.progress.stop();
            Outcome::done()
        });
    }
}

/// The words of a build in a question: all of them come from its own Info.plist and from Apple.
fn describe(build: &Build, app: Option<&App>) -> String {
    let name = app.map_or(&build.name, |app| &app.name);
    format!("App: {} ({})\nVersion: {}\nBuild: {}", quoted(name), build.bundle_id, build.version, build.build)
}

impl Job {
    /// After a failure: Xcode's account, or the end.
    pub(super) async fn go_on(&self, cx: &mut AsyncWindowContext, stop: Stop, title: &str, xcode: &str) -> Result<Value, String> {
        let message = match stop {
            Stop::Failed(message) => message,
            Stop::Canceled => return Ok(json!({ "canceled": true })),
            Stop::OtherTeam => return Ok(json!({ "source": "xcode", "reason": "team" })),
        };
        let agreed = self.ask(cx, title.to_owned(), format!("{message}\n\n{xcode}"), "Use Xcode's Account").await;
        Ok(if agreed.is_ok() { json!({ "source": "xcode" }) } else { json!({ "canceled": true }) })
    }

    async fn build(&self, cx: &AsyncWindowContext, folder: PathBuf) -> Result<Arc<Build>, Stop> {
        self.local(cx, move |_| exported_build(&folder).map(Arc::new)).await
    }

    /// Whether the build still is the one that was read and asked about.
    async fn unchanged(&self, cx: &AsyncWindowContext, build: &Arc<Build>) -> Result<(), Stop> {
        let build = build.clone();
        self.local(cx, move |_| build.sealed.verify()).await
    }

    /// The Apple ID, and the team that App Store Connect works with now.
    async fn provider(&self, cx: &AsyncWindowContext) -> Result<(String, i64, String, Option<String>), Stop> {
        let read = self.apple(cx, |session| {
            session.check()?;
            let team = session.team().ok_or(Error::NoAppStoreConnectAccess)?;
            Ok((session.account().email.clone(), team.id, team.name.clone(), team.public_id.clone()))
        });
        Ok(read.await?)
    }

    async fn upload(&self, cx: &mut AsyncWindowContext, folder: PathBuf) -> Result<(), Stop> {
        let build = self.build(cx, folder).await?;
        let (apple_id, team_id, team, public_id) = self.provider(cx).await?;
        let bundle_id = build.bundle_id.clone();
        let app = self.apple(cx, move |session| session.find_app(team_id, &bundle_id)).await?;
        let app = app.ok_or_else(|| Stop::Failed(format!("The team {} has no app with the bundle ID {} in App Store Connect. Make the app there first, or choose another team in Settings > Build, Execution, Debugging > Xcode > Apple Accounts.", quoted(&team), build.bundle_id)))?;
        if let Some(earlier) = self.earlier(cx, &app, &build).await? {
            return Err(Stop::Failed(format!("App Store Connect has version {} build {} already: {}. Raise the build number to upload again.", build.version, build.build, state_words(&earlier))));
        }
        let who = format!("Team: {}\nApple Account: {}", quoted(&team), quoted(&apple_id));
        let detail = format!("{}\n{who}\nWay: the signed-in Apple Account\n\nAn upload cannot be taken back: Apple takes a build number once.", describe(&build, Some(&app)));
        self.ask(cx, "Upload this build to App Store Connect?".into(), detail, "Upload").await?;

        self.unchanged(cx, &build).await?;
        let (new, record, progress) = (build.clone(), app.clone(), self.kit.progress.clone());
        let reserved = self.apple(cx, move |session| {
            let new = NewBuild { app: &record, platform: new.platform, version: &new.version, build: &new.build, file: &new.sealed.path };
            session.reserve_upload(&new, &progress.cancel)
        });
        let pending = match reserved.await {
            Ok(pending) => pending,
            Err(Failure::Apple(Error::UploadNotAvailable)) => {
                let detail = format!("App Store Connect takes no upload from the signed-in session. Apple's altool can send the build with an app-specific password.\n\n{}\n{who}\nWay: altool with an app-specific password", describe(&build, Some(&app)));
                return self.upload_with_altool(cx, &build, &apple_id, public_id.as_deref(), detail).await;
            }
            Err(failure) => return Err(ended(failure)),
        };
        // The reservation opened the file by its path: it has to be the same one.
        self.unchanged(cx, &build).await?;
        let (account, progress) = (self.account()?, self.kit.progress.clone());
        let sent = cx.background_executor().spawn(async move {
            pending.send(account.transport(), &progress.cancel, &mut |sent, total| {
                progress.total.store(total, Ordering::Relaxed);
                progress.sent.store(sent, Ordering::Relaxed);
            })
        });
        let sent = sent.await.map_err(|error| ended(error.into()))?;
        self.unchanged(cx, &build).await?;
        let id = self.commit(cx, &app, &build, sent).await?;
        self.watch(cx, id, &build);
        Ok(())
    }

    /// Hands the build over. Only a commit that never left is tried again, and only when the user says so.
    async fn commit(&self, cx: &mut AsyncWindowContext, app: &App, build: &Arc<Build>, mut sent: SentUpload) -> Result<String, Stop> {
        loop {
            // Minutes can pass before a Try Again.
            self.unchanged(cx, build).await?;
            // The build stays here when the call does not run at all, as after a sign-out.
            let held = Arc::new(Mutex::new(Some(sent)));
            let (slot, progress) = (held.clone(), self.kit.progress.clone());
            let result = self
                .apple(cx, move |session| {
                    let sent = slot.lock().unwrap().take().expect("one call takes the build");
                    Ok(session.commit_upload(sent, &progress.cancel))
                })
                .await;
            let (message, error, upload) = match result {
                Ok(Ok(id)) => return Ok(id),
                Ok(Err(failed)) => (failed.error.to_string(), Some(failed.error), failed.upload),
                Err(failure) => (failure.to_string(), None, held.lock().unwrap().take()),
            };
            if error == Some(Error::SessionExpired) {
                // The service learns it from a call that fails.
                let _ = self.apple(cx, |_| Err::<(), _>(Error::SessionExpired)).await;
            }
            match upload {
                Some(_) if error == Some(Error::Cancelled) => return Err(Stop::Canceled),
                Some(again) => {
                    // No dialog: the user may have to sign in again first, in this window.
                    let message = format!("The upload of {} {} ({}) is not finished: {message} The file is with Apple, and only the last step is missing.", quoted(&app.name), build.version, build.build);
                    let answer = self.workbench.update(cx, |workbench, cx| {
                        cx.notify();
                        workbench.prompt_notification(Severity::Warning, message, &["Try Again"])
                    });
                    if !matches!(answer.map_err(|_| Stop::Canceled)?.await, Ok(Ok(Value::Number(choice))) if choice.as_u64() == Some(0)) {
                        return Err(Stop::Canceled);
                    }
                    sent = again;
                }
                None => {
                    // Apple may have the build. It is asked, and nothing is sent twice.
                    let known = self.earlier(cx, app, build).await.ok().flatten();
                    let state = known.map_or_else(|| "App Store Connect does not list the build.".to_owned(), |upload| format!("App Store Connect lists the build: {}.", state_words(&upload)));
                    return Err(Stop::Failed(format!("{message} {state}")));
                }
            }
        }
    }

    /// The upload of the same build number that Apple has, apart from reservations without a build and failed ones.
    async fn earlier(&self, cx: &AsyncWindowContext, app: &App, build: &Build) -> Result<Option<BuildUpload>, Stop> {
        let (app, version, number) = (app.clone(), build.version.clone(), build.build.clone());
        let uploads = self.apple(cx, move |session| session.build_uploads(&app, &version, &number)).await?;
        Ok(uploads.into_iter().find(|upload| !matches!(upload.state, BuildState::AwaitingUpload | BuildState::Failed)))
    }

    /// Tells what Apple makes of the build, after the command ended. Nothing is sent again.
    fn watch(&self, cx: &mut AsyncWindowContext, id: String, build: &Build) {
        let Ok(account) = self.account() else { return };
        let title = format!("{} {} ({})", quoted(&build.name), build.version, build.build);
        self.workbench
            .update(cx, |workbench, cx| {
                workbench.notify(Notification::new(Severity::Info, format!("App Store Connect processes {title}.")));
                cx.notify();
                cx.spawn(async move |workbench, cx| {
                    for _ in 0..STATE_POLLS {
                        cx.background_executor().timer(STATE_POLL).await;
                        let id = id.clone();
                        // A moment without a network is no answer.
                        let Ok(upload) = account.run(cx.background_executor(), move |session| session.build_upload(&id)).await else { continue };
                        let notification = match upload.state {
                            BuildState::Complete => Notification::new(Severity::Info, format!("App Store Connect finished {title}: {}.", state_words(&upload))),
                            BuildState::Failed => Notification::new(Severity::Error, format!("App Store Connect refused {title}: {}.", state_words(&upload))),
                            _ => continue,
                        };
                        let _ = workbench.update(cx, |workbench, cx| {
                            workbench.notify(notification);
                            cx.notify();
                        });
                        return;
                    }
                })
                .detach();
            })
            .ok();
    }

    async fn upload_with_altool(&self, cx: &mut AsyncWindowContext, build: &Arc<Build>, apple_id: &str, provider: Option<&str>, detail: String) -> Result<(), Stop> {
        let password = self.password(cx, apple_id, "Upload with an app-specific password?", detail, "Upload").await?;
        self.altool(cx, Altool::Upload, build, apple_id, provider, password).await?;
        let title = format!("{} {} ({})", quoted(&build.name), build.version, build.build);
        let _ = self.workbench.update(cx, |workbench, cx| {
            workbench.notify(Notification::new(Severity::Info, format!("altool delivered {title}. It shows in App Store Connect once Apple has processed it.")));
            cx.notify();
        });
        Ok(())
    }

    async fn validate(&self, cx: &mut AsyncWindowContext, folder: PathBuf) -> Result<(), Stop> {
        let build = self.build(cx, folder).await?;
        let (apple_id, _, _, public_id) = self.provider(cx).await?;
        let detail = format!("Apple's altool checks a build with an app-specific password.\n\n{}\nApple Account: {}", describe(&build, None), quoted(&apple_id));
        let password = self.password(cx, &apple_id, "Validate with an app-specific password?", detail, "Validate").await?;
        self.altool(cx, Altool::Validate, &build, &apple_id, public_id.as_deref(), password).await
    }

    async fn altool(&self, cx: &AsyncWindowContext, action: Altool, build: &Arc<Build>, apple_id: &str, provider: Option<&str>, password: Secret) -> Result<(), Stop> {
        let call = altool(action, &build.sealed.path, apple_id, provider, &password, self.developer.clone());
        let (build, account, owner) = (build.clone(), self.account()?, apple_id.to_owned());
        let run = self.local(cx, move |kit| {
            // Signing out, or in with another account, takes back the consent of the question.
            account.check_owner(&owner).map_err(|failure| failure.to_string())?;
            build.sealed.verify()?;
            if kit.progress.is_stopped() {
                return Ok(false);
            }
            let result = kit.tools.run_until(&call, kit.progress.cancels());
            if kit.progress.is_stopped() {
                return match action {
                    Altool::Validate => Ok(false),
                    // What it sent before it ended is not known.
                    Altool::Upload => Err("The upload was canceled while altool ran. The build may have arrived already: look for it in App Store Connect before you upload it again.".into()),
                };
            }
            if result.as_ref().is_err_and(|message| is_wrong_password(message)) {
                // The next time asks for a new one.
                let _ = account.forget_app_password(&owner);
            }
            // Whatever altool prints, the password and the private path are no part of it.
            let private = build.sealed.path.to_string_lossy().into_owned();
            result.map_err(|message| format!("altool says {}", tool_words(&message.replace(password.expose(), "****").replace(&private, "the build"))))?;
            build.sealed.verify().map_err(|_| match action {
                Altool::Upload => "The build changed while altool ran, so the build that was uploaded may not be the one you confirmed. Look at it in App Store Connect before you use it.".to_owned(),
                Altool::Validate => "The build changed while altool ran, so the result does not count.".to_owned(),
            })?;
            Ok(true)
        });
        if run.await? { Ok(()) } else { Err(Stop::Canceled) }
    }

    /// The saved app-specific password, or the one the user types. Each use of it is asked for.
    async fn password(&self, cx: &mut AsyncWindowContext, apple_id: &str, title: &str, detail: String, action: &str) -> Result<Secret, Stop> {
        let (owner, account) = (apple_id.to_owned(), self.account()?);
        if let Some(password) = self.local(cx, move |_| account.app_password(&owner).map_err(|failure| failure.to_string())).await? {
            self.ask(cx, title.to_owned(), detail, action).await?;
            return Ok(password);
        }
        let mut hint = "Make one at account.apple.com under Sign-In and Security, App-Specific Passwords. It is kept in your login Keychain, and signing out deletes it.";
        loop {
            let dialog = CustomDialog {
                icon: "warning",
                message: title.to_owned(),
                detail: Some(format!("{detail}\n\n{hint}")),
                details: Vec::new(),
                inputs: vec![DialogInput { placeholder: "xxxx-xxxx-xxxx-xxxx".into(), password: true, value: String::new() }],
                checkbox: None,
                checkbox_checked: false,
                buttons: [action, "Cancel"].map(|label| DialogButton { label: label.into(), detail: None }).into(),
                cancel: Some(1),
            };
            let asked = self.workbench.update_in(cx, |workbench, window, cx| (!workbench.skip_dialogs).then(|| workbench.show_input_dialog(dialog, window, cx)));
            let answer = asked.ok().flatten().ok_or(Stop::Canceled)?.await.map_err(|_| Stop::Canceled)?;
            let typed = Secret::new(answer.values.into_iter().next().unwrap_or_default());
            if answer.button != 0 || !self.workbench.read_with(cx, |workbench, _| workbench.workspace_trust.is_trusted()).unwrap_or(false) {
                return Err(Stop::Canceled);
            }
            if !is_app_specific(typed.expose().trim()) {
                hint = "That is no app-specific password. It has four groups of four letters, and never is the password of the Apple Account.";
                continue;
            }
            let password = Secret::new(typed.expose().trim().to_owned());
            let (owner, kept, account) = (apple_id.to_owned(), password.clone(), self.account()?);
            self.local(cx, move |_| account.keep_app_password(&owner, &kept).map_err(|failure| failure.to_string())).await?;
            return Ok(password);
        }
    }
}

/// Cancel of the progress is no failure.
fn ended(failure: Failure) -> Stop {
    if failure == Failure::Apple(Error::Cancelled) { Stop::Canceled } else { failure.into() }
}

fn is_wrong_password(message: &str) -> bool {
    let message = message.to_lowercase();
    ["-22938", "-20101", "app-specific password", "invalid username", "unable to authenticate"].iter().any(|word| message.contains(word))
}

fn state_words(upload: &BuildUpload) -> String {
    let state = match upload.state {
        BuildState::AwaitingUpload => "it waits for the file",
        BuildState::Processing => "it is being processed",
        BuildState::Complete => "it is ready",
        BuildState::Failed => "it failed",
        BuildState::Unknown => "its state is not known",
    };
    let issues: Vec<String> = upload.errors.iter().chain(&upload.warnings).take(5).map(|issue| format!("{} ({})", issue.description.trim_end_matches('.'), issue.code)).collect();
    if issues.is_empty() { state.into() } else { format!("{state}: {}", issues.join("; ")) }
}
