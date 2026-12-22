//! A query as the user reads it: broken before its clauses, colored as the editor colors it, wrapped, and copied as
//! it was written.
use super::super::{HoverContent, HoverOptions, editor_options::FONT_FAMILY, editor_view::font_info::resolve_family};
use super::*;
use agent_runtime::{Query, QueryLine, Source, query_lines};
use gpui::{Div, ElementId, HighlightStyle, Role, StyledText};
use std::{cell::RefCell, ops::Range, rc::Rc};

/// As many as one approval shows.
const KEPT: usize = 8;

struct Colored {
    line: QueryLine,
    text: SharedString,
    styles: Vec<(Range<usize>, HighlightStyle)>,
}

type Shown = (SharedString, String, Rc<Vec<Colored>>);

/// The lines last shown, tokenized once until the theme changes.
#[derive(Default)]
pub(super) struct Queries(RefCell<Vec<Shown>>);

impl Queries {
    pub(super) fn clear(&self) {
        self.0.borrow_mut().clear();
    }
}

/// One of the texts a query consists of.
pub(super) struct Block {
    /// What it is, when there are several.
    pub label: Option<String>,
    pub engine: String,
    pub text: SharedString,
}

/// The inputs in their order, then the query over them.
pub(super) fn blocks(query: &Query, sources: &[Source]) -> Vec<Block> {
    let mut blocks = Vec::new();
    for input in &query.inputs {
        let Some(source) = sources.get(input.source) else { continue };
        let item = input.item.as_ref().map(|item| format!(" · {item}")).unwrap_or_default();
        blocks.push(Block {
            label: Some(format!("{} · {} · {}{item}", input.name, source.name, source.engine_label())),
            engine: source.engine.clone(),
            text: input.text.clone().into(),
        });
    }
    let joined = !blocks.is_empty();
    blocks.push(Block {
        label: joined.then(|| "Final Query · SQLite on This Computer".into()),
        engine: if joined {
            "sqlite".into()
        } else {
            sources.first().map(|source| source.engine.clone()).unwrap_or_default()
        },
        text: query.text.clone().into(),
    });
    blocks
}

/// The whole query as one text, for the steps and the clipboard.
pub(super) fn query_text(query: &Query, sources: &[Source]) -> String {
    let part = |block: Block| match block.label {
        Some(label) => format!("-- {label}\n{}", block.text),
        None => block.text.to_string(),
    };
    blocks(query, sources).into_iter().map(part).collect::<Vec<_>>().join("\n\n")
}

/// What a query reads, for a decision: the databases and the collection.
pub(super) fn source_line(query: &Query, sources: &[Source]) -> String {
    let item = query.item.as_ref().map(|item| format!(" · {item}")).unwrap_or_default();
    source_names(sources) + &item
}

/// The people's names of the databases a query reads.
pub(super) fn source_names(sources: &[Source]) -> String {
    sources.iter().map(|source| source.name.as_str()).collect::<Vec<_>>().join(" + ")
}

impl Workbench {
    fn agent_query_lines(&self, text: &SharedString, engine: &str) -> Rc<Vec<Colored>> {
        let kept = &self.agent_chat.queries.0;
        if let Some((_, _, lines)) = kept.borrow().iter().find(|(shown, of, _)| shown == text && of == engine) {
            return lines.clone();
        }
        let grammars = &self.languages.grammars;
        let grammar = match engine {
            "mongodb" => grammars.grammar("json"),
            "ozma" => grammars.grammar("funql").or_else(|| grammars.grammar("sql")),
            _ => grammars.grammar("sql"),
        };
        let known = grammar.is_some();
        let tokens = crate::syntax::Tokenization::new(grammar);
        let shown = query_lines(text, engine);
        let texts: Vec<String> = shown.iter().map(|line| text[line.range.clone()].to_owned()).collect();
        let lines: Vec<_> = shown
            .into_iter()
            .enumerate()
            .map(|(index, line)| Colored {
                line,
                // A tab is one character here, so a selection copies the text as it is.
                styles: tokens.token_styles(&self.theme, &texts, index, 1),
                text: texts[index].clone().into(),
            })
            .collect();
        let lines = Rc::new(lines);
        // The grammar comes with its extension, a moment after the window.
        if known {
            let mut kept = kept.borrow_mut();
            kept.truncate(KEPT - 1);
            kept.insert(0, (text.clone(), engine.to_owned(), lines.clone()));
        }
        lines
    }

    /// The boxes of `blocks`, whose texts are one selection of `surface`. The caller began it.
    pub(super) fn agent_query_blocks(&self, surface: &'static str, blocks: &[Block], window: &Window) -> Div {
        let muted = self.foreground_or("descriptionForeground");
        let hover = self.color("toolbar.hoverBackground");
        let family = resolve_family(&self.global_editor_option(&FONT_FAMILY), window);
        let mut list = div().flex().flex_col().gap(px(8.));
        for (index, block) in blocks.iter().enumerate() {
            let mut code = div()
                .id(("agents-query", index))
                .debug_selector(move || if index == 0 { "agents-query".into() } else { format!("agents-query-{index}") })
                .role(Role::Group)
                .aria_label(block.label.clone().unwrap_or_else(|| "Query".into()))
                .p_2()
                .rounded(px(self.ui_radius(6.)))
                .bg(self.color("textCodeBlock.background"))
                .font_family(family)
                .text_size(px(12.))
                .line_height(px(18.));
            for (row, colored) in self.agent_query_lines(&block.text, &block.engine).iter().enumerate() {
                let content = StyledText::new(colored.text.clone()).with_highlights(colored.styles.iter().cloned());
                let gap = if row > 0 || index == 0 { colored.line.gap } else { "\n\n" };
                let selection = self.selectable_text(surface, content.layout(), colored.text.clone(), gap);
                code = code.child(
                    div()
                        .relative()
                        .min_h(px(18.))
                        .ml(px(colored.line.indent as f32 * 14.))
                        .child(selection)
                        .child(content),
                );
            }
            let copy = block.text.clone();
            let label = block.label.clone().map(|label| {
                div()
                    .flex()
                    .items_center()
                    .min_h(px(22.))
                    .px(px(2.))
                    .text_size(px(12.))
                    .text_color(muted)
                    .child(div().flex_1().min_w_0().child(label))
                    .child(
                        div()
                            .id(("agents-query-copy", index))
                            .role(Role::Button)
                            .aria_label("Copy Query")
                            .flex_none()
                            .rounded(px(self.ui_radius(4.)))
                            .cursor_pointer()
                            .hover(move |button| button.bg(hover))
                            .child(self.icon("copy", 20., 13., muted))
                            .child(self.hover_target(
                                ElementId::from(("agents-query-copy", index)),
                                HoverContent::Text("Copy Query".into()),
                                HoverOptions::element(),
                            ))
                            .on_click(move |_, _, cx| cx.write_to_clipboard(gpui::ClipboardItem::new_string(copy.to_string()))),
                    )
            });
            list = list.child(div().min_w_0().children(label).child(code));
        }
        list
    }
}
