use config::registry::Registry;
use config::service::Target;
use serde_json::json;

use super::*;
use crate::default_settings::registered_groups;

fn display(key: &str, group: &str) -> (String, String) {
    setting_key_to_display_format(key, group, false)
}

fn pair(category: &str, label: &str) -> (String, String) {
    (category.to_string(), label.to_string())
}

#[test]
fn setting_key_to_display_format_wordifies_the_category_and_label() {
    assert_eq!(display("foo.bar", ""), pair("Foo", "Bar"));
    assert_eq!(display("foo.bar.etc", ""), pair("Foo \u{203A} Bar", "Etc"));
    assert_eq!(display("fooBar.etcSomething", ""), pair("Foo Bar", "Etc Something"));
    assert_eq!(display("foo", ""), pair("", "Foo"));
    assert_eq!(display("foo.1leading.number", ""), pair("Foo \u{203A} 1leading", "Number"));
    assert_eq!(display("foo.1Leading.number", ""), pair("Foo \u{203A} 1 Leading", "Number"));
}

#[test]
fn setting_key_to_display_format_trims_what_the_group_names() {
    assert_eq!(display("foo.bar", "foo"), pair("", "Bar"));
    assert_eq!(display("disableligatures.ligatures", "disableligatures"), pair("", "Ligatures"));
    assert_eq!(display("foo.bar.etc", "foo"), pair("Bar", "Etc"));
    assert_eq!(display("fooBar.etcSomething", "foo"), pair("Foo Bar", "Etc Something"));
    assert_eq!(display("foo.bar.etc", "foo/bar"), pair("", "Etc"));
    assert_eq!(display("foo.bar.etc", "something/foo"), pair("Bar", "Etc"));
    assert_eq!(display("bar.etc", "something.bar"), pair("", "Etc"));
    assert_eq!(display("fooBar.etc", "fooBar"), pair("", "Etc"));
    assert_eq!(display("fooBar.somethingElse.etc", "fooBar"), pair("Something Else", "Etc"));
}

#[test]
fn setting_key_to_display_format_knows_acronyms_terms_and_sandbox_labels() {
    assert_eq!(display("css.someCssSetting", ""), pair("CSS", "Some CSS Setting"));
    assert_eq!(display("powershell.somePowerShellSetting", ""), pair("PowerShell", "Some PowerShell Setting"));
    assert_eq!(display("ocaml.server.extendedHover", ""), pair("OCaml \u{203A} Server", "Extended Hover"));
    assert_eq!(display("chat.agent.sandbox.mcpServers", "chat.agent.sandbox"), pair("", "Sandbox MCP Servers"));
    let key = "chat.agent.sandbox.fileSystem.allowDevToolAccess";
    let shown: Vec<_> = ["", "chat", "chat.agent.sandbox", "chat.agent.sandbox.fileSystem"].iter().map(|group| display(key, group)).collect();
    assert_eq!(
        shown,
        [
            pair("Chat \u{203A} Agent \u{203A} Sandbox \u{203A} File System", "Allow Dev Tool Access"),
            pair("Agent \u{203A} Sandbox \u{203A} File System", "Allow Dev Tool Access"),
            pair("File System", "Allow Dev Tool Access"),
            pair("", "Allow Dev Tool Access"),
        ]
    );
    assert_eq!(setting_key_to_display_format("[css][scss]", "", true), pair("", "$(bracket) CSS, SCSS"));
}

fn parsed(tags: &[&str], query: &str) -> ParsedQuery {
    ParsedQuery { tags: tags.iter().map(|tag| tag.to_string()).collect(), query: query.into(), ..ParsedQuery::default() }
}

fn strings(values: &[&str]) -> Vec<String> {
    values.iter().map(|value| value.to_string()).collect()
}

#[test]
fn parse_query_takes_out_tags_and_filters() {
    assert_eq!(parse_query(""), parsed(&[], ""));
    assert_eq!(parse_query("@modified"), parsed(&["modified"], ""));
    assert_eq!(parse_query("@tag:foo"), parsed(&["foo"], ""));
    assert_eq!(parse_query("@modified foo"), parsed(&["modified"], "foo"));
    assert_eq!(parse_query("@tag:foo @modified"), parsed(&["foo", "modified"], ""));
    assert_eq!(parse_query("@tag:foo @modified my query"), parsed(&["foo", "modified"], "my query"));
    assert_eq!(parse_query("test @modified query"), parsed(&["modified"], "test  query"));
    assert_eq!(parse_query("test @modified"), parsed(&["modified"], "test"));
    assert_eq!(parse_query("query has @ for some reason"), parsed(&[], "query has @ for some reason"));
    assert_eq!(parse_query("@ext:github.vscode-pull-request-github").extension_filters, strings(&["github.vscode-pull-request-github"]));
    assert_eq!(parse_query("@ext:github.vscode-pull-request-github,vscode.git").extension_filters, strings(&["github.vscode-pull-request-github", "vscode.git"]));
    assert_eq!(parse_query("@feature:scm").feature_filters, strings(&["scm"]));
    assert_eq!(parse_query("@feature:scm,terminal").feature_filters, strings(&["scm", "terminal"]));
    assert_eq!(parse_query("@id:files.autoSave").id_filters, strings(&["files.autoSave"]));
    assert_eq!(parse_query("@id:files.autoSave,terminal.integrated.commandsToSkipShell").id_filters, strings(&["files.autoSave", "terminal.integrated.commandsToSkipShell"]));
    assert_eq!(parse_query("@lang:cpp").language_filter.as_deref(), Some("cpp"));
    assert_eq!(parse_query("@lang:cpp,python").language_filter.as_deref(), Some("cpp"));
    assert_eq!(parse_query("@tag:\"a b\" x"), parsed(&["a b"], "x"));
}

fn sample_groups() -> Vec<SettingsGroup> {
    let mut registry = Registry::default();
    let contribution = json!({ "contributes": { "configuration": { "title": "Sample", "properties": {
        "sample.flag": { "type": "boolean", "default": false, "description": "Turns the flag on." },
        "sample.mode": { "type": "string", "enum": ["one", "two"], "default": "one", "description": "Picks a mode." },
        "sample.hidden": { "type": "number", "default": 1, "description": "Rarely needed.", "tags": ["advanced"] }
    } } } });
    registry.register_configuration("pub.sample", &contribution);
    registry.finish();
    registered_groups(&registry, Target::User)
}

#[test]
fn the_tree_puts_core_settings_under_their_toc_entry_and_extensions_last() {
    let mut groups = registered_groups(&Registry::core(), Target::User);
    groups.extend(sample_groups());
    let model = Model::new(&groups, false, |id| format!("Name of {id}"));
    let labels: Vec<&str> = model.root.children.iter().map(|group| group.label.as_str()).collect();
    assert_eq!(labels.first(), Some(&"Commonly Used"));
    assert_eq!(labels.last(), Some(&"Extensions"));
    let editor = model.root.children.iter().find(|group| group.id == "editor").unwrap();
    let font = editor.children.iter().find(|group| group.id == "editor/font").unwrap();
    assert!(font.settings.iter().all(|&index| model.settings[index].key.starts_with("editor.font")));
    let extensions = model.root.children.last().unwrap();
    assert_eq!(extensions.children.len(), 1);
    assert_eq!(extensions.children[0].label, "Sample");
    let keys: Vec<&str> = extensions.children[0].settings.iter().map(|&index| model.settings[index].key.as_str()).collect();
    assert_eq!(keys, ["sample.flag", "sample.mode"]);
    let with_advanced = Model::new(&groups, true, |id| id.to_string());
    assert_eq!(with_advanced.root.children.last().unwrap().children[0].settings.len(), 3);
}

#[test]
fn deprecated_settings_stay_out_of_the_tree_unless_configured_or_shown() {
    let mut registry = Registry::default();
    let contribution = json!({ "contributes": { "configuration": { "title": "Sample", "properties": {
        "sample.current": { "type": "boolean", "default": false },
        "sample.gone": { "type": "boolean", "default": false, "deprecationMessage": "Gone." },
        "sample.shown": { "type": "boolean", "default": false, "deprecationMessage": "Moved.", "deprecationMessageShowInSettings": true }
    } } } });
    registry.register_configuration("pub.sample", &contribution);
    registry.finish();
    let groups = registered_groups(&registry, Target::User);
    let tree_keys = |configured: bool| {
        let mut model = Model::new(&groups, true, |id| id.to_string());
        let inspections: Vec<Inspection> = model.settings.iter().map(|_| Inspection { is_configured: configured, ..Inspection::default() }).collect();
        model.hide_deprecated(&inspections);
        let sample = &model.root.children.last().unwrap().children[0];
        sample.settings.iter().map(|&index| model.settings[index].key.clone()).collect::<Vec<_>>()
    };
    assert_eq!(tree_keys(false), ["sample.current", "sample.shown"]);
    assert_eq!(tree_keys(true), ["sample.current", "sample.gone", "sample.shown"]);
}

#[test]
fn value_types_follow_the_schema() {
    let setting = |key: &str, schema: Value| Setting { key: key.into(), enum_values: schema["enum"].as_array().cloned(), schema, ..Setting::default() };
    assert_eq!(value_type(&setting("a", json!({ "type": "boolean" }))), ValueType::Boolean);
    assert_eq!(value_type(&setting("a", json!({ "type": "string", "enum": ["x"] }))), ValueType::Enum);
    assert_eq!(value_type(&setting("a", json!({ "type": "string", "editPresentation": "multilineText" }))), ValueType::MultilineString);
    assert_eq!(value_type(&setting("files.exclude", json!({ "type": "object" }))), ValueType::Exclude);
    assert_eq!(value_type(&setting("a", json!({ "type": ["integer", "null"] }))), ValueType::NullableInteger);
    assert_eq!(value_type(&setting("a", json!({ "type": "array", "items": { "type": "string" } }))), ValueType::Array);
    assert_eq!(value_type(&setting("a", json!({ "type": "array", "items": { "type": "object" } }))), ValueType::Complex);
    assert_eq!(value_type(&setting("a", json!({ "type": "object", "additionalProperties": { "type": "string" } }))), ValueType::Object);
    assert_eq!(value_type(&setting("a", json!({ "type": "object", "properties": { "x": { "type": "boolean" } }, "additionalProperties": false }))), ValueType::BooleanObject);
    assert_eq!(value_type(&setting("a", json!({ "type": "object" }))), ValueType::Complex);
    assert_eq!(value_type(&setting("[css]", json!({ "type": "object" }))), ValueType::LanguageTag);
}

#[test]
fn local_search_ranks_key_matches_and_falls_back_to_descriptions() {
    let groups = sample_groups();
    let model = Model::new(&groups, true, |id| id.to_string());
    let (matches, exact) = local_search("sample.flag", &model, &groups, |_| None).unwrap();
    assert!(exact);
    let mut matches = matches;
    sort_results(&mut matches, &toc_order(&model), true);
    assert_eq!(model.settings[matches[0].index].key, "sample.flag");
    let (matches, _) = local_search("mode", &model, &groups, |_| None).unwrap();
    assert_eq!(matches.iter().map(|found| model.settings[found.index].key.as_str()).collect::<Vec<_>>(), ["sample.mode"]);
    let (matches, _) = local_search("rarely", &model, &groups, |_| None).unwrap();
    assert_eq!(matches.len(), 1);
    assert_eq!(matches[0].match_type, match_type::DESCRIPTION_OR_VALUE_MATCH);
    assert!(local_search("  ", &model, &groups, |_| None).is_none());
}

#[test]
fn filters_match_tags_ids_and_extensions() {
    let groups = sample_groups();
    let hidden = groups[0].settings.iter().find(|setting| setting.key == "sample.hidden").unwrap();
    let unset = Inspection::default();
    let configured = Inspection { is_configured: true, ..Inspection::default() };
    let policy = Inspection { has_policy_value: true, ..Inspection::default() };
    assert!(matches_all_tags(hidden, &unset, &strings(&["advanced"])));
    assert!(!matches_all_tags(hidden, &unset, &strings(&["modified"])));
    assert!(matches_all_tags(hidden, &configured, &strings(&["modified", "advanced"])));
    assert!(!matches_all_tags(hidden, &unset, &strings(&["hasPolicy"])));
    assert!(matches_all_tags(hidden, &policy, &strings(&["hasPolicy", "advanced"])));
    assert!(matches_any_id(hidden, &strings(&["sample.*"])));
    assert!(!matches_any_id(hidden, &strings(&["other"])));
    assert!(matches_any_extension(hidden, &strings(&["PUB.sample"])));
    assert!(!should_show_setting(hidden, &parse_query("rarely"), "rarely"));
    assert!(should_show_setting(hidden, &parse_query("@id:sample.hidden"), "@id:sample.hidden"));
}

fn model(json: serde_json::Value) -> config::model::ConfigurationModel {
    config::model::parse_content(&json.to_string(), None, &config::model::ParseFilter::default()).model
}

#[test]
fn inspect_setting_reads_the_selected_scope_and_lists_the_others() {
    let mut configuration = config::configuration::Configuration::default();
    configuration.defaults = model(json!({ "editor.tabSize": 4, "[makefile]": { "editor.tabSize": 8 } }));
    configuration.local_user = model(json!({ "editor.tabSize": 2 }));
    configuration.workspace = model(json!({ "editor.tabSize": 3, "[go]": { "editor.tabSize": 5 } }));
    configuration.folders = Vec::new();
    configuration.has_workspace = true;
    let user = inspect_setting(&configuration, "editor.tabSize", Target::UserLocal, None, None);
    assert_eq!(user.value, json!(2));
    assert!(user.is_configured);
    assert_eq!(user.default_value, json!(4));
    assert_eq!(user.overridden_scopes, ["workspace:", "workspace:go"]);
    assert_eq!(user.overridden_default_languages, ["makefile"]);
    let workspace = inspect_setting(&configuration, "editor.tabSize", Target::Workspace, None, None);
    assert_eq!(workspace.value, json!(3));
    assert_eq!(workspace.overridden_scopes, ["user:", "workspace:go"]);
    let unset = inspect_setting(&configuration, "editor.insertSpaces", Target::UserLocal, None, None);
    assert!(!unset.is_configured);
    assert_eq!(unset.value, serde_json::Value::Null);
}

/// settingsTreeModels.ts `inspectSetting` and `update` with a language filter.
#[test]
fn the_lang_filter_shows_the_language_block_value() {
    let mut configuration = config::configuration::Configuration::default();
    configuration.defaults = model(json!({ "editor.tabSize": 4, "[makefile]": { "editor.tabSize": 8 } }));
    configuration.local_user = model(json!({ "editor.tabSize": 2, "[go]": { "editor.tabSize": 6 } }));
    configuration.workspace = model(json!({ "[go]": { "editor.tabSize": 5 } }));
    configuration.has_workspace = true;
    let go = inspect_setting(&configuration, "editor.tabSize", Target::UserLocal, None, Some("go"));
    assert_eq!((go.value, go.is_configured, go.default_value), (json!(6), true, json!(4)));
    assert_eq!(go.overridden_scopes, ["user:", "workspace:go"]);
    assert_eq!(go.overridden_default_languages, ["makefile"]);
    let makefile = inspect_setting(&configuration, "editor.tabSize", Target::UserLocal, None, Some("makefile"));
    assert_eq!((makefile.value, makefile.is_configured, makefile.default_value), (json!(8), false, json!(8)));
    assert_eq!(makefile.overridden_scopes, ["user:", "workspace:go", "user:go"]);
    assert!(makefile.overridden_default_languages.is_empty());
    let rust = inspect_setting(&configuration, "editor.tabSize", Target::UserLocal, None, Some("rust"));
    assert_eq!((rust.value, rust.is_configured), (json!(4), false));
}

#[test]
fn a_policy_value_shows_instead_of_the_scope_value_and_is_not_configured() {
    let mut configuration = config::configuration::Configuration::default();
    configuration.defaults = model(json!({ "editor.tabSize": 4 }));
    configuration.local_user = model(json!({ "editor.tabSize": 2 }));
    configuration.policy = model(json!({ "editor.tabSize": 6 }));
    let user = inspect_setting(&configuration, "editor.tabSize", Target::UserLocal, None, None);
    assert_eq!(user.value, json!(6));
    assert!(user.has_policy_value);
    assert!(!user.is_configured);
    assert!(!inspect_setting(&configuration, "editor.insertSpaces", Target::UserLocal, None, None).has_policy_value);
}

#[test]
fn descriptions_render_emphasis_lists_and_setting_links() {
    let blocks = description_blocks("Set `afterDelay` in `#files.autoSave#`, *only* here:\n\n- one\n- two");
    let [Block::Paragraph(paragraph), Block::List { start: None, items }] = blocks.as_slice() else { panic!("{blocks:?}") };
    assert_eq!(paragraph.text, "Set afterDelay in Files: Auto Save, only here:");
    let styled: Vec<_> = paragraph.spans.iter().filter(|span| span.code || span.italic || span.link.is_some()).map(|span| (&paragraph.text[span.range.clone()], span.code, span.italic, span.link.as_deref())).collect();
    assert_eq!(styled, [("afterDelay", true, false, None), ("Files: Auto Save", false, false, Some("#files.autoSave")), ("only", false, true, None)]);
    assert_eq!(items.len(), 2);
}

#[test]
fn setting_links_become_links_named_by_category_and_label() {
    let text = "Refer to the `#search.exclude#` setting or '#files.autoSave#', not `#a b#`.";
    assert_eq!(
        fix_setting_links(text, true),
        "Refer to the [Search: Exclude](#search.exclude \"search.exclude\") setting or [Files: Auto Save](#files.autoSave \"files.autoSave\"), not `#a b#`."
    );
    assert_eq!(fix_setting_links("`#search.exclude#`", false), "\"Search: Exclude\"");
}

#[test]
fn search_suggestions_follow_the_last_word() {
    let all = search_suggestions("", &[], &[]);
    assert_eq!(all[0], "@modified ");
    assert!(all.contains(&"@ext:".to_string()));
    assert!(!search_suggestions("@modified ", &[], &[]).contains(&"@modified ".to_string()));
    assert!(search_suggestions("font", &[], &[]).is_empty());
    assert_eq!(search_suggestions("@lang:", &["rust", "css"], &[]), ["@lang:css ", "@lang:rust "]);
    assert_eq!(search_suggestions("@ext:a.b @ext:", &[], &["a.b", "c.d"]), ["@ext:c.d "]);
}

#[test]
fn search_uses_translated_core_descriptions_and_keeps_extension_text_and_values() {
    let _pack = crate::nls::test_pack::set(json!({
        "vs/workbench/contrib/preferences/browser/settingsLayout": { "font": "Czcionka", "chat": "Rozmowa" },
        "vs/workbench/contrib/terminal/common/terminalConfiguration": { "terminalTitle": "Tytuł terminala", "cwd": "bieżący katalog." },
        "vs/editor/common/config/editorOptions": { "fontSize": "Rozmiar czcionki w pikselach.", "wordWrap.off": "Bez zawijania" },
        "vs/editor/common/config/editorConfigurationSchema": { "editorConfigurationTitle": "Edytor tekstu", "tabSize": "Tabulator. Zobacz {0}." }
    }));
    let mut registry = Registry::core();
    registry.register_configuration("sample.extension", &json!({ "contributes": { "configuration": {
        "title": "Sample", "properties": { "sample.size": {
            "type": "string", "default": "Czcionka", "description": "Controls the font size in pixels."
        } }
    } } }));
    registry.finish();
    let groups = registered_groups(&registry, Target::User);
    let model = Model::new(&groups, true, str::to_owned);
    assert_eq!(find_group(&model.root, "editor/font").unwrap().label, "Czcionka");
    assert!(!model.root.children.iter().any(|group| group.label == "Rozmowa"));
    assert!(groups.iter().any(|group| group.id == "editor" && group.title == "Edytor tekstu"));
    let (matches, _) = local_search("pikselach", &model, &groups, |_| None).unwrap();
    let font = &model.settings[matches[0].index];
    assert_eq!(font.key, "editor.fontSize");
    assert_eq!(font.value, registry.property(&font.key).unwrap().default);
    let setting = |key| &model.settings[model.index_of(key).unwrap()];
    assert_eq!(setting("editor.tabSize").description, ["Tabulator. Zobacz `#editor.detectIndentation#`."]);
    assert_eq!(setting("editor.wordWrap").enum_descriptions.as_ref().unwrap()[0], "Bez zawijania");
    let lines = &setting("terminal.integrated.tabs.title").description;
    assert_eq!(lines[0], "Tytuł terminala");
    assert_eq!(lines[1], "- `${cwd}`: bieżący katalog.");
    assert_eq!(setting("sample.size").description, ["Controls the font size in pixels."]);
    assert_eq!(setting("sample.size").value, "Czcionka");
}

fn islands_model() -> Model {
    let groups = registered_groups(&Registry::with_extensions(&[]), Target::UserLocal);
    Model::islands(&groups, true, |_| true, str::to_string)
}

#[test]
fn every_islands_category_has_a_known_icon() {
    fn check(group: &Group) {
        match group.icon {
            Icon::Codicon(icon) => assert!(crate::codicons::is_registered(icon), "{}: {icon}", group.id),
            Icon::Language(language) => assert!(group.id.ends_with(language), "{}: {language}", group.id),
            Icon::None => panic!("{} has no icon", group.id),
        }
        group.categories().for_each(check);
    }
    islands_model().root.children.iter().for_each(check);
}

/// Every setting of the classic categories has one page, apart from those of the removed features.
#[test]
fn the_islands_categories_hold_every_setting_once() {
    fn owned(group: &Group, found: &mut Vec<usize>) {
        if !group.borrowed {
            found.extend(&group.settings);
        }
        group.children.iter().for_each(|child| owned(child, found));
    }
    let model = islands_model();
    let mut found = Vec::new();
    owned(&model.root, &mut found);
    let keys: HashSet<&str> = found.iter().map(|&index| model.settings[index].key.as_str()).collect();
    assert_eq!(keys.len(), found.len(), "no setting has two pages");
    let missing: Vec<&str> = model.settings.iter().filter(|setting| setting.overrides.is_empty() && !islands::is_removed(&setting.key)).map(|setting| setting.key.as_str()).filter(|key| !keys.contains(key)).collect();
    assert!(missing.is_empty(), "{missing:?}");
}

#[test]
fn the_islands_settings_have_the_most_specific_page() {
    let model = islands_model();
    let page = |key: &str| group_of(&model, model.index_of(key).unwrap()).map(|group| group.id.clone()).unwrap();
    assert_eq!(page("editor.fontSize"), "editor/font");
    assert_eq!(page("editor.tabSize"), "editor/codeStyle");
    assert_eq!(page("editor.minimap.enabled"), "editor/general/appearance");
    assert_eq!(page("terminal.integrated.fontFamily"), "tools/terminal");
    assert_eq!(page("workbench.colorTheme"), "appearance/appearance");
    assert_eq!(page("files.trimTrailingWhitespace"), "editor/codeStyle");
}

/// The settings of the bundled Xcode extension are on the page that leads to Xcode's own.
#[test]
fn the_xcode_settings_are_beside_the_xcode_pages() {
    let extension = exthost::scan::scan_extension(std::path::Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../port/extensions/xcode")), true).unwrap();
    let registry = Registry::with_extensions(&[(extension.id.as_str(), &*extension.description)]);
    let model = Model::islands(&registered_groups(&registry, Target::UserLocal), true, |_| true, str::to_string);
    let xcode = find_group(&model.root, "build/xcode").unwrap();
    let mut settings = model.settings.iter().enumerate().filter(|(_, setting)| setting.key.starts_with("rscode.xcode.")).peekable();
    assert!(settings.peek().is_some());
    assert!(settings.all(|(index, _)| contains_setting(xcode, index)));
    let pages: Vec<&str> = xcode.categories().map(|page| page.label.as_str()).collect();
    assert_eq!(pages, if cfg!(target_os = "macos") { &["Apple Accounts", "Locations", "Components"][..] } else { &[] });
}

/// A borrowed setting counts once in a search, and a language's page has only what its block can hold.
#[test]
fn borrowed_settings_are_found_once() {
    let model = islands_model();
    let index = model.index_of("editor.fontSize").unwrap();
    let rows = toc_rows(&model, Some(&[index]), Target::UserLocal, &HashSet::from(["editor".to_string()]));
    let ids: Vec<(&str, usize)> = rows.iter().map(|row| (row.id.as_str(), row.count)).collect();
    assert_eq!(ids, [("editor", 1), ("editor/font", 1)]);
    let java = find_group(&model.root, "editor/codeStyle/java").unwrap();
    assert!(java.children.iter().all(|section| section.borrowed && !section.settings.is_empty()));
    assert!(java.children.iter().flat_map(|section| &section.settings).all(|&index| matches_language_overridable(&model.settings[index])));
}

#[test]
fn every_sample_span_names_an_element() {
    use islands::ColorArea;
    for area in [ColorArea::General, ColorArea::LanguageDefaults, ColorArea::Console] {
        let ids: Vec<&str> = color_scheme::elements(area).iter().map(|element| element.id).collect();
        let spans: Vec<_> = color_scheme::sample(area).split('\n').flat_map(color_scheme::spans).collect();
        for (text, id) in &spans {
            assert!(!text.contains(['⟦', '⟧']) && id.is_none_or(|id| ids.contains(&id)), "{text:?} {id:?}");
        }
        for id in ids.iter().filter(|id| **id != color_scheme::SEMANTIC) {
            assert!(area == ColorArea::Console || spans.iter().any(|(_, span)| span == &Some(*id)), "{id} shows in the sample");
        }
    }
}

#[test]
fn a_color_rule_leaves_the_users_own_customizations() {
    let element = color_scheme::elements(islands::ColorArea::LanguageDefaults).iter().find(|element| element.id == "comment").unwrap();
    let own = json!({ "comments": "#111111", "[Dark]": { "textMateRules": [{ "scope": "string", "settings": { "foreground": "#222222" } }] } });
    let settings = json!({ "foreground": "#333333" });
    let changed = color_scheme::with_token_rule(&own, "Dark", element, Some(&settings));
    assert_eq!(color_scheme::token_rule(&changed, "Dark", element), Some(&settings));
    assert_eq!(color_scheme::token_rule(&changed, "Light", element), None);
    assert_eq!(color_scheme::with_token_rule(&changed, "Dark", element, None), own);
    assert_eq!(color_scheme::with_color(&json!({}), "Dark", "editor.background", None), json!({}));
}
