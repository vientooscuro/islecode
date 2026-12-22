//! Color Scheme of the Islands settings, after IntelliJ IDEA's: the elements of the code and of the window with their
//! colors. A change is a rule of the current theme's block in `editor.tokenColorCustomizations`,
//! `editor.semanticTokenColorCustomizations` or `workbench.colorCustomizations`, where VS Code reads it too.

use serde_json::{Map, Value, json};

use super::islands::ColorArea;

pub struct Element {
    pub id: &'static str,
    pub group: &'static str,
    pub label: &'static str,
    /// The TextMate scopes a rule names; the first ones the theme styles give the shown colors.
    pub scopes: &'static [&'static str],
    /// The semantic token selectors a rule names, as a language server's tokens win over the scopes.
    pub semantic: &'static [&'static str],
    /// Color ids of the workbench with what they color.
    pub colors: &'static [(&'static str, &'static str)],
}

/// The element that edits `rscode.semanticHighlighting` instead of a rule.
pub const SEMANTIC: &str = "semanticHighlighting";

const fn token(id: &'static str, group: &'static str, label: &'static str, scopes: &'static [&'static str], semantic: &'static [&'static str]) -> Element {
    Element { id, group, label, scopes, semantic, colors: &[] }
}

const fn colors(id: &'static str, group: &'static str, label: &'static str, colors: &'static [(&'static str, &'static str)]) -> Element {
    Element { id, group, label, scopes: &[], semantic: &[], colors }
}

const LANGUAGE: &[Element] = &[
    token("keyword", "Keywords and Literals", "Keyword", &["keyword", "keyword.control", "storage", "storage.type", "storage.modifier"], &["keyword"]),
    token("constant", "Keywords and Literals", "Language Constant", &["constant.language"], &[]),
    token("self", "Keywords and Literals", "This and Self", &["variable.language"], &[]),
    token("number", "Keywords and Literals", "Number", &["constant.numeric"], &["number"]),
    token("string", "Keywords and Literals", "String", &["string", "string.quoted"], &["string"]),
    token("escape", "Keywords and Literals", "Escape Sequence", &["constant.character.escape"], &[]),
    token("regexp", "Keywords and Literals", "Regular Expression", &["string.regexp"], &["regexp"]),
    token("comment", "Comments", "Comment", &["comment", "punctuation.definition.comment"], &["comment"]),
    token("docComment", "Comments", "Documentation", &["comment.block.documentation"], &[]),
    token("docTag", "Comments", "Documentation Tag", &["storage.type.class.jsdoc", "keyword.other.documentation"], &[]),
    token("function", "Identifiers", "Function", &["entity.name.function", "support.function"], &["function", "method"]),
    token("parameter", "Identifiers", "Parameter", &["variable.parameter"], &["parameter"]),
    token("variable", "Identifiers", "Variable", &["variable.other.readwrite", "variable", "entity.name.variable"], &["variable"]),
    token("property", "Identifiers", "Property", &["variable.other.property", "variable.other.object.property", "support.type.property-name", "meta.object-literal.key"], &["property"]),
    token("readonly", "Identifiers", "Constant", &["variable.other.constant", "variable.other.enummember"], &["variable.readonly", "enumMember"]),
    token("decorator", "Identifiers", "Annotation", &["entity.name.function.decorator", "storage.type.annotation", "punctuation.decorator"], &["decorator"]),
    token("class", "Types", "Class", &["entity.name.type.class", "entity.name.type", "entity.name.class", "support.class", "support.type"], &["class", "struct", "type"]),
    token("interface", "Types", "Interface", &["entity.name.type.interface"], &["interface"]),
    token("enum", "Types", "Enum", &["entity.name.type.enum"], &["enum"]),
    token("typeParameter", "Types", "Type Parameter", &["entity.name.type.parameter"], &["typeParameter"]),
    token("namespace", "Types", "Namespace", &["entity.name.type.module", "entity.name.namespace"], &["namespace"]),
    token("operator", "Braces and Operators", "Operator Sign", &["keyword.operator"], &["operator"]),
    token("punctuation", "Braces and Operators", "Punctuation", &["punctuation.terminator", "punctuation.separator", "punctuation"], &[]),
    token("tag", "Markup", "Tag", &["entity.name.tag"], &[]),
    token("attribute", "Markup", "Attribute", &["entity.other.attribute-name"], &[]),
    token("heading", "Markup", "Heading", &["markup.heading", "entity.name.section"], &[]),
    token("link", "Markup", "Link", &["markup.underline.link"], &[]),
    token("invalid", "Errors", "Bad Character", &["invalid", "invalid.illegal"], &[]),
    token(SEMANTIC, "Semantic Highlighting", "Parameters and Variables", &[], &[]),
];

const GENERAL: &[Element] = &[
    colors("text", "Text", "Default Text", &[("Foreground", "editor.foreground"), ("Background", "editor.background")]),
    colors("whitespace", "Text", "Whitespaces", &[("Foreground", "editorWhitespace.foreground")]),
    colors("inlay", "Text", "Inlay Hint", &[("Foreground", "editorInlayHint.foreground"), ("Background", "editorInlayHint.background")]),
    colors("folded", "Text", "Folded Text", &[("Background", "editor.foldBackground")]),
    colors("caret", "Editor", "Caret", &[("Foreground", "editorCursor.foreground")]),
    colors("caretRow", "Editor", "Caret Row", &[("Background", "editor.lineHighlightBackground"), ("Border", "editor.lineHighlightBorder")]),
    colors("selection", "Editor", "Selection", &[("Background", "editor.selectionBackground"), ("Foreground", "editor.selectionForeground")]),
    colors("lineNumbers", "Editor", "Line Number", &[("Foreground", "editorLineNumber.foreground"), ("On the Caret Row", "editorLineNumber.activeForeground")]),
    colors("gutter", "Editor", "Gutter", &[("Background", "editorGutter.background")]),
    colors("indentGuide", "Editor", "Indent Guide", &[("Foreground", "editorIndentGuide.background1"), ("Active", "editorIndentGuide.activeBackground1")]),
    colors("ruler", "Editor", "Right Margin", &[("Foreground", "editorRuler.foreground")]),
    colors("find", "Search and Occurrences", "Search Result", &[("Background", "editor.findMatchHighlightBackground"), ("Current Result", "editor.findMatchBackground")]),
    colors("occurrence", "Search and Occurrences", "Identifier Under Caret", &[("Read Access", "editor.wordHighlightBackground"), ("Write Access", "editor.wordHighlightStrongBackground")]),
    colors("bracketMatch", "Braces", "Matched Brace", &[("Background", "editorBracketMatch.background"), ("Border", "editorBracketMatch.border")]),
    colors("brackets", "Braces", "Nested Braces", &[
        ("Level 1", "editorBracketHighlight.foreground1"),
        ("Level 2", "editorBracketHighlight.foreground2"),
        ("Level 3", "editorBracketHighlight.foreground3"),
        ("Unmatched", "editorBracketHighlight.unexpectedBracket.foreground"),
    ]),
    colors("error", "Errors and Warnings", "Error", &[("Effects", "editorError.foreground"), ("Background", "editorError.background")]),
    colors("warning", "Errors and Warnings", "Warning", &[("Effects", "editorWarning.foreground"), ("Background", "editorWarning.background")]),
    colors("info", "Errors and Warnings", "Information", &[("Effects", "editorInfo.foreground"), ("Background", "editorInfo.background")]),
    colors("added", "Version Control", "Added Lines", &[("Gutter", "editorGutter.addedBackground"), ("In a Diff", "diffEditor.insertedLineBackground")]),
    colors("modified", "Version Control", "Modified Lines", &[("Gutter", "editorGutter.modifiedBackground")]),
    colors("deleted", "Version Control", "Deleted Lines", &[("Gutter", "editorGutter.deletedBackground"), ("In a Diff", "diffEditor.removedLineBackground")]),
];

const CONSOLE: &[Element] = &[
    colors("consoleText", "Console", "Text", &[("Foreground", "terminal.foreground"), ("Background", "terminal.background")]),
    colors("consoleSelection", "Console", "Selection", &[("Background", "terminal.selectionBackground")]),
    colors("consoleCursor", "Console", "Caret", &[("Foreground", "terminalCursor.foreground")]),
    colors("black", "ANSI Colors", "Black", &[("Normal", "terminal.ansiBlack"), ("Bright", "terminal.ansiBrightBlack")]),
    colors("red", "ANSI Colors", "Red", &[("Normal", "terminal.ansiRed"), ("Bright", "terminal.ansiBrightRed")]),
    colors("green", "ANSI Colors", "Green", &[("Normal", "terminal.ansiGreen"), ("Bright", "terminal.ansiBrightGreen")]),
    colors("yellow", "ANSI Colors", "Yellow", &[("Normal", "terminal.ansiYellow"), ("Bright", "terminal.ansiBrightYellow")]),
    colors("blue", "ANSI Colors", "Blue", &[("Normal", "terminal.ansiBlue"), ("Bright", "terminal.ansiBrightBlue")]),
    colors("magenta", "ANSI Colors", "Magenta", &[("Normal", "terminal.ansiMagenta"), ("Bright", "terminal.ansiBrightMagenta")]),
    colors("cyan", "ANSI Colors", "Cyan", &[("Normal", "terminal.ansiCyan"), ("Bright", "terminal.ansiBrightCyan")]),
    colors("white", "ANSI Colors", "White", &[("Normal", "terminal.ansiWhite"), ("Bright", "terminal.ansiBrightWhite")]),
];

pub fn elements(area: ColorArea) -> &'static [Element] {
    match area {
        ColorArea::LanguageDefaults => LANGUAGE,
        ColorArea::General => GENERAL,
        ColorArea::Console => CONSOLE,
    }
}

/// Lines of `⟦element|text⟧` spans and plain text.
pub fn sample(area: ColorArea) -> &'static str {
    match area {
        ColorArea::LanguageDefaults => concat!(
            "⟦keyword|import⟧ ⟦punctuation|{⟧ ⟦class|Store⟧ ⟦punctuation|}⟧ ⟦keyword|from⟧ ⟦string|'./store⟧⟦escape|\\n⟧⟦string|'⟧⟦punctuation|;⟧\n",
            "\n",
            "⟦docComment|/** Finds an account. ⟧⟦docTag|@param⟧⟦docComment| name The owner */⟧\n",
            "⟦decorator|@cached⟧\n",
            "⟦keyword|export⟧ ⟦keyword|class⟧ ⟦class|Bank⟧⟦punctuation|<⟧⟦typeParameter|T⟧⟦punctuation|>⟧ ⟦keyword|implements⟧ ⟦interface|Lender⟧ ⟦punctuation|{⟧\n",
            "    ⟦property|rate⟧ ⟦operator|=⟧ ⟦number|0.25⟧⟦punctuation|;⟧ ⟦comment|// per year⟧\n",
            "    ⟦function|find⟧⟦punctuation|(⟧⟦parameter|name⟧⟦punctuation|,⟧ ⟦parameter|limit⟧⟦punctuation|)⟧ ⟦punctuation|{⟧\n",
            "        ⟦keyword|const⟧ ⟦readonly|MAX⟧ ⟦operator|=⟧ ⟦namespace|Limits⟧⟦punctuation|.⟧⟦enum|Kind⟧⟦punctuation|.⟧⟦readonly|High⟧⟦punctuation|;⟧\n",
            "        ⟦keyword|let⟧ ⟦variable|account⟧ ⟦operator|=⟧ ⟦self|this⟧⟦punctuation|.⟧⟦property|items⟧⟦punctuation|.⟧⟦function|get⟧⟦punctuation|(⟧⟦parameter|name⟧⟦punctuation|);⟧\n",
            "        ⟦keyword|return⟧ ⟦regexp|/^[a-z]+$/⟧⟦punctuation|.⟧⟦function|test⟧⟦punctuation|(⟧⟦parameter|name⟧⟦punctuation|)⟧ ⟦operator|?⟧ ⟦variable|account⟧ ⟦operator|:⟧ ⟦constant|null⟧⟦punctuation|;⟧ ⟦invalid|#⟧\n",
            "    ⟦punctuation|}⟧\n",
            "⟦punctuation|}⟧\n",
            "\n",
            "⟦tag|<a⟧ ⟦attribute|href⟧⟦operator|=⟧⟦string|\"⟧⟦link|https://example.com⟧⟦string|\"⟧⟦tag|>⟧Text⟦tag|</a>⟧   ⟦heading|# Heading⟧",
        ),
        ColorArea::General => concat!(
            "⟦text|Default text⟧ ⟦whitespace|····⟧⟦inlay| count: ⟧⟦text|1⟧  ⟦folded| {...} ⟧\n",
            "⟦caretRow|The row with the ⟧⟦caret|▏⟧⟦caretRow|caret                      ⟧\n",
            "⟦selection|Selected text⟧  ⟦find|Search result⟧  ⟦occurrence|identifier⟧\n",
            "⟦bracketMatch|(⟧⟦text|matched⟧⟦bracketMatch|)⟧  ⟦brackets|([⟧⟦text|nested⟧⟦brackets|])⟧\n",
            "⟦error|Error⟧  ⟦warning|Warning⟧  ⟦info|Information⟧\n",
            "⟦added|Added line⟧  ⟦modified|Modified line⟧  ⟦deleted|Deleted line⟧\n",
            "⟦lineNumbers|12⟧  ⟦indentGuide|│⟧  ⟦ruler|│⟧  ⟦gutter| Gutter ⟧",
        ),
        ColorArea::Console => concat!(
            "⟦green|user@host⟧ ⟦blue|~/project⟧ ⟦consoleText|$ make test⟧\n",
            "⟦consoleText|Compiling 12 files...⟧\n",
            "⟦yellow|warning:⟧ ⟦consoleText|unused variable⟧ ⟦cyan|'count'⟧\n",
            "⟦red|error:⟧ ⟦consoleText|expected⟧ ⟦magenta|';'⟧\n",
            "⟦consoleSelection|Selected output⟧ ⟦black|black⟧ ⟦white|white⟧ ⟦consoleCursor|▏⟧",
        ),
    }
}

/// The spans of a sample line: the text with the element it shows.
pub fn spans(line: &'static str) -> Vec<(&'static str, Option<&'static str>)> {
    let mut spans = Vec::new();
    for part in line.split_inclusive('⟧') {
        let (plain, marked) = part.split_once('⟦').unwrap_or((part, ""));
        if !plain.is_empty() {
            spans.push((plain, None));
        }
        if let Some((id, text)) = marked.trim_end_matches('⟧').split_once('|') {
            spans.push((text, Some(id)));
        }
    }
    spans
}

fn block_key(theme: &str) -> String {
    format!("[{theme}]")
}

/// `customizations` with the current theme's block changed by `change`; an emptied block leaves.
fn with_block(customizations: &Value, theme: &str, change: impl FnOnce(&mut Map<String, Value>)) -> Value {
    let mut all = customizations.as_object().cloned().unwrap_or_default();
    let key = block_key(theme);
    let mut block = all.get(&key).and_then(Value::as_object).cloned().unwrap_or_default();
    change(&mut block);
    match block.is_empty() {
        true => all.remove(&key),
        false => all.insert(key, Value::Object(block)),
    };
    Value::Object(all)
}

/// The name that tells this page's rule from the user's own.
fn rule_name(element: &Element) -> String {
    format!("Color Scheme: {}", element.label)
}

/// The settings of the element's own rule in the current theme's block.
pub fn token_rule<'a>(customizations: &'a Value, theme: &str, element: &Element) -> Option<&'a Value> {
    let name = rule_name(element);
    customizations[block_key(theme)]["textMateRules"].as_array()?.iter().find(|rule| rule["name"] == name.as_str()).map(|rule| &rule["settings"])
}

pub fn with_token_rule(customizations: &Value, theme: &str, element: &Element, settings: Option<&Value>) -> Value {
    let name = rule_name(element);
    with_block(customizations, theme, |block| {
        let mut rules = block.remove("textMateRules").and_then(|rules| if let Value::Array(rules) = rules { Some(rules) } else { None }).unwrap_or_default();
        let position = rules.iter().position(|rule| rule["name"] == name.as_str());
        match (position, settings) {
            (Some(position), Some(settings)) => rules[position]["settings"] = settings.clone(),
            (Some(position), None) => _ = rules.remove(position),
            (None, Some(settings)) => rules.push(json!({ "name": name, "scope": element.scopes, "settings": settings })),
            (None, None) => {}
        }
        if !rules.is_empty() {
            block.insert("textMateRules".into(), Value::Array(rules));
        }
    })
}

pub fn with_semantic_rules(customizations: &Value, theme: &str, element: &Element, settings: Option<&Value>) -> Value {
    with_block(customizations, theme, |block| {
        let mut rules = block.remove("rules").and_then(|rules| if let Value::Object(rules) = rules { Some(rules) } else { None }).unwrap_or_default();
        for &selector in element.semantic {
            match settings {
                Some(settings) => _ = rules.insert(selector.into(), settings.clone()),
                None => _ = rules.remove(selector),
            }
        }
        if !rules.is_empty() {
            block.insert("rules".into(), Value::Object(rules));
        }
    })
}

pub fn has_color(customizations: &Value, theme: &str, key: &str) -> bool {
    customizations[block_key(theme)][key].is_string()
}

pub fn with_color(customizations: &Value, theme: &str, key: &str, color: Option<&str>) -> Value {
    with_block(customizations, theme, |block| {
        match color {
            Some(color) => block.insert(key.into(), color.into()),
            None => block.remove(key),
        };
    })
}

/// `#RRGGBB` or `#RRGGBBAA` from what the user typed, with or without the `#`.
pub fn parse_hex_input(text: &str) -> Option<String> {
    let digits = text.trim().trim_start_matches('#');
    let valid = matches!(digits.len(), 3 | 6 | 8) && digits.chars().all(|c| c.is_ascii_hexdigit());
    let long = if digits.len() == 3 { digits.chars().flat_map(|c| [c, c]).collect() } else { digits.to_string() };
    valid.then(|| format!("#{}", long.to_ascii_uppercase()))
}
