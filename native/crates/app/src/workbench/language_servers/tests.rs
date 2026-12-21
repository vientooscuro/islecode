use super::*;
use crate::workbench::goto_symbol::tests::open;
use exthost::extension_management::UserExtensions;
use exthost::stores::{Asset, test_support::product_gallery};
use gpui::TestAppContext;
use serde_json::json;

const RUST: &str = "rust-lang.rust-analyzer";
const GALLERY: &str = "https://open-vsx.org/vscode/gallery";

#[test]
fn the_catalog_has_one_server_per_language_and_no_implicit_downloads() {
    let mut seen = HashSet::new();
    for (id, entry) in CATALOG.iter() {
        assert_eq!(id, &id.to_ascii_lowercase());
        assert!(!entry.uuid.is_empty() && !entry.publisher_id.is_empty());
        for language in &entry.languages {
            assert!(seen.insert(language), "duplicate server for {language}");
        }
        for dep in &entry.dependencies {
            assert!(dep.starts_with("vscode.") || CATALOG.get(dep).is_some_and(|e| e.languages.is_empty() && e.dependencies.is_empty()), "{id}: {dep}");
        }
    }
}

#[test]
fn only_the_user_can_choose_an_approved_server_for_a_plugin_language() {
    let mut config = Configuration::default();
    config.has_workspace = true;
    config.workspace.set_value(ASSOCIATIONS, json!({"extra": RUST, "rust": false}));
    config.defaults.set_value(ASSOCIATIONS, json!({"extra": RUST}));
    config.layout.set_value(AUTO_INSTALL, json!(false));
    assert_eq!(server_for("extra", &config), None);
    assert_eq!(server_for("rust", &config), Some(RUST));
    config.local_user.set_value(ASSOCIATIONS, json!({"extra": RUST, "rust": false, "swift": "unreviewed.tool", "python": "ms-dotnettools.vscode-dotnet-runtime"}));
    config.layers_changed();
    assert_eq!(server_for("extra", &config), Some(RUST));
    assert_eq!(server_for("rust", &config), None);
    assert_eq!(server_for("swift", &config), None);
    assert_eq!(server_for("python", &config), None);
    config.policy.set_value(AUTO_INSTALL, json!(false));
    config.layers_changed();
    assert_eq!(server_for("extra", &config), None);
}

#[test]
fn automatic_install_refuses_other_stores_publishers_unsigned_versions_and_extra_dependencies() {
    let stores = product_gallery(GALLERY, &crate::VERSION);
    assert!(trusted_store(&stores));
    let mut store = stores.get(STORE).unwrap().clone();
    store.origin = Origin::User;
    assert!(!trusted_store(&Stores::new(vec![store], &crate::VERSION)));
    assert!(!trusted_store(&product_gallery("https://other.example/gallery", &crate::VERSION)));
    let entry = &CATALOG[RUST];
    let good = GalleryExtension {
        store: STORE.into(), id: RUST.into(), uuid: entry.uuid.clone(), publisher_id: entry.publisher_id.clone(), version: "1.2.3".into(),
        is_signed: true, signature: Some(Asset::default()), public_key: Some("key".into()), target_platform: "darwin-arm64", ..Default::default()
    };
    assert!(approved(RUST, &good));
    for invalid in [
        GalleryExtension { publisher_id: "different".into(), ..good.clone() },
        GalleryExtension { uuid: "different".into(), ..good.clone() },
        GalleryExtension { blocked: true, ..good.clone() },
        GalleryExtension { signature: None, ..good.clone() },
        GalleryExtension { public_key: None, ..good.clone() },
        GalleryExtension { is_pre_release_version: true, ..good.clone() },
        GalleryExtension { dependencies: vec!["other.extension".into()], ..good.clone() },
    ] {
        assert!(!approved(RUST, &invalid));
    }
    let permitted = |rules| allowed(Some(&rules), RUST, Some(&good));
    assert!(!permitted(json!({})));
    assert!(!permitted(json!({"*": true, "Rust-Lang": false})));
    assert!(!permitted(json!({RUST: ["1.2.3@linux-x64"]})));
    assert!(permitted(json!({"rust-lang": false, RUST: ["1.2.3@darwin-arm64"]})));
}

#[gpui::test]
fn a_new_grammar_activates_for_an_open_file_and_an_existing_provider_wins(cx: &mut TestAppContext) {
    let (wb, cx, host, dir) = open(cx, "new-grammar-server", "main()");
    wb.update(cx, |wb, cx| {
        wb.host.started = true;
        wb.extensions_viewlet.user = Some(UserExtensions::new(dir.join("extensions"), &crate::VERSION));
        wb.stores = product_gallery(GALLERY, &crate::VERSION);
        wb.language_features.unregister(7);
        assert!(wb.languages.set_extension_configuration(31, "plaintext", &json!({"comments": {"lineComment": "#!"}})));
        let grammar = exthost::scan::ScannedExtension {
            id: "test.extra".into(), location: dir.join("test-extra"),
            description: json!({"contributes":{"languages":[{"id":"kotlin","extensions":[".txt"]}]}}).into(),
        };
        wb.set_running_extensions(vec![grammar], cx);
        assert_eq!(wb.languages.comments("plaintext").line, Some("#!"));
        assert_eq!(wb.editors.active().unwrap().document().language_id, "kotlin");
        let user = wb.extensions_viewlet.user.as_ref().unwrap();
        let mut request = Request { start: wb.extension_host_starts, language: "kotlin".into(), server: "fwcd.kotlin", profile: user.extensions_file.clone(), permit: Arc::downgrade(&wb.language_servers.permit) };
        assert_eq!(wb.server_download(&request).unwrap().ids, ["fwcd.kotlin"]);
        request.start += 1;
        assert!(wb.server_download(&request).is_none());
        request.start -= 1;
        wb.extensions_viewlet.disabled_in_env.push("fwcd.kotlin".into());
        assert!(wb.server_download(&request).is_none());
        wb.extensions_viewlet.disabled_in_env.clear();
        wb.language_features.register(DEFINITION.register, vec![json!(10), json!("kotlin")]);
        assert!(wb.server_download(&request).is_none());
        wb.ensure_language_server(cx);
    });
    let mut activations = 0;
    let mut known = false;
    for message in host.try_iter() {
        if message.method == "$acceptLanguageIds" {
            known = message.args[0].as_array().unwrap().contains(&json!("kotlin"));
        }
        if message.method == "$activateByEvent" {
            if message.args[0] == "onLanguage:kotlin" {
                assert!(known, "the host must know the new language before its client starts");
                activations += 1;
            }
            let _ = message.reply.unwrap().send(Ok(Value::Null));
        }
    }
    assert_eq!(activations, 1);
    cx.run_until_parked();
    assert!(host.try_iter().all(|message| message.extensions.is_none()));
    wb.update(cx, |wb, _| {
        wb.language_features.unregister(10);
        assert_eq!(wb.new_server_language(wb.editors.active().unwrap()).as_deref(), Some("kotlin"));
    });
    std::fs::remove_dir_all(dir).unwrap();
}

#[gpui::test]
fn a_diff_uses_its_file_language_and_stopping_the_host_revokes_installation(cx: &mut TestAppContext) {
    let (wb, cx, _host, dir) = open(cx, "rust-diff-server", "");
    let original = dir.join("original.rs");
    let modified = dir.join("modified.rs");
    std::fs::write(&original, "fn main() {}").unwrap();
    std::fs::write(&modified, "fn main() { run() }").unwrap();
    wb.update_in(cx, |wb, window, cx| {
        wb.language_features.unregister(7);
        wb.stores = product_gallery(GALLERY, &crate::VERSION);
        wb.extensions_viewlet.user = Some(UserExtensions::new(dir.join("extensions"), &crate::VERSION));
        let grammar = exthost::scan::scan_extension(&Path::new(env!("VSCODE_SRC")).join("extensions/rust"), true).unwrap();
        wb.languages = crate::languages::Languages::new(&[grammar]);
        wb.host.started = true;
        drop(wb.execute_command("_workbench.diff", vec![exthost::scan::file_uri(&original), exthost::scan::file_uri(&modified)], window, cx));
    });
    cx.run_until_parked();
    wb.update_in(cx, |wb, window, cx| {
        let request = Request {
            start: wb.extension_host_starts, language: "rust".into(), server: RUST,
            profile: wb.extensions_viewlet.user.as_ref().unwrap().extensions_file.clone(), permit: Arc::downgrade(&wb.language_servers.permit),
        };
        assert!(matches!(wb.language_servers.states.get("rust"), Some(State::Activating)));
        assert_eq!(wb.server_download(&request).unwrap().ids, [RUST]);
        wb.stop_extension_host(window, cx);
        assert_eq!(request.permit.strong_count(), 0);
        assert!(wb.server_download(&request).is_none());
    });
    std::fs::remove_dir_all(dir).unwrap();
}

#[gpui::test]
fn dependencies_are_approved_and_removing_a_server_prevents_reinstalls(cx: &mut TestAppContext) {
    let (wb, cx, _host, dir) = open(cx, "csharp-server", "");
    wb.update(cx, |wb, cx| {
        let user = UserExtensions::new(dir.join("extensions"), &crate::VERSION);
        let request = Request { start: wb.extension_host_starts, language: "csharp".into(), server: "muhammad-sammy.csharp", profile: user.extensions_file.clone(), permit: Arc::downgrade(&wb.language_servers.permit) };
        let grammar = exthost::scan::scan_extension(&Path::new(env!("VSCODE_SRC")).join("extensions/csharp"), true).unwrap();
        wb.languages = crate::languages::Languages::new(&[grammar]);
        wb.set_active_language("csharp", cx);
        wb.extensions_viewlet.user = Some(user);
        wb.host.started = true;
        wb.stores = product_gallery(GALLERY, &crate::VERSION);
        wb.language_features.unregister(7);
        let dependency = "ms-dotnettools.vscode-dotnet-runtime";
        assert_eq!(wb.server_download(&request).unwrap().ids, [dependency, request.server]);
        wb.extensions_viewlet.disabled_in_env.push(dependency.into());
        assert!(wb.server_download(&request).is_none());
        wb.extensions_viewlet.disabled_in_env.clear();
        wb.skip_removed_language_server(request.server);
        assert!(wb.server_download(&request).is_none());
    });
    std::fs::remove_dir_all(dir).unwrap();
}

/// Use an empty profile and a real extension host. The second method with the same name
/// makes a successful jump impossible to explain by a text match alone.
#[gpui::test]
#[ignore = "needs a built extension host, Bun, Cargo and network access to Open VSX"]
fn live_rust_install_on_first_open(cx: &mut TestAppContext) {
    use crate::commands::Outcome;
    use crate::editor::Position;
    use crate::extension_host_start::{HostLaunch, HostProcess};
    use exthost::scan::{file_uri, scan_extension};

    cx.executor().allow_parking();
    let (wb, cx, _stub, dir) = open(cx, "live-rust-first-open", "");
    let source = dir.join("src/main.rs");
    let target = dir.join("src/window.rs");
    std::fs::create_dir_all(dir.join("src")).unwrap();
    std::fs::write(dir.join("Cargo.toml"), "[package]\nname = \"navigation\"\nversion = \"0.1.0\"\nedition = \"2021\"\n").unwrap();
    let call = "    let size = window.viewport_size();";
    std::fs::write(&source, format!("mod window;\nfn main() {{\n    let window = window::Window;\n{call}\n}}\n")).unwrap();
    std::fs::write(&target, "pub struct Window;\nimpl Window {\n    pub fn viewport_size(&self) -> u32 { 1 }\n}\nstruct Other;\nimpl Other { fn viewport_size(&self) {} }\n").unwrap();
    let column = call.find("viewport_size").unwrap() + 3;
    let data = dir.with_extension("profile");
    let profile = UserExtensions::new(data.join("extensions"), &crate::VERSION);
    wb.update_in(cx, |wb, window, cx| {
        *wb.settings.lock().unwrap() = config::service::Settings::load(config::registry::Registry::with_extensions(&[]), data.join("User"), wb.workspace().cloned());
        if let Some(root) = std::env::var_os("VSCODE_GPUI_APP_ROOT") {
            wb.app_root = root.into();
        }
        wb.language_features.unregister(7);
        wb.extensions_viewlet.user = Some(profile.clone_for_profile());
        wb.extensions_viewlet.builtins = vec![
            scan_extension(&Path::new(env!("VSCODE_SRC")).join("extensions/rust"), true).unwrap(),
            scan_extension(&Path::new(env!("VSCODE_SRC")).join("extensions/theme-defaults"), true).unwrap(),
            scan_extension(Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../port/extensions/idea-keymap")), true).unwrap(),
        ];
        wb.stores = wb.configured_stores();
        wb.host_launch = Some(HostLaunch { process: HostProcess::Runtime(exthost::Runtime::Bun), user_data: data.clone() });
        wb.start_extension_hosts(window, cx);
        wb.load_keybindings(crate::keybindings::default_keybindings(&wb.extensions), data.join("User/keybindings.json"));
        wb.open_file(source.clone(), true, window, cx);
        let editor = wb.editors.active_mut().unwrap();
        assert_eq!(editor.document().language_id, "rust");
        editor.move_to(Position::new(3, column), false);
        wb.send_host_changes();
    });
    let deadline = Instant::now() + Duration::from_secs(90);
    let pump = |cx: &mut gpui::VisualTestContext, stage: &str| {
        assert!(Instant::now() < deadline, "timed out waiting for {stage}");
        let tick = Duration::from_millis(20);
        std::thread::sleep(tick);
        cx.executor().advance_clock(tick);
        cx.run_until_parked();
    };
    while !wb.read_with(cx, |wb, _| {
        assert!(!matches!(wb.language_servers.states.get("rust"), Some(State::Failed(_))), "Rust installation failed");
        !wb.language_features.ordered(DEFINITION.register, &Candidate { uri: &file_uri(&source), language: "rust" }).is_empty()
    }) {
        pump(cx, "the installed extension to register its provider");
    }
    assert_eq!(profile.scan().unwrap().iter().map(|e| e.id.to_ascii_lowercase()).collect::<Vec<_>>(), [RUST]);
    // API commands never use the editor's fallback. Wait for rust-analyzer's workspace index.
    loop {
        let outcome = wb.update_in(cx, |wb, window, cx| wb.execute_command("_executeDefinitionProvider", vec![file_uri(&source), json!({"lineNumber":4, "column": column + 1})], window, cx));
        let Outcome::Pending(mut pending) = outcome else { panic!("expected a provider request") };
        let links = loop {
            pump(cx, "the definition response");
            if let Some(value) = pending.try_recv().unwrap() {
                break value.unwrap();
            }
        };
        if let Some([link]) = links.as_array().map(Vec::as_slice)
            && link["uri"]["path"] == file_uri(&target)["path"]
            && crate::references_model::Location::from_dto(link).is_some_and(|location| location.selection().start == (3, 12))
        {
            break;
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    let keys = if cfg!(target_os = "macos") { ["cmd-b", "cmd-[", "cmd-]"] } else { ["ctrl-b", "ctrl-alt-left", "ctrl-alt-right"] };
    for (key, (path, pos)) in keys.into_iter().zip([(&target, Position::new(2, 11)), (&source, Position::new(3, column)), (&target, Position::new(2, 11))]) {
        let pressed = Instant::now();
        cx.simulate_keystrokes(key);
        while !wb.read_with(cx, |wb, _| wb.editors.active().is_some_and(|editor| editor.document().path == *path && editor.selection().head == pos)) {
            wb.read_with(cx, |wb, _| {
                assert!(!wb.references_peek_visible(), "{key} showed multiple matches for Window::viewport_size");
                assert!(pressed.elapsed() < Duration::from_secs(10), "{key} did not move to {path:?} at {pos:?}");
            });
            pump(cx, key);
        }
    }
    let mut stopped = wb.update_in(cx, |wb, window, cx| {
        wb.stop_extension_host(window, cx);
        wb.lifecycle.session_ended.take().unwrap()
    });
    while stopped.try_recv().unwrap().is_none() {
        pump(cx, "the extension host to shut down");
    }
    std::fs::remove_dir_all(dir).unwrap();
    std::fs::remove_dir_all(data).unwrap();
}
