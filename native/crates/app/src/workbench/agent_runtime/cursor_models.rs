//! The models of Cursor's list. It has an ID for each level of reasoning, and the menu shows them as one model.
use super::*;
use std::collections::{HashMap, HashSet};

/// From the least. The first stands for an ID without a level.
const LEVELS: [&str; 8] = ["", "none", "minimal", "low", "medium", "high", "xhigh", "max"];
const BARE: usize = 0;
const MEDIUM: usize = 4;
const HIGH: usize = 5;
const XHIGH: usize = 6;

struct Row {
    id: String,
    /// Empty where the list has only an ID.
    name: String,
}

/// `auto - Auto (current)` lines between a title and a tip.
pub(super) fn parse(list: &str) -> Vec<Model> {
    let mut rows: Vec<Row> = Vec::new();
    let mut seen = HashSet::new();
    let mut listed = false;
    for line in list.lines().map(str::trim) {
        if line.starts_with("Tip:") {
            break;
        }
        if line.starts_with("Available models") {
            listed = true;
            continue;
        }
        let (id, name) = match line.split_once(" - ") {
            Some((id, name)) => (id.trim().to_owned(), clean(name)),
            None if listed => (clean(line), String::new()),
            None => continue,
        };
        if valid_model(&id) && seen.insert(id.clone()) {
            rows.push(Row { id, name });
        }
    }
    group(&rows)
}

/// The text without invisible characters and the mark of the current or the default model.
fn clean(text: &str) -> String {
    let hidden = |c: char| c.is_control() || matches!(c, '\u{ad}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2064}' | '\u{feff}');
    let text: String = text.chars().filter(|c| !hidden(*c)).collect();
    let mut rest = text.trim();
    while let Some((before, mark)) = rest.strip_suffix(')').and_then(|rest| rest.rsplit_once('(')) {
        if !mark.split(',').all(|word| matches!(word.trim(), "current" | "default")) {
            break;
        }
        rest = before.trim_end();
    }
    rest.chars().take(60).collect()
}

/// The ID without the last word that is a level, and that level.
fn split_level(id: &str) -> Option<(String, usize)> {
    let (mut found, mut at, mut before) = (None, 0, (0, ""));
    for word in id.split('-') {
        let level = LEVELS.iter().position(|level| *level == word).filter(|level| at > 0 && *level != BARE);
        if let Some(level) = level {
            let extra = level == HIGH && before.0 > 0 && before.1 == "extra";
            found = Some(if extra { (before.0, at + word.len(), XHIGH) } else { (at, at + word.len(), level) });
        }
        before = (at, word);
        at += word.len() + 1;
    }
    found.map(|(start, end, level)| (format!("{}{}", &id[..start - 1], &id[end..]), level))
}

/// The name without the words of the level, if it has them.
fn without_level(name: &str, level: usize) -> Option<String> {
    let mut words: Vec<_> = name.split_whitespace().collect();
    let is = |word: &str, other: &str| word.eq_ignore_ascii_case(other);
    let pair = (level == XHIGH).then(|| words.windows(2).rposition(|pair| is(pair[0], "extra") && is(pair[1], "high"))).flatten();
    let range = match pair {
        Some(at) => at..at + 2,
        None => {
            let at = words.iter().rposition(|word| is(word, LEVELS[level]) || level == XHIGH && (is(word, "x-high") || is(word, "extra-high")))?;
            at..at + 1
        }
    };
    words.drain(range);
    Some(words.join(" ")).filter(|name| !name.is_empty())
}

/// One model for the rows that differ only in the level, in the place of the first of them.
fn group(rows: &[Row]) -> Vec<Model> {
    let split: Vec<_> = rows.iter().map(|row| split_level(&row.id)).collect();
    let families: HashSet<&str> = split.iter().flatten().map(|(family, _)| family.as_str()).collect();
    let mut members: HashMap<&str, Vec<(usize, &Row)>> = HashMap::with_capacity(families.len());
    let mut keys = Vec::with_capacity(rows.len());
    for (row, split) in rows.iter().zip(&split) {
        // In `gpt-5.1-codex-max` next to `gpt-5.1-codex-max-high`, `max` is a part of the name.
        let (family, level) = match split {
            Some((family, level)) if !families.contains(row.id.as_str()) => (family.as_str(), *level),
            _ => (row.id.as_str(), BARE),
        };
        let known = members.entry(family).or_default();
        // A second ID of a level has no place among the levels.
        let single = known.iter().any(|(other, _)| *other == level);
        if !single {
            known.push((level, row));
        }
        keys.push((!single).then_some(family));
    }
    let mut models = Vec::with_capacity(members.len());
    for (row, family) in rows.iter().zip(keys) {
        let levels = match family {
            Some(family) => members.get_mut(family),
            None => None,
        };
        match (family, levels) {
            // The first of them has taken the others along.
            (_, Some(levels)) if levels.is_empty() => {}
            (Some(family), Some(levels)) if levels.len() > 1 => models.push(merged(family, std::mem::take(levels))),
            _ => models.push(model(row.id.clone(), if row.name.is_empty() { model_name(&row.id) } else { row.name.clone() })),
        }
    }
    models
}

fn merged(family: &str, mut levels: Vec<(usize, &Row)>) -> Model {
    let find = |wanted: usize| levels.iter().find(|(level, _)| *level == wanted);
    // The list leaves the level out of the name of the model's own choice.
    let unnamed = || levels.iter().find(|(level, row)| !row.name.is_empty() && without_level(&row.name, *level).is_none());
    let usual = *find(BARE).or_else(unnamed).or_else(|| find(MEDIUM)).or_else(|| find(HIGH)).unwrap_or(&levels[0]);
    let name = std::iter::once(&usual).chain(levels.iter()).find(|(_, row)| !row.name.is_empty());
    let name = name.map(|(level, row)| without_level(&row.name, *level).unwrap_or_else(|| row.name.clone()));
    let mut model = model(usual.1.id.clone(), name.unwrap_or_else(|| model_name(family)));
    levels.sort_unstable_by_key(|(level, _)| *level);
    model.efforts = levels.iter().map(|(level, _)| LEVELS[*level].to_owned()).collect();
    model.variants = levels.iter().map(|(_, row)| row.id.clone()).collect();
    model
}

fn model(id: String, name: String) -> Model {
    Model {
        id,
        name,
        description: String::new(),
        generation: Generation::Latest,
        efforts: Vec::new(),
        variants: Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Parts of a real list.
    const LIST: &str = "Available models

auto - Auto (current, default)
gpt-5.3-codex-low - Codex 5.3 Low
gpt-5.3-codex-low-fast - Codex 5.3 Low Fast
gpt-5.3-codex - Codex 5.3
gpt-5.3-codex-fast - Codex 5.3 Fast
gpt-5.3-codex-xhigh - Codex 5.3 Extra High (current)
gpt-5.3-codex-xhigh-fast - Codex 5.3 Extra High Fast
claude-fable-5-thinking-high - Claude Fable 5 1M Thinking (NO ZDR)
claude-fable-5-thinking-xhigh - Claude Fable 5 1M Extra High Thinking (NO ZDR)
claude-fable-5-thinking-low - Claude Fable 5 1M Low Thinking (NO ZDR)
grok-4.7-low-fast - Grok 4.7 Low Fast\u{200b}\u{200b}
grok-4.7-high-fast - Grok 4.7 High Fast\u{200b}\u{200b}
gpt-5.5-high - GPT-5.5 1M High
gpt-5.5-medium - GPT-5.5 1M
gpt-5.5-none - GPT-5.5 1M None
gpt-5.5-extra-high - GPT-5.5 1M Extra High
claude-4.6-opus-max-thinking - Claude Opus 4.6 1M Max Thinking
claude-4.6-opus-high-thinking - Claude Opus 4.6 1M Thinking
claude-4.6-opus-max - Claude Opus 4.6 1M Max
claude-4.6-opus-high - Claude Opus 4.6 1M
claude-4.5-opus-high - Claude Opus 4.5
claude-haiku-5-5-low - Claude Haiku 5.5 Low No Thinking
claude-haiku-5-5-medium - Claude Haiku 5.5 Medium No Thinking
claude-haiku-5-5-thinking-low - Claude Haiku 5.5 Low
claude-haiku-5-5-thinking-high - Claude Haiku 5.5 High
aws-bedrock-ergo-1-0-medium - Amazon Ergo 300K Medium

Tip: use --model <id> (or /model <id> in interactive mode) to switch.
";

    /// `id: name [level=id ...]` of each row of the menu.
    fn shown(list: &str) -> Vec<String> {
        let row = |model: &Model| {
            assert_eq!(model.efforts.len(), model.variants.len());
            let levels: Vec<_> = model.efforts.iter().zip(&model.variants).map(|(level, id)| format!("{level}={id}")).collect();
            format!("{}: {} [{}]", model.id, model.name, levels.join(" "))
        };
        parse(list).iter().map(row).collect()
    }

    fn reachable(models: &[Model]) -> Vec<&str> {
        models.iter().flat_map(|model| if model.variants.is_empty() { std::slice::from_ref(&model.id) } else { &model.variants }).map(String::as_str).collect()
    }

    #[test]
    fn a_family_is_one_model_with_the_levels_of_the_list() {
        assert_eq!(
            shown(LIST),
            [
                "auto: Auto []",
                "gpt-5.3-codex: Codex 5.3 [=gpt-5.3-codex low=gpt-5.3-codex-low xhigh=gpt-5.3-codex-xhigh]",
                "gpt-5.3-codex-fast: Codex 5.3 Fast [=gpt-5.3-codex-fast low=gpt-5.3-codex-low-fast xhigh=gpt-5.3-codex-xhigh-fast]",
                "claude-fable-5-thinking-high: Claude Fable 5 1M Thinking (NO ZDR) [low=claude-fable-5-thinking-low high=claude-fable-5-thinking-high xhigh=claude-fable-5-thinking-xhigh]",
                "grok-4.7-high-fast: Grok 4.7 Fast [low=grok-4.7-low-fast high=grok-4.7-high-fast]",
                "gpt-5.5-medium: GPT-5.5 1M [none=gpt-5.5-none medium=gpt-5.5-medium high=gpt-5.5-high xhigh=gpt-5.5-extra-high]",
                "claude-4.6-opus-high-thinking: Claude Opus 4.6 1M Thinking [high=claude-4.6-opus-high-thinking max=claude-4.6-opus-max-thinking]",
                "claude-4.6-opus-high: Claude Opus 4.6 1M [high=claude-4.6-opus-high max=claude-4.6-opus-max]",
                "claude-4.5-opus-high: Claude Opus 4.5 []",
                "claude-haiku-5-5-medium: Claude Haiku 5.5 No Thinking [low=claude-haiku-5-5-low medium=claude-haiku-5-5-medium]",
                "claude-haiku-5-5-thinking-high: Claude Haiku 5.5 [low=claude-haiku-5-5-thinking-low high=claude-haiku-5-5-thinking-high]",
                "aws-bedrock-ergo-1-0-medium: Amazon Ergo 300K Medium []",
            ]
        );
        let models = parse(LIST);
        let mut ids = reachable(&models);
        let mut listed: Vec<_> = LIST.lines().filter_map(|line| line.split_once(" - ")).map(|(id, _)| id).collect();
        ids.sort_unstable();
        listed.sort_unstable();
        assert_eq!(ids, listed, "each ID once and no other");
    }

    #[test]
    fn a_level_that_is_a_part_of_the_name_stays_there() {
        assert_eq!(shown("gpt-5.1-codex-max - GPT-5.1 Codex Max\ngpt-5.1-codex-mini - GPT-5.1 Codex Mini"), ["gpt-5.1-codex-max: GPT-5.1 Codex Max []", "gpt-5.1-codex-mini: GPT-5.1 Codex Mini []"]);
        assert_eq!(
            shown("gpt-5.1-codex-max - GPT-5.1 Codex Max\ngpt-5.1-codex-max-high - GPT-5.1 Codex Max High\ngpt-5.1-codex-high - GPT-5.1 Codex High"),
            ["gpt-5.1-codex-max: GPT-5.1 Codex Max [=gpt-5.1-codex-max high=gpt-5.1-codex-max-high]", "gpt-5.1-codex-high: GPT-5.1 Codex High []"]
        );
    }

    #[test]
    fn a_second_id_of_a_level_is_a_row_of_its_own() {
        assert_eq!(shown("a-xhigh - A Extra High\na-extra-high - A Extra High Again"), ["a-xhigh: A Extra High []", "a-extra-high: A Extra High Again []"]);
        assert_eq!(
            shown("a-xhigh - A Extra High\na-extra-high - A Extra High Again\na-low - A Low"),
            ["a-xhigh: A [low=a-low xhigh=a-xhigh]", "a-extra-high: A Extra High Again []"]
        );
    }

    #[test]
    fn rows_without_a_name_count_only_inside_the_list() {
        let list = "Loading\nAvailable models\n\nauto (default)\ngpt-5.2-low\ngpt-5.2-high\nauto - Twice\n--config - Bad\nTip: use --model\nafter\n";
        assert_eq!(shown(list), ["auto: auto []", "gpt-5.2-high: GPT-5.2 [low=gpt-5.2-low high=gpt-5.2-high]"]);
        assert!(shown("Available models\n\nNo models available for this account.\n").is_empty());
    }
}
