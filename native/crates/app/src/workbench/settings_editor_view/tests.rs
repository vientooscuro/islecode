use serde_json::json;

use super::*;
use std::path::Path;
use std::sync::{Arc, Mutex};

use config::registry::Registry;
use config::service::Settings;
use exthost::scan::scan_extension;
use gpui::{TestAppContext, VisualTestContext};

use crate::host_sync::HostSync;
use crate::languages::Languages;
use crate::theme::load_theme;

fn settings_editor_window(cx: &mut TestAppContext) -> (gpui::Entity<Workbench>, &mut VisualTestContext) {
    let app_root = Path::new(env!("VSCODE_SRC")).to_path_buf();
    let themes = scan_extension(&app_root.join("extensions/theme-defaults"), true).unwrap();
    let theme = load_theme(&[themes], "Dark Modern").unwrap();
    let dir = std::env::temp_dir().join(format!("code-gpui-settings-editor-{}-{}", std::process::id(), crate::test_name()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("User")).unwrap();
    let settings = Arc::new(Mutex::new(Settings::load(Registry::with_extensions(&[]), dir.join("User"), None)));
    let (workbench, cx) = cx.add_window_view(|_, cx| {
        let mut workbench = Workbench::new(theme, app_root.clone(), None, Languages::new(&[]), settings, HostSync::new(std::sync::mpsc::channel().0), cx);
        workbench.load_keybindings(crate::keybindings::default_keybindings(&[]), dir.join("User/keybindings.json"));
        workbench
    });
    workbench.update_in(cx, |workbench, window, cx| drop(workbench.execute_command("workbench.action.openSettings2", Vec::new(), window, cx)));
    cx.run_until_parked();
    (workbench, cx)
}

#[gpui::test]
fn color_theme_dropdowns_select_the_glass_defaults_and_keep_an_explicit_light_theme(cx: &mut TestAppContext) {
    use crate::workbench::islands::tests::{Folder, run, window};

    let folder = Folder::new("settings-color-themes");
    let (workbench, cx) = window(&folder, "islands", cx);
    run(&workbench, "workbench.action.openSettings2", cx);
    workbench.update_in(cx, |workbench, window, cx| {
        let assert_selected = |workbench: &Workbench, key: &str, expected: &str| {
            let model = &workbench.settings_editor.model;
            let index = model.index_of(key).unwrap();
            let options = model.settings[index].enum_values.as_ref().unwrap();
            assert_eq!(options[workbench.selected_enum_option(index)], expected, "{key}");
        };
        let light = "workbench.preferredLightColorTheme";
        assert_selected(workbench, "workbench.colorTheme", "IsleCode Glass");
        assert_selected(workbench, "workbench.preferredDarkColorTheme", "IsleCode Glass");
        assert_selected(workbench, light, "IsleCode Glass Light");

        let model = &workbench.settings_editor.model;
        let index = model.index_of(light).unwrap();
        let options = model.settings[index].enum_values.as_ref().unwrap();
        let islands = options.iter().position(|option| option == "Islands Light").unwrap();
        workbench.select_enum_option(index, islands, window, cx);
        assert_selected(workbench, light, "Islands Light");
    });
}

/// terminalActions.ts `ConfigureTerminalSettings` forces the UI even with the JSON editor preference.
#[gpui::test]
fn configure_terminal_settings_opens_the_filtered_ui_with_the_json_preference(cx: &mut TestAppContext) {
    let (workbench, cx) = settings_editor_window(cx);
    workbench.update_in(cx, |workbench, window, cx| {
        workbench.close_modal_editor(window, cx);
        workbench.update_user_setting("workbench.settings.editor", json!("json"));
        drop(workbench.execute_command("workbench.action.terminal.openSettings", Vec::new(), window, cx));
        assert!(workbench.settings_editor.open);
        assert_eq!(workbench.settings_editor.search.value, "@feature:terminal");
    });
}

/// listView.ts measures a dynamic row with `offsetHeight`: the next row starts a whole pixel count below.
#[gpui::test]
fn rows_advance_by_their_rounded_heights(cx: &mut TestAppContext) {
    let (_workbench, cx) = settings_editor_window(cx);
    let [first, second] = ["setting-item-1", "setting-item-2"].map(|name| cx.debug_bounds(name).unwrap());
    assert_eq!(second.origin.y - first.origin.y, first.size.height.round());
}

/// The search box is a code editor with simpleEditorOptions.ts's `cursorBlinking`: "solid" keeps its caret through the
/// off half of the blink, where a native input's caret hides.
#[gpui::test]
fn a_solid_cursor_blinking_keeps_the_search_caret(cx: &mut TestAppContext) {
    let (workbench, cx) = settings_editor_window(cx);
    let carets = workbench.update(cx, |workbench, _| {
        workbench.update_user_setting("editor.cursorBlinking", json!("solid"));
        let off_phase = std::time::Duration::from_millis(600);
        (workbench.input_caret_on(InputId::SettingsSearch, off_phase), workbench.input_caret_on(InputId::Find, off_phase))
    });
    assert_eq!(carets, (true, false));
}

#[gpui::test]
fn typed_at_opens_the_search_suggestions_and_enter_inserts_the_selected_one(cx: &mut TestAppContext) {
    let (workbench, cx) = settings_editor_window(cx);
    let search = |workbench: &gpui::Entity<Workbench>, cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.settings_editor.search.value.clone());
    let suggest_open = |workbench: &gpui::Entity<Workbench>, cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.settings_editor.suggest.is_some());
    cx.simulate_input("font ");
    assert!(!suggest_open(&workbench, cx));
    cx.simulate_input("@");
    assert_eq!(search(&workbench, cx), "font @");
    assert!(suggest_open(&workbench, cx));
    cx.simulate_keystrokes("down enter");
    assert_eq!(search(&workbench, cx), "font @feature:chat ");
    assert!(!suggest_open(&workbench, cx), "accepting does not reopen the widget");

    for char in ["@", "x", "y", "z"] {
        cx.simulate_input(char);
    }
    assert!(!suggest_open(&workbench, cx), "no suggestion matches the word");
    cx.simulate_keystrokes("backspace backspace backspace");
    assert!(!suggest_open(&workbench, cx), "deleting back to the trigger does not reopen it");
    cx.simulate_input(":");
    assert!(suggest_open(&workbench, cx));
    cx.simulate_keystrokes("escape");
    assert!(!suggest_open(&workbench, cx));
    assert_eq!(search(&workbench, cx), "font @feature:chat @:", "escape closes the widget before it clears the search");
}

/// settingsWidgets.ts rows use `setupDelayedHover`: Cmd+K Cmd+I on the focused row shows its hover focused, without
/// trapFocus, so Tab hides it and Escape leaves the focus nowhere. The command runs directly: modalEditorPart.ts
/// keeps its key from a modal editor unless `workbench.editor.useModal` is `all`.
#[gpui::test]
fn show_hover_on_a_focused_list_row_shows_its_delayed_hover(cx: &mut TestAppContext) {
    let (workbench, cx) = settings_editor_window(cx);
    cx.simulate_input("files.exclude");
    cx.executor().advance_clock(SEARCH_DELAY);
    cx.run_until_parked();
    workbench.update_in(cx, |workbench, window, cx| {
        let index = workbench.settings_editor.model.settings.iter().position(|setting| setting.key == "files.exclude").expect("the setting");
        workbench.focus_list_widget(index, window, cx);
    });
    cx.run_until_parked();
    let state = |cx: &mut VisualTestContext| workbench.update_in(cx, |workbench, window, _| (workbench.hovers.shown_text().map(str::to_owned), workbench.workbench_hover_focus.is_focused(window)));
    let show_hover = |cx: &mut VisualTestContext| workbench.update_in(cx, |workbench, window, cx| drop(workbench.execute_command("workbench.action.showHover", Vec::new(), window, cx)));
    show_hover(cx);
    assert_eq!(state(cx), (Some("Exclude files matching `**/.git`".to_owned()), true));
    cx.simulate_keystrokes("tab");
    assert_eq!(state(cx), (None, false), "no trapFocus: Tab hides the hover");
    workbench.update_in(cx, |workbench, window, cx| window.focus(&workbench.settings_editor.list.focus.clone(), cx));
    show_hover(cx);
    cx.simulate_keystrokes("escape");
    assert_eq!(state(cx), (None, false));
    assert!(workbench.update_in(cx, |_, window, cx| window.focused(cx).is_none()), "no lastFocusedElementBeforeOpen without trapFocus");
}

/// selectBoxCustom.ts `onPointerUp` on an option of the open list: the click selects it, applies the value and closes
/// the list; the setting rows under the list do not take the mouse-down.
#[gpui::test]
fn clicking_an_enum_option_applies_it_and_closes_the_list(cx: &mut TestAppContext) {
    let (workbench, cx) = settings_editor_window(cx);
    cx.simulate_input("cursorStyle");
    cx.executor().advance_clock(SEARCH_DELAY);
    cx.run_until_parked();
    let select = cx.debug_bounds("setting-enum-editor.cursorStyle").expect("the select box");
    cx.simulate_click(select.center(), gpui::Modifiers::none());
    let block = cx.debug_bounds("setting-enum-option-block").expect("the open list's Block option");
    cx.simulate_click(block.center(), gpui::Modifiers::none());
    let (value, dropdown) = workbench.read_with(cx, |workbench, _| {
        let editor = &workbench.settings_editor;
        let index = editor.model.index_of("editor.cursorStyle").expect("the setting");
        (editor.inspections[index].value.clone(), editor.dropdown)
    });
    assert_eq!((value, dropdown), (json!("block"), None));
}

/// selectBoxCustom.ts `selectList.onMouseOver` focuses the option under the mouse; the open list covers the rows
/// below it, which do not take the hover.
#[gpui::test]
fn hovering_an_enum_option_highlights_it_and_not_the_rows_below(cx: &mut TestAppContext) {
    let (workbench, cx) = settings_editor_window(cx);
    cx.simulate_input("cursorStyle");
    cx.executor().advance_clock(SEARCH_DELAY);
    cx.run_until_parked();
    let select = cx.debug_bounds("setting-enum-editor.cursorStyle").expect("the select box");
    cx.simulate_click(select.center(), gpui::Modifiers::none());
    let last = cx.debug_bounds("setting-enum-option-underline-thin").expect("the open list's last option");
    cx.simulate_mouse_move(last.center(), None, gpui::Modifiers::none());
    let (dropdown, hovered, index) = workbench.read_with(cx, |workbench, _| {
        let editor = &workbench.settings_editor;
        (editor.dropdown, editor.hovered, editor.model.index_of("editor.cursorStyle").expect("the setting"))
    });
    assert_eq!(dropdown, Some(5), "the hovered option is the highlighted one");
    assert!(hovered.is_none_or(|hovered| hovered == index), "no row under the list is hovered, got {hovered:?}");
}

/// settingsTree.ts `selectBox.setEnabled(!hasPolicyValue)`: Focus Setting Control and Space leave a policy setting's
/// select closed; the policy indicator's hover action "View policy settings" puts `@hasPolicy` before the query.
#[gpui::test]
fn a_policy_setting_disables_its_select_and_its_hover_applies_the_policy_filter(cx: &mut TestAppContext) {
    let (workbench, cx) = settings_editor_window(cx);
    workbench.update(cx, |workbench, cx| {
        let before = workbench.model_creation_options();
        let change = workbench.settings.lock().unwrap().set_policy_values([("UpdateMode".to_string(), json!("none"))].into());
        workbench.configuration_changed(&change, before, cx);
    });
    cx.simulate_input("update.mode");
    cx.executor().advance_clock(SEARCH_DELAY);
    cx.run_until_parked();
    workbench.update_in(cx, |workbench, window, cx| {
        let editor = &workbench.settings_editor;
        let index = editor.model.settings.iter().position(|setting| setting.key == "update.mode").expect("the setting");
        let row = editor.rows.iter().position(|row| matches!(row, Row::Setting(setting, _) if *setting == index));
        workbench.focus_settings_tree(row, window, cx);
        workbench.focus_setting_control(window, cx);
        let space = gpui::KeyDownEvent { keystroke: gpui::Keystroke::parse("space").unwrap(), is_held: false, prefer_character_input: false };
        workbench.setting_control_key(&space, window, cx);
    });
    assert_eq!(workbench.read_with(cx, |workbench, _| workbench.settings_editor.dropdown), None, "a disabled select stays closed");
    let indicator = cx.debug_bounds("setting-policy-update.mode").expect("the policy indicator");
    cx.simulate_mouse_move(indicator.center(), None, gpui::Modifiers::none());
    cx.executor().advance_clock(Duration::from_millis(1500));
    cx.run_until_parked();
    let shown = workbench.read_with(cx, |workbench, _| workbench.hovers.shown_text().map(str::to_owned));
    assert_eq!(shown.as_deref(), Some("This setting is managed by your organization and its actual value cannot be changed."));
    let action = cx.debug_bounds("hover-policy-action").expect("the hover's action");
    cx.simulate_mouse_move(action.center(), None, gpui::Modifiers::none());
    cx.simulate_click(action.center(), gpui::Modifiers::none());
    cx.executor().advance_clock(SEARCH_DELAY);
    cx.run_until_parked();
    assert_eq!(workbench.read_with(cx, |workbench, _| workbench.settings_editor.search.value.clone()), "@hasPolicy update.mode");
}

#[test]
fn filter_toggles_add_and_remove_their_word() {
    assert_eq!(apply_filter_action("", "modifiedSettingsSearch"), "@modified");
    assert_eq!(apply_filter_action("editor", "modifiedSettingsSearch"), "editor @modified");
    assert_eq!(apply_filter_action("editor @modified", "modifiedSettingsSearch"), "editor");
    assert_eq!(apply_filter_action("editor ", "extSettingsSearch"), "editor @ext:");
}

#[test]
fn stable_preview_and_experimental_exclude_each_other() {
    assert_eq!(apply_filter_action("font @tag:preview", "stableSettingsSearch"), "font @stable");
    assert_eq!(apply_filter_action("@stable", "experimentalSettingsSearch"), "@tag:experimental");
}

#[test]
fn filter_menu_checks_the_toggles_in_the_query() {
    let checked: Vec<String> = filter_menu_actions("@modified @tag:advanced")
        .into_iter()
        .filter_map(|action| match action {
            MenuAction::Command { id, checked: true, .. } => Some(id),
            _ => None,
        })
        .collect();
    assert_eq!(checked, ["modifiedSettingsSearch", "advancedSettingsSearch"]);
}

#[test]
fn typed_values_are_validated_by_the_schema_before_they_parse() {
    let integer = json!({ "type": "integer", "minimum": 1 });
    assert_eq!(parse_typed_value(&integer, ValueType::Integer, " 12 "), Ok(json!(12)));
    assert_eq!(parse_typed_value(&integer, ValueType::Integer, "1.5"), Err("Value must be an integer.".to_string()));
    assert_eq!(parse_typed_value(&integer, ValueType::Integer, "0"), Err("Value must be greater than or equal to 1.".to_string()));
    assert_eq!(parse_typed_value(&json!({ "type": "number" }), ValueType::Number, "1.5"), Ok(json!(1.5)));
    assert_eq!(parse_typed_value(&json!({ "type": ["number", "null"] }), ValueType::NullableNumber, ""), Ok(json!(null)));
    assert_eq!(parse_typed_value(&json!({ "type": "string" }), ValueType::String, " a "), Ok(json!(" a ")));
    assert_eq!(parse_typed_value(&json!({ "type": "string", "maxLength": 1 }), ValueType::String, "ab"), Err("Value must be 1 or fewer characters long.".to_string()));
}

#[test]
fn setting_as_json_indents_by_two_spaces() {
    assert_eq!(setting_as_json("editor.fontSize", &json!(14)), "\"editor.fontSize\": 14");
    assert_eq!(setting_as_json("files.exclude", &json!({ "**/.git": true })), "\"files.exclude\": {\n  \"**/.git\": true\n}");
}

#[gpui::test]
fn dragging_the_toc_sash_resizes_the_toc_and_stores_its_width(cx: &mut TestAppContext) {
    use gpui::{Modifiers, MouseButton, MouseDownEvent, MouseUpEvent, point, px};
    let (workbench, cx) = settings_editor_window(cx);
    let stored = |workbench: &gpui::Entity<Workbench>, cx: &mut VisualTestContext| {
        workbench.read_with(cx, |workbench, _| workbench.profile_storage.lock().unwrap().get(SPLIT_VIEW_WIDTH_KEY).map(|raw| raw.to_string()))
    };
    let toc_width = |workbench: &gpui::Entity<Workbench>, cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.settings_editor.split.as_ref().unwrap().sizes()[0]);
    assert_eq!(toc_width(&workbench, cx), TOC_RESET_WIDTH);
    assert_eq!(stored(&workbench, cx), None);

    let sash = cx.debug_bounds("settings-sash").unwrap().center();
    cx.simulate_mouse_down(sash, MouseButton::Left, Modifiers::none());
    cx.simulate_mouse_move(sash + point(px(60.), px(0.)), MouseButton::Left, Modifiers::none());
    cx.simulate_mouse_up(sash + point(px(60.), px(0.)), MouseButton::Left, Modifiers::none());
    assert_eq!(toc_width(&workbench, cx), TOC_RESET_WIDTH + 60.);
    assert_eq!(stored(&workbench, cx).as_deref(), Some("260"));

    let sash = cx.debug_bounds("settings-sash").unwrap().center();
    cx.simulate_event(MouseDownEvent { button: MouseButton::Left, position: sash, modifiers: Modifiers::none(), click_count: 2, first_mouse: false });
    cx.simulate_event(MouseUpEvent { button: MouseButton::Left, position: sash, modifiers: Modifiers::none(), click_count: 2 });
    assert_eq!(toc_width(&workbench, cx), TOC_RESET_WIDTH, "a double click resets the TOC width");
    assert_eq!(stored(&workbench, cx).as_deref(), Some("200"));

    workbench.update_in(cx, |workbench, window, cx| {
        workbench.profile_storage.lock().unwrap().set(SPLIT_VIEW_WIDTH_KEY, "150".to_string());
        drop(workbench.execute_command("workbench.action.closeModalEditor", Vec::new(), window, cx));
    });
    cx.run_until_parked();
    workbench.update_in(cx, |workbench, window, cx| {
        drop(workbench.execute_command("workbench.action.openSettings2", Vec::new(), window, cx));
    });
    cx.run_until_parked();
    assert_eq!(toc_width(&workbench, cx), 150., "reopening starts at the stored width");
}

/// Clicking a text setting's input box focuses the box directly without the parent row's mouse-down stealing focus
/// back to the settings tree (rscode#495).
#[gpui::test]
fn clicking_a_text_setting_input_focuses_it_and_writes_typed_text(cx: &mut TestAppContext) {
    let (workbench, cx) = settings_editor_window(cx);
    cx.simulate_input("editor.fontFamily");
    cx.executor().advance_clock(SEARCH_DELAY);
    cx.run_until_parked();

    let input = cx.debug_bounds("setting-text-editor.fontFamily").expect("the fontFamily text input");
    cx.simulate_click(input.center(), gpui::Modifiers::none());
    let editing_and_focused = workbench.update_in(cx, |workbench, window, _| {
        (workbench.settings_editor.value.is_some(), workbench.settings_editor.value_focus.is_focused(window))
    });
    assert_eq!(editing_and_focused, (true, true), "clicking the text box enters edit mode and keeps focus");

    cx.simulate_input("JetBrains Mono");
    cx.executor().advance_clock(SLOW_UPDATE_DELAY);
    cx.run_until_parked();
    let written = workbench.read_with(cx, |workbench, _| workbench.settings.lock().unwrap().get_value(Some("editor.fontFamily"), &Default::default()));
    assert_eq!(written, Some(json!("JetBrains Mono")));

    // Clicking inside the already-active text box keeps it focused instead of bouncing focus back to the tree.
    cx.simulate_click(input.center(), gpui::Modifiers::none());
    assert!(workbench.update_in(cx, |workbench, window, _| workbench.settings_editor.value_focus.is_focused(window)));
}

#[test]
fn translated_filter_preserves_query_and_copied_setting_json() {
    let _pack = crate::nls::test_pack::set(serde_json::json!({
        "vs/workbench/contrib/preferences/browser/settingsSearchMenu": { "modifiedSettingsSearch": "Zmienione" }
    }));
    let actions = super::filter_menu_actions("@modified");
    let crate::menus::MenuAction::Command { id, title, checked, .. } = &actions[0] else { panic!() };
    assert_eq!(title, "Zmienione");
    assert!(*checked);
    assert_eq!(super::apply_filter_action("font", id), "font @modified");
    assert_eq!(super::setting_as_json("editor.fontFamily", &serde_json::json!("Modified")), r#""editor.fontFamily": "Modified""#);
}

#[test]
fn translated_layout_scope_preserves_the_language_name() {
    let _pack = crate::nls::test_pack::set(json!({
        "vs/workbench/contrib/preferences/browser/settingsEditorSettingIndicators": { "layout": "Układ" }
    }));
    assert_eq!(scope_label("layout"), "Układ");
    assert_eq!(scope_label("layout:Rust"), "Rust > Układ");
    assert_eq!(scope_label("workspace"), "Workspace");
}

/// The settings of named layouts in a map, as the application storage holds them.
#[derive(Default)]
struct LayoutStore(Mutex<std::collections::HashMap<String, String>>);

impl config::service::layout::LayoutSettingsStore for LayoutStore {
    fn get_settings(&self, layout_id: &str) -> Option<String> {
        Some(self.0.lock().unwrap().get(layout_id).cloned().unwrap_or_else(|| "{}".into()))
    }

    fn set_settings(&self, layout_id: &str, content: &str) -> Result<(), String> {
        self.0.lock().unwrap().insert(layout_id.into(), content.into());
        Ok(())
    }
}

fn set_active_layout(workbench: &gpui::Entity<Workbench>, layout: Option<&str>, cx: &mut VisualTestContext) {
    workbench.update(cx, |workbench, cx| {
        let layout = layout.map(|name| config::service::layout::LayoutSettings { id: name.to_lowercase(), name: name.into() });
        drop(workbench.settings.lock().unwrap().set_layout_settings(layout));
        workbench.settings_editor_configuration_changed(cx);
    });
}

/// settingsEditor2.test.ts and settingsTreeModels.test.ts of #352790: the Layout tab shows while a named layout is
/// active, lists the settings a layout can define, writes a value equal to the default into the layout, labels the
/// layout's value of another tab's setting as Layout, and gives way to the User tab once no layout is active.
#[gpui::test]
fn the_layout_tab_shows_and_writes_the_settings_of_the_active_named_layout(cx: &mut TestAppContext) {
    let (workbench, cx) = settings_editor_window(cx);
    let store = Arc::new(LayoutStore::default());
    workbench.update(cx, |workbench, _| workbench.settings.lock().unwrap().set_layout_settings_store(store.clone()));
    let tab = |workbench: &gpui::Entity<Workbench>, cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| (workbench.active_layout_settings_id(), workbench.settings_editor.target));
    let without_layout = tab(&workbench, cx);
    set_active_layout(&workbench, Some("Debug"), cx);
    workbench.update(cx, |workbench, cx| workbench.set_settings_target(Target::Layout, None, cx));
    let overridable = workbench.read_with(cx, |workbench, _| {
        let editor = &workbench.settings_editor;
        let model = &editor.model;
        assert_eq!(editor.category.as_deref(), Some(editor.toc[0].id.as_str()));
        assert_eq!(editor.toc[0].label, "Workbench");
        assert!(editor.rows.iter().any(|row| matches!(row, Row::Setting(index, _) if model.settings[*index].key == "workbench.statusBar.visible")));
        let mut keys: Vec<String> = model.settings.iter().filter(|setting| crate::settings_editor::matches_scope(setting, Target::Layout)).map(|setting| setting.key.clone()).collect();
        keys.sort();
        keys
    });
    workbench.update(cx, |workbench, cx| {
        let index = workbench.settings_editor.model.index_of("workbench.statusBar.visible").expect("the setting");
        workbench.write_setting(index, Some(json!(true)), false, cx);
    });
    let written: serde_json::Value = serde_json::from_str(&store.0.lock().unwrap()["debug"]).unwrap();
    let in_user_tab = workbench.update(cx, |workbench, cx| {
        workbench.set_settings_target(Target::UserLocal, None, cx);
        let editor = &workbench.settings_editor;
        let index = editor.model.index_of("workbench.statusBar.visible").expect("the setting");
        editor.inspections[index].overridden_scopes.clone()
    });
    workbench.update(cx, |workbench, cx| workbench.set_settings_target(Target::Layout, None, cx));
    set_active_layout(&workbench, None, cx);
    let after_layout = tab(&workbench, cx);

    assert_eq!(without_layout, (None, Target::UserLocal));
    assert_eq!(
        overridable,
        [
            "breadcrumbs.enabled",
            "terminal.integrated.defaultLocation",
            "window.customTitleBarVisibility",
            "window.density.layout",
            "workbench.activityBar.location",
            "workbench.editor.editorActionsLocation",
            "workbench.editor.showTabs",
            "workbench.sideBar.location",
            "workbench.statusBar.visible",
        ]
    );
    assert_eq!(written, json!({ "workbench.statusBar.visible": true }), "a layout keeps a value equal to the default");
    assert_eq!(in_user_tab.iter().map(|scope| scope_label(scope)).collect::<Vec<_>>(), ["Layout"]);
    assert_eq!(after_layout, (None, Target::UserLocal));
}

/// preferencesService.ts openLayoutSettings and layoutSettingsFileSystemProvider.ts.
/// Saving an open document after a switch still addresses its original layout.
#[gpui::test]
fn layout_settings_json_saves_and_reverts_the_original_resource(cx: &mut TestAppContext) {
    use config::service::layout::LAYOUT_SETTINGS_SCHEME as SCHEME;
    let (workbench, cx) = settings_editor_window(cx);
    let store = Arc::new(LayoutStore::default());
    workbench.update(cx, |workbench, _| workbench.settings.lock().unwrap().set_layout_settings_store(store.clone()));
    set_active_layout(&workbench, Some("Debug"), cx);
    let path = Path::new("/debug/settings.json");
    let content = "{\n  // keep me\n  \"workbench.statusBar.visible\": false,\n  \"editor.fontSize\": 83,\n}";
    workbench.update_in(cx, |workbench, window, cx| {
        workbench.set_settings_target(Target::Layout, None, cx);
        drop(workbench.execute_command(super::super::preferences::OPEN_LAYOUT_SETTINGS, vec![json!({"revealSetting":{"key":"workbench.statusBar.visible","edit":true}})], window, cx));
        let editor = workbench.editors.model(SCHEME, path).unwrap();
        assert_eq!(editor.document().language_id, "jsonc");
        assert!(editor.document().lines.join("\n").contains("workbench.statusBar.visible"));
        workbench.update_model(SCHEME, path, content, false, cx);
        drop(workbench.save_model(SCHEME.into(), path.into(), super::super::auto_save::SaveReason::Explicit, cx));
        assert_eq!(workbench.setting("workbench.statusBar.visible"), false);
        assert_ne!(workbench.setting("editor.fontSize"), 83);
        assert_eq!(store.0.lock().unwrap()["debug"], content);
        workbench.update_model(SCHEME, path, "{}", false, cx);
        workbench.revert_text_file(SCHEME, path, cx).unwrap();
        assert_eq!(workbench.editors.model(SCHEME, path).unwrap().document().lines.join("\n"), content);
    });
    set_active_layout(&workbench, Some("Review"), cx);
    workbench.update(cx, |workbench, cx| {
        workbench.update_model(SCHEME, path, "{}", false, cx);
        drop(workbench.save_model(SCHEME.into(), path.into(), super::super::auto_save::SaveReason::Explicit, cx));
        assert!(!workbench.editors.model(SCHEME, path).unwrap().is_dirty());
        let layouts = store.0.lock().unwrap();
        assert_eq!(layouts["debug"], "{}");
        assert!(!layouts.contains_key("review"));
    });
}

#[gpui::test]
fn layout_settings_ui_saves_valid_pending_json_before_editing_and_preserves_invalid_text(cx: &mut TestAppContext) {
    use config::service::layout::LAYOUT_SETTINGS_SCHEME as SCHEME;
    let (workbench, cx) = settings_editor_window(cx);
    let store = Arc::new(LayoutStore::default());
    workbench.update(cx, |workbench, _| workbench.settings.lock().unwrap().set_layout_settings_store(store.clone()));
    set_active_layout(&workbench, Some("Debug"), cx);
    let path = Path::new("/debug/settings.json");
    workbench.update_in(cx, |workbench, window, cx| {
        workbench.set_settings_target(Target::Layout, None, cx);
        drop(workbench.execute_command(super::super::preferences::OPEN_LAYOUT_SETTINGS, Vec::new(), window, cx));
        let index = workbench.settings_editor.model.index_of("workbench.statusBar.visible").unwrap();
        workbench.update_model(SCHEME, path, "{ invalid }", false, cx);
        workbench.write_setting(index, Some(json!(false)), false, cx);
        assert!(workbench.editors.model(SCHEME, path).unwrap().is_dirty());
        assert!(!store.0.lock().unwrap().contains_key("debug"));
        workbench.update_model(SCHEME, path, r#"{"breadcrumbs.enabled":false}"#, false, cx);
        workbench.write_setting(index, Some(json!(false)), false, cx);
    });
    cx.run_until_parked();
    let written: serde_json::Value = serde_json::from_str(&store.0.lock().unwrap()["debug"]).unwrap();
    assert_eq!(written, json!({ "workbench.statusBar.visible": false, "breadcrumbs.enabled": false }));
}

/// configurationEditing.test.ts: an error action opens the layout whose file
/// needs repair even if another layout is active when the user clicks it.
#[gpui::test]
fn layout_settings_error_action_follows_the_original_layout(cx: &mut TestAppContext) {
    let (workbench, cx) = settings_editor_window(cx);
    let store = Arc::new(LayoutStore::default());
    store.0.lock().unwrap().insert("debug".into(), "{ invalid }".into());
    workbench.update(cx, |workbench, _| workbench.settings.lock().unwrap().set_layout_settings_store(store.clone()));
    set_active_layout(&workbench, Some("Debug"), cx);
    let key = workbench.update(cx, |workbench, cx| {
        workbench.set_settings_target(Target::Layout, None, cx);
        let index = workbench.settings_editor.model.index_of("workbench.statusBar.visible").unwrap();
        workbench.write_setting(index, Some(json!(false)), false, cx);
        let notification = &workbench.notifications.model.items[0];
        assert_eq!(notification.primary[0].label, "Open Settings");
        notification.key
    });
    set_active_layout(&workbench, Some("Review"), cx);
    workbench.update_in(cx, |workbench, window, cx| {
        workbench.run_notification_action(key, 0, window, cx);
        let editor = workbench.editors.model("vscode-layout-settings", Path::new("/debug/settings.json")).unwrap();
        assert_eq!(editor.document().lines.join("\n"), "{ invalid }");
        assert!(workbench.editors.model("vscode-layout-settings", Path::new("/review/settings.json")).is_none());
    });
}

/// preferencesService.ts `switchToNamedLayoutFirst`: no named layout active, no layout settings to open.
#[gpui::test]
fn opening_layout_settings_without_a_layout_follows_the_language_pack(cx: &mut TestAppContext) {
    let (workbench, cx) = settings_editor_window(cx);
    let _pack = crate::nls::test_pack::set(json!({
        "vs/workbench/services/preferences/browser/preferencesService": { "switchToNamedLayoutFirst": "Wechsle zuerst zu einem benannten Layout, um Layout-Einstellungen zu ändern." },
    }));
    workbench.update_in(cx, |workbench, window, cx| {
        drop(workbench.execute_command(super::super::preferences::OPEN_LAYOUT_SETTINGS, Vec::new(), window, cx));
    });
    let messages: Vec<String> = workbench.read_with(cx, |workbench, _| workbench.notifications.model.items.iter().map(|item| item.message.raw.clone()).collect());
    assert_eq!(messages, ["Wechsle zuerst zu einem benannten Layout, um Layout-Einstellungen zu ändern."]);
}

/// preferencesRenderers.ts `layoutNotActive`: a value edited in another layout's settings file is refused.
#[gpui::test]
fn editing_a_setting_of_an_inactive_layout_follows_the_language_pack(cx: &mut TestAppContext) {
    use config::service::layout::LAYOUT_SETTINGS_SCHEME as SCHEME;
    let (workbench, cx) = settings_editor_window(cx);
    let store = Arc::new(LayoutStore::default());
    workbench.update(cx, |workbench, _| workbench.settings.lock().unwrap().set_layout_settings_store(store.clone()));
    set_active_layout(&workbench, Some("Debug"), cx);
    let path = Path::new("/debug/settings.json");
    workbench.update_in(cx, |workbench, window, cx| {
        workbench.set_settings_target(Target::Layout, None, cx);
        drop(workbench.execute_command(super::super::preferences::OPEN_LAYOUT_SETTINGS, vec![json!({"revealSetting":{"key":"workbench.statusBar.visible","edit":true}})], window, cx));
    });
    workbench.update_in(cx, |workbench, window, cx| {
        let model = workbench.editors.model(SCHEME, path).unwrap().model_id;
        // `settings_at_line` takes the 1-based line of the parsed range.
        let line = workbench.editors.model(SCHEME, path).unwrap().document().lines.iter().position(|line| line.contains("workbench.statusBar.visible")).unwrap() + 1;
        workbench.show_edit_setting_menu(model, line, gpui::Point::default(), window, cx);
    });
    set_active_layout(&workbench, Some("Review"), cx);
    let _pack = crate::nls::test_pack::set(json!({
        "vs/workbench/contrib/preferences/browser/preferencesRenderers": { "layoutNotActive": "Das Layout dieser Einstellungsdatei ist nicht aktiv. Wechsle zum Layout, um hier Einstellungen zu ändern." },
    }));
    workbench.update_in(cx, |workbench, window, cx| {
        let index = workbench.editors.editors.iter().position(|editor| editor.document().path == path).expect("the debug settings stay open");
        workbench.editors.activate(index);
        assert_eq!(workbench.editors.active().map(|editor| editor.document().path.clone()), Some(path.to_path_buf()));
        drop(workbench.execute_command("editSetting.value.0", Vec::new(), window, cx));
    });
    let messages: Vec<String> = workbench.read_with(cx, |workbench, _| workbench.notifications.model.items.iter().map(|item| item.message.raw.clone()).collect());
    assert!(messages.contains(&"Das Layout dieser Einstellungsdatei ist nicht aktiv. Wechsle zum Layout, um hier Einstellungen zu ändern.".to_owned()), "{messages:?}");
}

fn islands_settings<'a>(folder: &crate::workbench::islands::tests::Folder, cx: &'a mut TestAppContext) -> (gpui::Entity<Workbench>, &'a mut VisualTestContext) {
    use crate::workbench::islands::tests::{run, window};
    let (workbench, cx) = window(folder, "islands", cx);
    run(&workbench, "workbench.action.openSettings2", cx);
    (workbench, cx)
}

fn category(workbench: &gpui::Entity<Workbench>, cx: &mut VisualTestContext) -> String {
    workbench.read_with(cx, |workbench, _| workbench.settings_editor.category.clone().unwrap_or_default())
}

/// The Islands design shows one category at a time, with Back and Forward through the visited ones.
#[gpui::test]
fn islands_settings_show_a_page_per_category_with_a_history(cx: &mut TestAppContext) {
    use crate::workbench::islands::tests::{Folder, click};
    let folder = Folder::new("settings-pages");
    let (workbench, cx) = islands_settings(&folder, cx);
    let first = category(&workbench, cx);
    assert_eq!(first, "appearance/appearance", "the first page with settings is open from the start");

    click("settings-toc-editor", cx);
    click("settings-toc-editor/font", cx);
    assert_eq!(category(&workbench, cx), "editor/font");
    workbench.read_with(cx, |workbench, _| {
        let editor = &workbench.settings_editor;
        assert!(!editor.rows.is_empty());
        assert!(editor.rows.iter().all(|row| matches!(row, Row::Setting(_, group) if group == "editor/font")), "the page has its category's settings only");
    });

    click("settings-page-back", cx);
    assert_eq!(category(&workbench, cx), "editor");
    click("settings-page-back", cx);
    assert_eq!(category(&workbench, cx), first);
    click("settings-page-forward", cx);
    assert_eq!(category(&workbench, cx), "editor");

    click("settings-toc-editor/font", cx);
    click("settings-crumb-0", cx);
    assert_eq!(category(&workbench, cx), "editor", "the breadcrumb leads to the parent");
}

#[gpui::test]
fn islands_settings_return_to_the_page_after_a_search(cx: &mut TestAppContext) {
    use crate::workbench::islands::tests::{Folder, click};
    let folder = Folder::new("settings-search-page");
    let (workbench, cx) = islands_settings(&folder, cx);
    click("settings-toc-editor", cx);
    click("settings-toc-editor/font", cx);
    for (query, results) in [("font size", true), ("", false)] {
        workbench.update_in(cx, |workbench, window, cx| workbench.set_settings_search(query.to_string(), window, cx));
        cx.executor().advance_clock(std::time::Duration::from_secs(1));
        cx.run_until_parked();
        assert_eq!(workbench.read_with(cx, |workbench, _| workbench.settings_editor.results.is_some()), results, "{query:?}");
    }
    assert_eq!(category(&workbench, cx), "editor/font");
}

/// The search and the categories are in the left card, the page in the right one, both inside the dialog.
#[gpui::test]
fn islands_settings_put_the_search_over_the_categories(cx: &mut TestAppContext) {
    use crate::workbench::islands::tests::{Folder, shown};
    let folder = Folder::new("settings-cards");
    let (_workbench, cx) = islands_settings(&folder, cx);
    let bounds = |selector: &str, cx: &mut VisualTestContext| shown(cx, selector).unwrap_or_else(|| panic!("{selector} shows"));
    let modal = bounds("modal-editor", cx);
    let search = bounds("settings-search", cx);
    let category = bounds("settings-toc-editor", cx);
    let sash = bounds("settings-sash", cx);
    let title = bounds("settings-page-title", cx);
    assert!(modal.left() < search.left() && search.right() < sash.center().x, "{search:?} {sash:?}");
    assert!(search.bottom() < category.top());
    assert!(category.right() < sash.center().x && sash.center().x < title.left());
    assert!(bounds("setting-item-1", cx).right() < modal.right());
}

/// A write redraws the page where it was scrolled to.
#[gpui::test]
fn a_changed_setting_keeps_the_scroll_position(cx: &mut TestAppContext) {
    let (workbench, cx) = settings_editor_window(cx);
    let top = |workbench: &gpui::Entity<Workbench>, cx: &mut VisualTestContext| workbench.read_with(cx, |workbench, _| workbench.settings_editor.tree.logical_scroll_top().item_ix);
    workbench.update(cx, |workbench, cx| {
        workbench.settings_editor.tree.scroll_to(gpui::ListOffset { item_ix: 20, offset_in_item: gpui::px(0.) });
        cx.notify();
    });
    cx.run_until_parked();
    assert_eq!(top(&workbench, cx), 20);
    workbench.update(cx, |workbench, cx| workbench.render_settings(cx));
    cx.run_until_parked();
    assert_eq!(top(&workbench, cx), 20);
}

/// The classic editor hides the categories below `NARROW_TOTAL_WIDTH` and shows every setting; a page would be a dead end.
#[gpui::test]
fn narrow_islands_settings_keep_the_categories(cx: &mut TestAppContext) {
    use crate::workbench::islands::tests::{Folder, click, shown};
    let folder = Folder::new("settings-narrow");
    let (workbench, cx) = islands_settings(&folder, cx);
    cx.simulate_resize(gpui::size(gpui::px(700.), gpui::px(600.)));
    cx.run_until_parked();
    assert!(shown(cx, "settings-sash").is_none());
    click("settings-toc-editor", cx);
    assert_eq!(category(&workbench, cx), "editor");
}

fn effective(workbench: &gpui::Entity<Workbench>, key: &str, language: Option<&str>, cx: &mut VisualTestContext) -> Value {
    workbench.read_with(cx, |workbench, _| {
        let overrides = config::configuration::Overrides { resource: None, override_identifier: language };
        workbench.settings.lock().unwrap().get_value(Some(key), &overrides).unwrap_or_default()
    })
}

fn open_page(workbench: &gpui::Entity<Workbench>, page: &str, cx: &mut VisualTestContext) {
    workbench.update_in(cx, |workbench, window, cx| workbench.open_settings_page(page, window, cx));
    cx.run_until_parked();
    assert_eq!(category(workbench, cx), page);
}

/// The font list filters while it is typed into, and a picked font keeps the fallbacks. Escape leaves the dialog open.
#[gpui::test]
fn a_font_is_picked_from_the_list(cx: &mut TestAppContext) {
    use crate::workbench::islands::tests::{Folder, click, shown};
    let folder = Folder::new("settings-font");
    let (workbench, cx) = islands_settings(&folder, cx);
    open_page(&workbench, "editor/font", cx);
    assert!(shown(cx, "settings-sample").is_some(), "the font has a sample");
    let families = |names: [&'static str; 2]| std::rc::Rc::new(names.map(|name| popup::FontFamily { name: name.into(), monospaced: true }).into_iter().collect::<Vec<_>>());
    workbench.update(cx, |workbench, _| workbench.settings_editor.fonts = Some(families(["Fira Code", "JetBrains Mono"])));

    click("setting-font-editor.fontFamily", cx);
    assert!(shown(cx, "settings-font-Fira Code").is_some() && shown(cx, "settings-font-JetBrains Mono").is_some());
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    assert!(shown(cx, "settings-font-popup").is_none() && shown(cx, "modal-editor").is_some());

    click("setting-font-editor.fontFamily", cx);
    cx.simulate_input("fira");
    cx.run_until_parked();
    assert!(shown(cx, "settings-font-JetBrains Mono").is_none());
    let before = effective(&workbench, "editor.fontFamily", None, cx);
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    let after = effective(&workbench, "editor.fontFamily", None, cx);
    assert_eq!(after, json!(popup::with_primary_font(before.as_str().unwrap(), "Fira Code")));
    assert!(shown(cx, "settings-font-popup").is_none());

    click("setting-reset-editor.fontFamily", cx);
    assert_eq!(effective(&workbench, "editor.fontFamily", None, cx), before);
}

#[gpui::test]
fn a_number_steps_and_a_link_opens_its_page(cx: &mut TestAppContext) {
    use crate::workbench::islands::tests::{Folder, click};
    let folder = Folder::new("settings-steps");
    let (workbench, cx) = islands_settings(&folder, cx);
    open_page(&workbench, "editor/font", cx);
    let size = effective(&workbench, "editor.fontSize", None, cx).as_f64().unwrap();
    click("setting-increase-editor.fontSize", cx);
    click("setting-increase-editor.fontSize", cx);
    click("setting-decrease-editor.fontSize", cx);
    assert_eq!(effective(&workbench, "editor.fontSize", None, cx).as_f64(), Some(size + 1.));

    open_page(&workbench, "editor", cx);
    click("settings-link-editor/diff", cx);
    assert_eq!(category(&workbench, cx), "editor/diff");
}

/// A language's page shows the general value until the language has its own, which goes to its `[language]` block.
#[gpui::test]
fn a_code_style_page_writes_the_language_block(cx: &mut TestAppContext) {
    use crate::workbench::islands::tests::{Folder, click, set, shown};
    let folder = Folder::new("settings-code-style");
    let (workbench, cx) = islands_settings(&folder, cx);
    let java = scan_extension(&Path::new(env!("VSCODE_SRC")).join("extensions/java"), true).unwrap();
    workbench.update(cx, |workbench, _| workbench.languages = Languages::new(&[java]));
    set(&workbench, "editor.tabSize", json!(3), cx);
    let shown_value = |workbench: &gpui::Entity<Workbench>, cx: &mut VisualTestContext| {
        workbench.read_with(cx, |workbench, _| {
            let editor = &workbench.settings_editor;
            let inspection = &editor.inspections[editor.model.index_of("editor.tabSize").unwrap()];
            (inspection.value.clone(), inspection.is_configured)
        })
    };
    open_page(&workbench, "editor/codeStyle/java", cx);
    assert_eq!(shown_value(&workbench, cx), (json!(3), false));
    click("setting-increase-editor.tabSize", cx);
    assert_eq!(shown_value(&workbench, cx), (json!(4), true));
    assert_eq!(effective(&workbench, "editor.tabSize", Some("java"), cx), json!(4));
    assert_eq!(effective(&workbench, "editor.tabSize", None, cx), json!(3));
    click("setting-reset-editor.tabSize", cx);
    assert_eq!(shown_value(&workbench, cx), (json!(3), false));

    open_page(&workbench, "editor/codeStyle", cx);
    assert_eq!(shown_value(&workbench, cx), (json!(3), true), "the general page has no language");
    click("settings-disable-detection", cx);
    assert_eq!(effective(&workbench, "editor.detectIndentation", None, cx), json!(false));
    assert!(shown(cx, "settings-disable-detection").is_none());
}

/// The sample selects an element; its attributes are rules of the current theme, which the reset takes away again.
#[gpui::test]
fn a_color_scheme_page_edits_the_theme(cx: &mut TestAppContext) {
    use crate::workbench::islands::tests::{Folder, click, shown};
    let folder = Folder::new("settings-colors");
    let (workbench, cx) = islands_settings(&folder, cx);
    open_page(&workbench, "editor/colorScheme/language", cx);
    click("color-element-comment", cx);
    let theme = workbench.read_with(cx, |workbench, _| format!("[{}]", workbench.theme.settings_id));
    click("color-field-comment-0", cx);
    assert!(shown(cx, "settings-color-popup").is_some());
    cx.simulate_input("#12ab34");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert!(shown(cx, "settings-color-popup").is_none() && shown(cx, "modal-editor").is_some());
    click("color-bold", cx);
    let tokens = effective(&workbench, "editor.tokenColorCustomizations", None, cx);
    let rule = &tokens[&theme]["textMateRules"][0]["settings"];
    assert_eq!(rule["foreground"], json!("#12AB34"));
    assert!(rule["fontStyle"].as_str().unwrap().contains("bold"));
    assert_eq!(effective(&workbench, "editor.semanticTokenColorCustomizations", None, cx)[&theme]["rules"]["comment"], *rule);
    click("color-reset-token", cx);
    assert_eq!(effective(&workbench, "editor.tokenColorCustomizations", None, cx), json!({}));

    open_page(&workbench, "editor/colorScheme/general", cx);
    click("color-element-caret", cx);
    click("color-field-editorCursor.foreground-0", cx);
    cx.simulate_input("f00");
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    assert_eq!(effective(&workbench, "workbench.colorCustomizations", None, cx)[&theme]["editorCursor.foreground"], json!("#FF0000"));
}
