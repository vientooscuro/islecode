//! One extension host start per window: the channels, the `HostSync` the workbench queues on, the `exthost-session`
//! thread and the loops of the window's thread that serve it. main.rs `open_window` starts a window's first host,
//! `workbench/extension_host_restart.rs` every later one.

use std::path::{Path, PathBuf};
use std::sync::mpsc::{Receiver, channel};
use std::sync::{Arc, Mutex};

use config::configuration::Overrides;
use config::service::Settings;
use config::workspace::{Workspace, WorkspaceFolder};
use exthost::extension_development::{ExtensionDevelopment, ExtensionHostDebug};
use exthost::extension_management::WindowExtensions;
use exthost::main_thread_configuration::MainThreadConfiguration;
use exthost::main_thread_files::MainThreadFiles;
use exthost::main_thread_secret_state::MainThreadSecretState;
use exthost::main_thread_storage::MainThreadStorage;
use exthost::main_thread_workspace::MainThreadWorkspace;
use exthost::rpc::Arg;
use exthost::scan::ScannedExtension;
use exthost::session::{Session, SessionPaths, init_data, workspace_data};
use exthost::{ExtensionHost, HostOptions, Inbox, Runtime, WakingSender};
use futures::StreamExt;
use futures::channel::mpsc::{UnboundedSender, unbounded};
use futures::channel::oneshot;
use gpui::{Context, Window};
use serde_json::{Value, json};
use storage::state::FileStorage;

use crate::host_sync::{HostMessage, HostSync};
use crate::languages::Languages;
use crate::main_thread::{HostEvent, HostRequest, WorkbenchMainThread};
use crate::theme::ThemeKind;
use crate::workbench::Workbench;
use crate::workbench::extension_host_restart::{serve_host_requests, serve_main_thread_requests};
use crate::{main_thread_commands, main_thread_status_bar, perf, product};

/// How a window's hosts run: set by `open_window`, the same for each restart.
#[derive(Clone)]
pub(crate) struct HostLaunch {
    pub process: HostProcess,
    /// `--user-data-dir`, whose `User` folder has the settings and the global storage.
    pub user_data: PathBuf,
}

#[derive(Clone)]
pub(crate) enum HostProcess {
    /// A Bun process (Node with `--node`) that runs the host bundle.
    Runtime(Runtime),
    /// `ExtensionHost::silent`: the test gets the init data and its end of the host's socket.
    #[cfg(test)]
    Silent(std::sync::mpsc::Sender<(Value, exthost::SilentPeer)>),
}

/// A host that does not run yet: what the workbench queues for it waits in `messages`.
pub(crate) struct HostStart {
    inbox: Inbox,
    messages: Receiver<HostMessage>,
}

impl HostStart {
    /// The `HostSync` of a new host, with the color theme and the language ids queued first.
    pub fn new(theme: ThemeKind, languages: &Languages) -> (HostStart, HostSync) {
        let (sender, messages) = channel();
        let inbox = Inbox::default();
        let host = HostSync::new(WakingSender::new(sender, inbox.waker()));
        host.send_color_theme(theme);
        host.send_language_ids(languages);
        (HostStart { inbox, messages }, host)
    }
}

impl Workbench {
    /// Runs the host of `start` with the window's running extensions, settings, storage, trust and workspace as they
    /// are now. The receiver fires when its eager extensions activated.
    pub(crate) fn spawn_extension_host(&mut self, start: HostStart, launch: HostLaunch, development: Option<ExtensionDevelopment>, window: &mut Window, cx: &mut Context<Self>) -> oneshot::Receiver<()> {
        let HostStart { inbox, messages } = start;
        let (status, mut status_lines) = unbounded::<String>();
        let (request_sender, requests) = unbounded::<HostEvent>();
        let (reply_sender, replies) = channel();
        let reply_sender = WakingSender::new(reply_sender, inbox.waker());
        let (main_thread_sender, main_thread_requests) = unbounded::<HostRequest>();
        let user = self.extensions_viewlet.user.as_ref().expect("the user extensions are set at startup").clone_for_profile();
        let extensions = WindowExtensions { builtins: self.extensions_viewlet.builtins.clone(), user, running: self.extensions.clone(), proposed_api: self.proposed_api.clone() };
        let main_thread = WorkbenchMainThread { events: request_sender, requests: main_thread_sender, messages, waiting: Vec::new(), writes: Vec::new(), content_providers: Default::default(), extensions };
        let host_debug = self.extension_host_debug.clone();
        #[cfg(target_os = "macos")]
        let host_debug = {
            let mut debug = host_debug;
            self.xcode_developer_dir = xcode_environment(&self.settings.lock().unwrap().configuration, self.xcode_project(), &mut debug.env);
            debug
        };
        let window_state = WindowState {
            launch,
            app_root: self.app_root.clone(),
            extensions: self.extensions.clone(),
            settings: self.settings.clone(),
            storage: MainThreadStorage { profile: self.profile_storage.clone(), workspace: self.workspace_storage.clone() },
            workspace_trusted: self.workspace_trust.is_trusted(),
            workspace: self.workspace().cloned(),
            development,
            host_debug,
            watch_errors: self.watch_errors.clone(),
            file_changes: self.file_changes.clone(),
        };
        let shutdown = inbox.shutdown_handle();
        let (session_ended, ended) = oneshot::channel::<()>();
        self.watch_session_end(shutdown.clone(), ended, cx);
        let start = self.extension_host_started(cx);
        std::thread::Builder::new()
            .name("exthost-session".into())
            .spawn(move || {
                let runs_tests = window_state.development.as_ref().is_some_and(|development| development.tests_path.is_some());
                if let Err(error) = run_extension_host(window_state, main_thread, replies, inbox, &status, &shutdown)
                    && !shutdown.is_closed()
                {
                    if runs_tests {
                        eprintln!("{FAILED_PREFIX}{error:#}");
                        let _ = status.unbounded_send(format!("{TESTS_EXIT_PREFIX}1"));
                    } else {
                        let _ = status.unbounded_send(format!("{FAILED_PREFIX}{error:#}"));
                    }
                }
                let _ = session_ended.send(());
            })
            .expect("spawn exthost session thread");
        serve_host_requests(start, requests, reply_sender, window, cx);
        serve_main_thread_requests(main_thread_requests, window, cx);
        let (activated_sender, activated) = oneshot::channel();
        let mut activated_sender = Some(activated_sender);
        cx.spawn_in(window, async move |workbench, cx| {
            let mut handshake_done = false;
            while let Some(line) = status_lines.next().await {
                // A test run ends the app from the main thread: exit() elsewhere ran the atexit handlers and the X11,
                // GTK and Vulkan destructors under the main thread's loop, a SIGSEGV now and then (issue 181).
                if let Some(code) = line.strip_prefix(TESTS_EXIT_PREFIX) {
                    std::process::exit(code.parse().expect("an exit code"));
                }
                eprintln!("{line}");
                // A session that fails after the handshake has lost the host as an exit has (its drop kills the process).
                if line == EXITED_LINE || (handshake_done && line.starts_with(FAILED_PREFIX)) {
                    let _ = workbench.update_in(cx, |workbench, window, cx| workbench.extension_host_exited(start, window, cx));
                }
                if line.starts_with(HANDSHAKE_PREFIX) {
                    handshake_done = true;
                    let _ = workbench.update(cx, |workbench, cx| {
                        workbench.host.installed_extensions_registered = true;
                        workbench.store_custom_editors_memento();
                        // Restored webviews whose extension is unavailable fail on the next render (webview_panels.rs).
                        cx.notify();
                    });
                    if start == 1 {
                        perf::mark("code/didLoadExtensions");
                        let _ = cx.update(|_, cx| crate::splash::advance(crate::splash::Stage::Activating, cx));
                    }
                }
                if line.starts_with(ACTIVATED_PREFIX) {
                    let _ = workbench.update(cx, |workbench, cx| workbench.extension_host_activated(start, cx));
                }
                if line.starts_with(ACTIVATED_PREFIX) || line.starts_with(FAILED_PREFIX) {
                    let _ = cx.update(|_, cx| crate::splash::advance(crate::splash::Stage::Ready, cx));
                }
                if line.starts_with(ACTIVATED_PREFIX)
                    && let Some(sender) = activated_sender.take()
                {
                    let _ = sender.send(());
                }
            }
        })
        .detach();
        activated
    }
}

/// What the session thread takes from the window, read when the host starts.
struct WindowState {
    launch: HostLaunch,
    app_root: PathBuf,
    extensions: Vec<ScannedExtension>,
    settings: Arc<Mutex<Settings>>,
    storage: MainThreadStorage,
    workspace_trusted: bool,
    workspace: Option<Workspace>,
    development: Option<ExtensionDevelopment>,
    host_debug: ExtensionHostDebug,
    /// fileService.ts `onDidWatchError`: the session's watchers report to the workbench's.
    watch_errors: files::watcher::OnError,
    /// fileService.ts `onDidFilesChange`: the workspace watcher's changes, which the session forwards to the host.
    file_changes: files::watcher::FileChanges,
}

/// The extension host bundle: in the app files of RSCode.app, else port/tools/build/build-exthost's output in the checkout.
fn exthost_entry(app_root: &Path) -> PathBuf {
    let bundled = app_root.join("out-exthost/bootstrap-exthost.js");
    if bundled.is_file() {
        return bundled;
    }
    Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../out-exthost/bootstrap-exthost.js")).to_path_buf()
}

/// Owns the session for the life of the host: handshake, one call each way, then serves host requests and
/// forwards what the workbench tells the host.
fn run_extension_host(
    window_state: WindowState,
    main_thread: WorkbenchMainThread,
    workbench_replies: Receiver<(u32, Result<Value, Value>)>,
    inbox: Inbox,
    status: &UnboundedSender<String>,
    shutdown: &exthost::HostShutdown,
) -> anyhow::Result<()> {
    let WindowState { launch, app_root, extensions, settings, mut storage, workspace_trusted, workspace, development, host_debug, watch_errors, file_changes } = window_state;
    let user_data = launch.user_data;
    let paths = SessionPaths { app_root: &app_root, user_data: &user_data, workspace: workspace.as_ref() };
    let extension_tests = development.as_ref().is_some_and(|development| development.tests_path.is_some());
    let mut init = init_data(&paths, &extensions, &crate::VERSION);
    init.fields["quality"] = json!(product::quality());
    // localProcessExtensionHost.ts: console stacks are forwarded unless a packaged (built) stable build runs.
    init.fields["consoleForward"]["includeStack"] = json!(!(product::is_bundled(&app_root) && product::is_stable()));
    // StateService of main.ts: `storage.json` in the global storage folder.
    let global_storage = user_data.join("User/globalStorage");
    std::fs::create_dir_all(&global_storage)?;
    init.fields["telemetryInfo"] = storage.telemetry_info(&mut FileStorage::open(&global_storage.join("storage.json")));
    if let Some(development) = &development {
        development.add_to_init_data(&mut init.fields);
    }
    init.fields["environment"]["isExtensionDevelopmentDebug"] = json!(host_debug.port.is_some());
    let waker = inbox.waker();
    let host = match launch.process {
        HostProcess::Runtime(runtime) => {
            let entry = exthost_entry(&app_root);
            let (runtime, extra_args) = match host_debug.port {
                Some(port) => (Runtime::Node, host_debug.node_args(port)),
                None => (runtime, Vec::new()),
            };
            ExtensionHost::start(HostOptions { runtime, entry: &entry, extra_env: host_debug.env.into_iter().chain(files::unc::utility_process_env()).collect(), extra_args, inbox }, &init)?
        }
        #[cfg(test)]
        HostProcess::Silent(opened) => {
            let (host, peer) = ExtensionHost::silent(inbox);
            opened.send((serde_json::to_value(&init)?, peer))?;
            host
        }
    };
    let _ = status.unbounded_send(format!("{HANDSHAKE_PREFIX}{}", host.pid()));
    let mut session = Session::new(host);
    let folders: Vec<WorkspaceFolder> = workspace.iter().flat_map(|workspace| workspace.folders.clone()).collect();
    session.files = Some(MainThreadFiles::new(&file_changes, &extensions, settings.clone(), waker.clone(), watch_errors));
    session.workspace = Some(MainThreadWorkspace::new(folders, settings.clone(), &app_root, waker));
    session.configuration = Some(MainThreadConfiguration::new(settings, development.is_some()));
    session.storage = Some(storage);
    session.workspace_trusted = workspace_trusted;
    // secrets.ts: without encryption the secret storage falls back to memory.
    session.secrets = Some(match extension_tests {
        true => MainThreadSecretState::in_memory(),
        false => MainThreadSecretState::keychain().unwrap_or_else(|error| {
            eprintln!("[secrets] the Keychain is unavailable, secrets stay in memory: {error}");
            MainThreadSecretState::in_memory()
        }),
    });
    let workbench_requests = main_thread.events.clone();
    session.forward(main_thread_commands::path, move |request| {
        let _ = workbench_requests.unbounded_send(HostEvent::Request(request));
    }, workbench_replies);
    session.main_thread = Some(Box::new(main_thread));
    session.notify("ExtHostStatusBar", "$acceptStaticEntries", vec![json!(main_thread_status_bar::static_entry_dtos(&extensions))]);
    perf::mark("code/willStartExtensionHost");
    session.start(&extensions, workspace.as_ref().map(|workspace| workspace_data(&init, workspace)))?;
    perf::mark("code/didStartExtensionHost");
    drop(init);
    // No timeout: a host paused in a debugger answers once it runs on.
    let reply = session.request("ExtHostExtensionService", "$test_latency", vec![Arg::Json(json!(7))], None)?;
    let _ = status.unbounded_send(format!("main -> host: $test_latency(7) = {reply:?}"));
    let _ = status.unbounded_send(format!("host -> main: {} requests so far", session.log.host_calls.values().sum::<u32>()));
    let _ = status.unbounded_send(format!("{ACTIVATED_PREFIX}{}", session.log.activated.join(", ")));
    if extension_tests {
        session.execute_extension_tests();
    }
    // Workbench changes, answers, file events and the window's close wake the wait (`exthost::Waker`).
    loop {
        // Closing the window also interrupts a session blocked in a synchronous host request.
        if shutdown.is_closed() {
            return Ok(());
        }
        session.flush_main_thread();
        // `stopExtensionHost` sent Terminate: localProcessExtensionHost.ts `disconnect` drops the host's protocol, and
        // the drop gives the process its grace time.
        if session.host.terminated() {
            return Ok(());
        }
        if !session.pump(session.idle_timeout())? {
            break;
        }
    }
    if shutdown.is_closed() {
        return Ok(());
    }
    if let Some(code) = session.extension_tests_exit_code() {
        drop(session);
        let _ = status.unbounded_send(format!("{TESTS_EXIT_PREFIX}{code}"));
        return Ok(());
    }
    let _ = status.unbounded_send(EXITED_LINE.into());
    Ok(())
}

const ACTIVATED_PREFIX: &str = "eager extensions activated: ";
const HANDSHAKE_PREFIX: &str = "handshake done, pid ";
const EXITED_LINE: &str = "extension host exited";
const FAILED_PREFIX: &str = "extension host failed: ";
const TESTS_EXIT_PREFIX: &str = "extension tests exit ";

/// workspaceWatcher.ts `watchWorkspace`: each folder with its `files.watcherExclude` patterns set to true. The watch
/// goes through `IFileService.watch`, which routes by scheme (fileService.ts `withProvider`), so a folder of another
/// scheme is never watched on the disk.
pub(crate) fn workspace_watches(folders: &[WorkspaceFolder], settings: &Settings) -> Vec<(PathBuf, Vec<String>)> {
    let mut watched = Vec::new();
    for folder in folders.iter().filter_map(WorkspaceFolder::local_path) {
        let excludes = settings.get_value(Some("files.watcherExclude"), &Overrides { resource: Some(folder), ..Overrides::default() });
        let excludes: Vec<String> = excludes.as_ref().and_then(|excludes| excludes.as_object()).into_iter().flatten().filter(|(_, on)| **on == true).map(|(pattern, _)| pattern.clone()).collect();
        watched.push((folder.to_path_buf(), excludes));
    }
    watched
}

/// The Xcode of `project` (its first folder), else the one for all projects. Only the local user can select
/// executables. Never take a toolchain from workspace or folder settings.
#[cfg(target_os = "macos")]
pub(crate) fn xcode_environment(configuration: &config::configuration::Configuration, project: Option<&Path>, env: &mut Vec<(String, String)>) -> Option<String> {
    // extHostConfiguration.ts inspect().globalValue includes settings applied to all profiles.
    let value = |key| configuration.local_user.get_value(Some(key)).or_else(|| configuration.application.get_value(Some(key)));
    let own = project.and_then(Path::to_str).and_then(|project| value("rscode.xcode.projectApplicationPaths")?.get(project)?.as_str().filter(|app| !app.is_empty()).map(str::to_owned));
    let app = match own {
        Some(app) => app,
        None => value("rscode.xcode.applicationPath")?.as_str()?.to_owned(),
    };
    let path = Path::new(&app);
    if !path.is_absolute() || path.extension().is_none_or(|ext| ext != "app") || app.contains('\0') {
        return None;
    }
    let developer = path.join("Contents/Developer").to_str()?.to_owned();
    env.push(("RSCODE_XCODE_APP".into(), app));
    env.push(("DEVELOPER_DIR".into(), developer.clone()));
    Some(developer)
}

#[cfg(all(test, target_os = "macos"))]
#[test]
fn each_project_has_its_own_xcode_and_the_others_the_common_one() {
    let mut config = config::configuration::Configuration::default();
    let paths = "rscode.xcode.projectApplicationPaths";
    config.has_workspace = true;
    config.workspace.set_value(paths, json!({ "/w/one": "/workspace/Other.app" }));
    let chosen = |config: &config::configuration::Configuration, project: Option<&str>| xcode_environment(config, project.map(Path::new), &mut vec![]);
    assert_eq!(chosen(&config, Some("/w/one")), None, "a repository cannot choose an executable");
    config.local_user.set_value("rscode.xcode.applicationPath", json!("/Applications/Xcode.app"));
    config.local_user.set_value(paths, json!({ "/w/one": "/Applications/Xcode26.app", "/w/empty": "" }));
    assert_eq!(chosen(&config, Some("/w/one")).as_deref(), Some("/Applications/Xcode26.app/Contents/Developer"));
    for project in [Some("/w/two"), Some("/w/empty"), None] {
        assert_eq!(chosen(&config, project).as_deref(), Some("/Applications/Xcode.app/Contents/Developer"));
    }
}

#[cfg(all(test, target_os = "macos"))]
#[test]
fn xcode_environment_uses_only_the_user_selection_and_resets_to_inheritance() {
    let key = "rscode.xcode.applicationPath";
    let mut config = config::configuration::Configuration::default();
    config.has_workspace = true;
    config.workspace.set_value(key, json!("/workspace/Other.app"));
    for selection in ["", "relative.app", "/Applications/Xcode.app/Contents/Developer", "/bad\0.app"] {
        config.local_user.set_value(key, json!(selection));
        let mut env = vec![];
        assert_eq!(xcode_environment(&config, None, &mut env), None);
        assert!(env.is_empty());
    }
    for version in [26, 27] {
        let app = format!("/Applications/Xcode {version}.app");
        config.local_user.set_value(key, json!(app));
        let mut env = vec![];
        let terminal = xcode_environment(&config, None, &mut env).unwrap();
        assert_eq!(terminal, format!("{app}/Contents/Developer"));
        assert_eq!(env, [("RSCODE_XCODE_APP".into(), app), ("DEVELOPER_DIR".into(), terminal)]);
    }
    config.application.set_value(key, json!("/Applications/Shared.app"));
    config.local_user.remove_value(key);
    assert_eq!(xcode_environment(&config, None, &mut vec![]).as_deref(), Some("/Applications/Shared.app/Contents/Developer"));
    config.application.remove_value(key);
    let mut env = vec![];
    assert_eq!(xcode_environment(&config, None, &mut env), None);
    assert!(env.is_empty());
}
