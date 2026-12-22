//! One lexer for both readers of a query: the check that refuses a write and the approval that breaks it into lines.
//! They cannot disagree about where a string or a comment ends.
use std::ops::Range;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Kind {
    Space,
    Comment,
    Quoted,
    /// A bare word, and whether a dot stands before it.
    Word {
        qualified: bool,
    },
    Mark(char),
}

pub(super) struct Piece {
    pub kind: Kind,
    pub range: Range<usize>,
}

/// A line of a query as the approval shows it: a part of the text, never a changed one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::workbench) struct Line {
    pub range: Range<usize>,
    pub indent: u8,
    /// What stands between the line before and this one, for a copied selection.
    pub gap: &'static str,
}

/// A subquery up to this long stays on its line.
const SHORT: usize = 64;

/// The text in pieces that cover it whole, or why it cannot be read.
pub(super) fn pieces(text: &str, engine: &str) -> Result<Vec<Piece>, String> {
    let mysql = matches!(engine, "mysql" | "mariadb");
    let postgres = engine == "postgres";
    let unterminated = || "Query refused: a quote or a comment is not closed.".to_owned();
    let mut pieces: Vec<Piece> = Vec::new();
    let mut qualified = false;
    let mut at = 0;
    while let Some(c) = text[at..].chars().next() {
        let rest = &text[at..];
        let dashes = rest
            .strip_prefix("--")
            .filter(|after| !mysql || after.is_empty() || after.starts_with(char::is_whitespace));
        let (kind, after) = if c.is_whitespace() {
            (Kind::Space, rest.trim_start())
        } else if dashes.is_some() || (mysql && c == '#') {
            (Kind::Comment, rest.find('\n').map_or("", |end| &rest[end..]))
        } else if let Some(mut after) = rest.strip_prefix("/*") {
            // MySQL runs the text of these comments.
            if after.starts_with('!') || after.starts_with("M!") {
                return Err("Query refused: executable comments are not allowed.".into());
            }
            let mut depth = 1;
            while depth > 0 {
                let close = after.find("*/").ok_or_else(unterminated)?;
                match after.find("/*").filter(|&open| postgres && open < close) {
                    Some(open) => (depth, after) = (depth + 1, &after[open + 2..]),
                    None => (depth, after) = (depth - 1, &after[close + 2..]),
                }
            }
            (Kind::Comment, after)
        } else if matches!(c, '\'' | '"' | '`') {
            // PostgreSQL reads backslashes only in E'…'. The prefix is the word right before the quote.
            let prefixed = pieces
                .last()
                .is_some_and(|last| matches!(last.kind, Kind::Word { .. }) && text[last.range.clone()].eq_ignore_ascii_case("e"));
            let escapes = c != '`' && (mysql || (postgres && c == '\'' && prefixed));
            (Kind::Quoted, after_quote(&rest[1..], c, escapes).ok_or_else(unterminated)?)
        } else if postgres
            && c == '$'
            && let Some(end) = rest[1..].find('$')
            && rest[1..1 + end].chars().all(|c| c.is_alphanumeric() || c == '_')
            && !rest[1..].starts_with(|c: char| c.is_ascii_digit())
        {
            let (tag, body) = rest.split_at(end + 2);
            (Kind::Quoted, body.split_once(tag).ok_or_else(unterminated)?.1)
        } else if c.is_alphanumeric() || c == '_' {
            let end = rest.find(|c: char| !(c.is_alphanumeric() || c == '_' || c == '$')).unwrap_or(rest.len());
            (Kind::Word { qualified }, &rest[end..])
        } else {
            (Kind::Mark(c), &rest[c.len_utf8()..])
        };
        if !matches!(kind, Kind::Space | Kind::Comment) {
            qualified = kind == Kind::Mark('.');
        }
        let end = text.len() - after.len();
        pieces.push(Piece { kind, range: at..end });
        at = end;
    }
    Ok(pieces)
}

/// The text after the closing quote. A doubled quote is a quote inside the literal.
fn after_quote(mut text: &str, quote: char, escapes: bool) -> Option<&str> {
    loop {
        let at = text.find(|c| c == quote || (escapes && c == '\\'))?;
        let after = &text[at + 1..];
        if text[at..].starts_with('\\') {
            let mut chars = after.chars();
            chars.next()?;
            text = chars.as_str();
        } else if let Some(next) = after.strip_prefix(quote) {
            text = next;
        } else {
            return Some(after);
        }
    }
}

/// The query's lines. One that its author broke, or that cannot be read, keeps its own.
pub(in crate::workbench) fn lines(text: &str, engine: &str) -> Vec<Line> {
    if !text.contains('\n')
        && text.len() > SHORT
        && engine != "mongodb"
        && let Ok(pieces) = pieces(text, engine)
    {
        return broken(text, &pieces);
    }
    let mut start = 0;
    let line = |part: &str| {
        let range = start..start + part.trim_end_matches('\r').len();
        let gap = if start == 0 { "" } else { "\n" };
        start += part.len() + 1;
        Line { range, indent: 0, gap }
    };
    text.split('\n').map(line).collect()
}

fn broken(text: &str, pieces: &[Piece]) -> Vec<Line> {
    let code: Vec<&Piece> = pieces.iter().filter(|piece| !matches!(piece.kind, Kind::Space | Kind::Comment)).collect();
    let word = |index: usize| {
        let piece = code.get(index)?;
        matches!(piece.kind, Kind::Word { qualified: false }).then(|| text[piece.range.clone()].to_uppercase())
    };
    let is = |index: usize, words: &[&str]| word(index).is_some_and(|found| words.contains(&found.as_str()));
    const JOINS: [&str; 7] = ["NATURAL", "LEFT", "RIGHT", "FULL", "INNER", "CROSS", "OUTER"];
    // Each open parenthesis, and whether it holds a query on lines of its own.
    let mut open: Vec<bool> = Vec::new();
    let mut breaks: Vec<(usize, u8)> = Vec::new();
    let indent = |open: &[bool]| open.iter().filter(|&&broken| broken).count().min(8) as u8;
    for index in 0..code.len() {
        match code[index].kind {
            Kind::Mark('(') => {
                let query = is(index + 1, &["SELECT", "WITH"]) && open.iter().all(|&broken| broken);
                let long = query && closing(&code, index).is_none_or(|close| code[close].range.end - code[index].range.start > SHORT);
                open.push(long);
                if long {
                    breaks.push((code[index + 1].range.start, indent(&open)));
                }
            }
            Kind::Mark(')') => {
                if open.pop() == Some(true) {
                    breaks.push((code[index].range.start, indent(&open)));
                }
            }
            Kind::Word { qualified: false } if index > 0 && open.last() != Some(&false) => {
                let mut join = index;
                while is(join, &JOINS) {
                    join += 1;
                }
                let clause = is(index, &["FROM", "WHERE", "HAVING", "LIMIT", "OFFSET", "WINDOW", "UNION", "EXCEPT", "INTERSECT"])
                    || (is(index, &["SELECT"]) && code[index - 1].kind != Kind::Mark('('))
                    || (is(index, &["GROUP", "ORDER"]) && is(index + 1, &["BY"]))
                    || (is(join, &["JOIN"]) && !is(index - 1, &JOINS));
                // IS DISTINCT FROM compares two values.
                if clause && !(is(index, &["FROM"]) && is(index - 1, &["DISTINCT"])) {
                    breaks.push((code[index].range.start, indent(&open)));
                }
            }
            _ => (),
        }
    }
    let mut lines = vec![Line {
        range: 0..text.len(),
        indent: 0,
        gap: "",
    }];
    for (at, indent) in breaks {
        let Some(last) = lines.last_mut() else { continue };
        let end = text[..at].trim_end().len();
        if end <= last.range.start {
            continue;
        }
        last.range.end = end;
        lines.push(Line {
            range: at..text.len(),
            indent,
            gap: if end < at { " " } else { "" },
        });
    }
    lines
}

fn closing(code: &[&Piece], open: usize) -> Option<usize> {
    let mut depth = 0;
    (open..code.len()).find(|&index| {
        match code[index].kind {
            Kind::Mark('(') => depth += 1,
            Kind::Mark(')') => depth -= 1,
            _ => (),
        }
        depth == 0
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shown(text: &str, engine: &str) -> Vec<String> {
        let lines = lines(text, engine);
        let mut joined = String::new();
        for line in &lines {
            joined.push_str(line.gap);
            joined.push_str(&text[line.range.clone()]);
        }
        let squeezed = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
        assert_eq!(squeezed(&joined), squeezed(text), "nothing but the space between lines changes");
        lines
            .iter()
            .map(|line| " ".repeat(line.indent as usize * 2) + &text[line.range.clone()])
            .collect()
    }

    #[test]
    fn a_long_query_breaks_before_its_clauses() {
        let text = "SELECT c.name, sum(o.total) AS total FROM customers c LEFT OUTER JOIN orders o ON o.customer = c.id WHERE extract(year from o.placed) = 2026 GROUP BY c.name ORDER BY total DESC LIMIT 10";
        assert_eq!(
            shown(text, "postgres"),
            [
                "SELECT c.name, sum(o.total) AS total",
                "FROM customers c",
                "LEFT OUTER JOIN orders o ON o.customer = c.id",
                "WHERE extract(year from o.placed) = 2026",
                "GROUP BY c.name",
                "ORDER BY total DESC",
                "LIMIT 10"
            ]
        );
        let nested = "with paid as (select customer, sum(total) as total from orders where state = 'paid' group by customer) select * from paid where total > (select avg(total) from paid)";
        assert_eq!(
            shown(nested, "sqlite"),
            [
                "with paid as (",
                "  select customer, sum(total) as total",
                "  from orders",
                "  where state = 'paid'",
                "  group by customer",
                ")",
                "select *",
                "from paid",
                "where total > (select avg(total) from paid)"
            ]
        );
    }

    #[test]
    fn strings_comments_and_names_are_never_broken() {
        let text = "select 'a from b where c' as \"order by\", t.from, left(x, 2), a is distinct from b /* limit 1 where */ from \"group by\" t union all select $q$ from x $q$";
        assert_eq!(
            shown(text, "postgres"),
            [
                "select 'a from b where c' as \"order by\", t.from, left(x, 2), a is distinct from b /* limit 1 where */",
                "from \"group by\" t",
                "union all",
                "select $q$ from x $q$"
            ]
        );
        assert_eq!(
            shown(r"select 'it\'s from here', a_rather_long_column_name, another_one from t", "mysql").len(),
            2
        );
    }

    #[test]
    fn a_query_that_is_short_broken_already_or_unreadable_stays_as_it_is() {
        for text in [
            "select 1 from t where x",
            "select 1\n  from t\n\nwhere x and a_very_long_condition_that_goes_on_and_on_for_a_while from y",
            "select 'open from the start of a very long literal that never ends where nothing closes it",
        ] {
            assert_eq!(shown(text, "sqlite"), text.split('\n').collect::<Vec<_>>());
        }
        let filter = format!("{{\"state\":\"{}\"}}", "from where ".repeat(10));
        assert_eq!(shown(&filter, "mongodb"), [filter.clone()]);
    }
}
