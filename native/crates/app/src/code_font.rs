//! The native editor and the webview theme share editorOptions.ts EditorFontLigatures.validate.
use std::borrow::Cow;
use std::collections::BTreeMap;
use std::sync::LazyLock;

use gpui::{FontFeatureTag, FontFeatures};
use serde_json::Value;

const FACES: [&[u8]; 4] = [
    include_bytes!("../fonts/jetbrains-mono/JetBrainsMono-Regular.ttf"),
    include_bytes!("../fonts/jetbrains-mono/JetBrainsMono-Italic.ttf"),
    include_bytes!("../fonts/jetbrains-mono/JetBrainsMono-Bold.ttf"),
    include_bytes!("../fonts/jetbrains-mono/JetBrainsMono-BoldItalic.ttf"),
];

/// Register before any window caches the first available family for a CSS font list.
pub(crate) fn register(text: &gpui::TextSystem) -> anyhow::Result<()> {
    text.add_fonts(FACES.into_iter().map(Cow::Borrowed).collect())
}

const ON: &str = "\"liga\" on, \"calt\" on";
const OFF: &str = "\"liga\" off, \"calt\" off";

pub(crate) fn feature_settings(value: &Value) -> &str {
    match value {
        Value::String(text) if text.is_empty() || text == "false" => OFF,
        Value::String(text) if text != "true" => text,
        Value::Bool(false) => OFF,
        _ => ON,
    }
}

const LIGA: FontFeatureTag = FontFeatureTag::expect_valid(*b"liga");
static ENABLED: LazyLock<FontFeatures> = LazyLock::new(|| FontFeatures::new([(LIGA, 1), (FontFeatureTag::CALT, 1)]));
static DISABLED: LazyLock<FontFeatures> = LazyLock::new(|| FontFeatures::new([(LIGA, 0), (FontFeatureTag::CALT, 0)]));

pub(crate) fn features(value: &Value) -> FontFeatures {
    match feature_settings(value) {
        ON => ENABLED.clone(),
        OFF => DISABLED.clone(),
        css => parse_features(css).unwrap_or_default(),
    }
}

/// CSS font-feature-settings. An invalid declaration is ignored as a whole. The last value for a tag wins.
fn parse_features(css: &str) -> Option<FontFeatures> {
    let mut tags = BTreeMap::new();
    for entry in css.split(',') {
        let entry = entry.trim();
        let quote = entry.chars().next().filter(|ch| matches!(ch, '\'' | '"'))?;
        let (tag, value) = entry.strip_prefix(quote)?.split_once(quote)?;
        let value = match value.trim() {
            "" => 1,
            word if word.eq_ignore_ascii_case("on") => 1,
            word if word.eq_ignore_ascii_case("off") => 0,
            number => number.parse::<u16>().ok()? as u32,
        };
        tags.insert(tag.parse::<FontFeatureTag>().ok()?, value);
    }
    Some(FontFeatures::new(tags))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn default_code_family_has_four_embedded_faces_with_programming_ligatures() {
        let registry = config::registry::Registry::with_extensions(&[]);
        let family = &registry.property("editor.fontFamily").unwrap().default;
        let primary = family.as_str().unwrap().split(',').next().unwrap().trim_matches('\'');
        assert_eq!(primary, "JetBrains Mono");
        assert_eq!(registry.property("editor.fontLigatures").unwrap().default, true);
        for (data, (bold, italic)) in FACES.into_iter().zip([(false, false), (false, true), (true, false), (true, true)]) {
            let face = ttf_parser::Face::parse(data, 0).unwrap();
            assert!(face.names().into_iter().any(|name| name.name_id == ttf_parser::name_id::FAMILY && name.to_string().as_deref() == Some(primary)));
            assert!(face.is_monospaced());
            assert_eq!((face.is_bold(), face.is_italic()), (bold, italic));
            assert!(face.tables().gsub.unwrap().features.into_iter().any(|feature| feature.tag == ttf_parser::Tag::from_bytes(b"calt")));
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn core_text_shapes_operators_without_moving_code_columns() {
        use gpui::{Font, FontStyle, FontWeight, TextRun, TextSystem, WindowTextSystem, font, px};
        let system = TextSystem::new(gpui_platform::current_text_system());
        register(&system).unwrap();
        let text = WindowTextSystem::new(std::sync::Arc::new(system));
        let source = "-> == != <= >= =>";
        for weight in [FontWeight::NORMAL, FontWeight::BOLD] {
            for style in [FontStyle::Normal, FontStyle::Italic] {
                let shape = |value: Value| {
                    let font = Font { weight, style, features: features(&value), ..font("JetBrains Mono") };
                    let run = TextRun { len: source.len(), font, ..Default::default() };
                    text.layout_line(source, px(15.), &[run], None)
                };
                let on = shape(json!(true));
                let off = shape(json!(false));
                let glyphs = |line: &gpui::LineLayout| line.runs.iter().flat_map(|run| run.glyphs.iter().map(|glyph| glyph.id)).collect::<Vec<_>>();
                assert_ne!(glyphs(&on), glyphs(&off), "{weight:?} {style:?}");
                assert_eq!(glyphs(&on), glyphs(&shape(json!("'calt' on"))));
                for column in 0..=source.len() {
                    assert!((f32::from(on.x_for_index(column) - off.x_for_index(column))).abs() < 0.01, "column {column}");
                }
            }
        }
    }

    #[test]
    fn webviews_and_native_code_agree_on_ligatures() {
        for (value, flag) in [(Value::Null, 1), (json!(true), 1), (json!("true"), 1), (json!(false), 0), (json!("false"), 0), (json!(""), 0)] {
            assert_eq!(features(&value).tag_value_list(), &[(LIGA, flag), (FontFeatureTag::CALT, flag)]);
            assert_eq!(feature_settings(&value), if flag == 1 { ON } else { OFF });
        }
        let cv = FontFeatureTag::expect_valid(*b"cv01");
        let css = json!("'cv01' 2, \"liga\" OFF, 'cv01' 3");
        assert_eq!(features(&css).tag_value_list(), &[(cv, 3), (LIGA, 0)]);
        for input in ["normal", "'calt' off, 'broken'", "'calt' -1", "'calt\" 1", "'calt' 12px", "'🔥' on"] {
            assert_eq!(features(&json!(input)), FontFeatures::default());
        }
    }
}
