//! SourceKit can return no definitions while indexing, or have no client at all outside a configured build.
//! Only an explicit Go to Definition can fall back to a Swift declaration. Providers and hovers stay semantic.

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use config::configuration::Overrides;
use futures::future::{Either, select};
use gpui::{AppContext, Context, Task};
use regex::Regex;
use search::ripgrep::Cancellation;
use serde_json::{Value, json};

use super::{Location, Workbench};
use crate::editor::TextDocument;

const MAX_BYTES: usize = 2 * 1024 * 1024;
const MAX_RESULTS: usize = 64;

struct CancelOnDrop(Arc<Cancellation>);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

pub(super) fn with_fallback(task: Task<Vec<Location>>, current: impl Fn(&Workbench) -> bool + 'static, cx: &mut Context<Workbench>) -> Task<Vec<Location>> {
    cx.spawn(async move |wb, cx| {
        let links = task.await;
        if !links.is_empty() {
            return links;
        }
        let Ok(Some(source)) = wb.read_with(cx, |wb, _| current(wb).then(|| Source::at_cursor(wb)).flatten()) else { return links };
        let Some((symbol, mut local)) = cx.background_spawn(async move { source.lookup() }).await else { return links };
        // A member of a different receiver in this file is no better a match than one in another file.
        if symbol.receiver != Receiver::Other && !local.is_empty() {
            return local;
        }
        let Ok(Some(project)) = wb.read_with(cx, |wb, _| current(wb).then(|| Project::new(wb, &symbol.name)).flatten()) else { return local };
        let root = project.query.folder_queries[0].folder.clone();
        let valid = |wb: &Workbench| current(wb) && project_root(wb) == Some(&root);
        let cancellation = Arc::new(Cancellation::default());
        let _cancel = CancelOnDrop(cancellation.clone());
        let mut search = cx.background_spawn(async move { project.search(&symbol, &cancellation) });
        // Dropping a background task alone does not stop its ripgrep child.
        for _ in 0..20 {
            let timer = cx.background_executor().timer(Duration::from_millis(100));
            match select(search, timer).await {
                Either::Left((locations, _)) => {
                    if wb.read_with(cx, |wb, _| valid(wb)).unwrap_or(false) {
                        local.extend(locations.into_iter().take(MAX_RESULTS - local.len()));
                    }
                    return local;
                }
                Either::Right((_, pending)) => search = pending,
            }
            if !wb.read_with(cx, |wb, _| valid(wb)).unwrap_or(false) {
                break;
            }
        }
        links
    })
}

fn snapshot(document: &TextDocument, budget: usize) -> Option<String> {
    if document.lines.len() > 50_000 {
        return None;
    }
    document.lines.iter().try_fold(budget, |left, line| left.checked_sub(line.len() + 1))?;
    Some(document.lines.join("\n"))
}

struct Symbol {
    name: String,
    receiver: Receiver,
}

#[derive(PartialEq)]
enum Receiver {
    Implicit,
    ExplicitSelf,
    Other,
}

fn previous_word(text: &str) -> &str {
    text.trim_end().rsplit(|c: char| c != '_' && !c.is_alphanumeric()).next().unwrap_or_default()
}

struct Source {
    uri: Value,
    text: String,
    name: String,
    offset: usize,
}

impl Source {
    fn at_cursor(wb: &Workbench) -> Option<Self> {
        let editor = wb.editors.active()?;
        let doc = editor.document();
        if !matches!(doc.scheme.as_str(), "file" | "untitled") || doc.language_id != "swift" {
            return None;
        }
        let head = editor.selection().head;
        let word = doc.word_at(&wb.languages, head.line, head.column)?;
        let line = &doc.lines[head.line];
        let name: String = line.chars().skip(word.start).take(word.len()).collect();
        static IDENTIFIER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[\p{L}_][\p{L}_\p{N}\p{M}]*$").unwrap());
        if name.len() > 256 || !IDENTIFIER.is_match(&name) || name == "_" {
            return None;
        }
        let text = snapshot(&doc, MAX_BYTES)?;
        let start = doc.lines[..head.line].iter().map(|line| line.len() + 1).sum::<usize>();
        let offset = start + line.char_indices().nth(word.start)?.0;
        Some(Self { uri: doc.uri(), text, name, offset })
    }

    fn lookup(self) -> Option<(Symbol, Vec<Location>)> {
        let prefix = self.text[..self.offset].trim_end_matches('`').trim_end();
        let receiver = match prefix.strip_suffix('.') {
            None => Receiver::Implicit,
            Some(before) if matches!(previous_word(before), "self" | "Self") => Receiver::ExplicitSelf,
            Some(_) => Receiver::Other,
        };
        let symbol = Symbol { name: self.name, receiver };
        let locations = declarations(&self.text, &self.uri, &symbol, Some(self.offset))?;
        Some((symbol, locations))
    }
}

fn project_root(wb: &Workbench) -> Option<&Path> {
    let source = wb.editors.active()?.document();
    if source.scheme != "file" || !wb.workspace_trust.is_trusted() {
        return None;
    }
    wb.workspace()?.folder_of_resource("file", &source.path)?.local_path()
}

struct Project {
    query: search::query::Query,
    rg: PathBuf,
    buffers: HashMap<PathBuf, Option<String>>,
}

impl Project {
    fn new(wb: &Workbench, name: &str) -> Option<Self> {
        let source = wb.editors.active()?.document();
        let root = project_root(wb)?;
        let settings = wb.settings.lock().unwrap();
        let query = search::query::text_query(
            &json!({ "pattern": format!(r"\b{KEYWORDS}[ \t]+`?{}\b", regex::escape(name)), "isRegExp": true, "isCaseSensitive": true }),
            &[root.to_path_buf()],
            &json!({
                "includePattern": "**/*.swift", "excludePattern": "**/{.build,DerivedData,Pods,Carthage,node_modules,.git}/**",
                "ignoreSymlinks": true, "maxResults": MAX_RESULTS, "maxFileSize": MAX_BYTES,
                "previewOptions": { "matchLines": 1, "charsPerLine": 256 }
            }),
            &|folder, key| settings.get_value(Some(key), &Overrides { resource: Some(folder), ..Overrides::default() }).unwrap_or(Value::Null),
        );
        drop(settings);
        // Even a buffer too big to snapshot shadows the stale version on disk.
        let mut buffers = HashMap::from([(source.path.clone(), None)]);
        let mut budget = MAX_BYTES;
        for editor in wb.editors.all_editors() {
            let doc = editor.document();
            if doc.scheme == "file" && doc.language_id == "swift" && doc.path.starts_with(root) && editor.is_dirty() && !buffers.contains_key(&doc.path) {
                let text = snapshot(&doc, budget);
                budget -= text.as_ref().map_or(0, String::len);
                buffers.insert(doc.path.clone(), text);
            }
        }
        Some(Self { query, rg: search::ripgrep::rg_path(&wb.app_root), buffers })
    }

    fn search(self, symbol: &Symbol, cancellation: &Cancellation) -> Vec<Location> {
        let root = &self.query.folder_queries[0].folder;
        if files::unc::check_unc_access(root).is_err() {
            return Vec::new();
        }
        let Ok(root) = root.canonicalize() else { return Vec::new() };
        let mut results = Vec::new();
        for (path, text) in &self.buffers {
            if let Some(text) = text && search::query::path_included_in_query(&self.query, path) {
                results.extend(declarations(text, &exthost::scan::file_uri(path), symbol, None).unwrap_or_default());
                if cancellation.is_cancelled() || results.len() >= MAX_RESULTS {
                    results.truncate(MAX_RESULTS);
                    return results;
                }
            }
        }
        // Ripgrep narrows the files. Check the full source so examples in block comments and multiline strings do not become definitions.
        let _ = search::text_search::search(&self.query, &self.rg, cancellation, &mut |path, _| {
            if !self.buffers.contains_key(path) && results.len() < MAX_RESULTS && !cancellation.is_cancelled()
                && let Some(text) = read_source(&root, path)
            {
                results.extend(declarations(&text, &exthost::scan::file_uri(path), symbol, None).unwrap_or_default());
            }
        });
        results.truncate(MAX_RESULTS);
        results
    }
}

fn read_source(root: &Path, path: &Path) -> Option<String> {
    let path = path.canonicalize().ok()?;
    if !path.starts_with(root) || !path.is_file() {
        return None;
    }
    let mut text = String::new();
    std::fs::File::open(path).ok()?.take(MAX_BYTES as u64 + 1).read_to_string(&mut text).ok()?;
    (text.len() <= MAX_BYTES).then_some(text)
}

const KEYWORDS: &str = "(?:class|struct|enum|actor|protocol|typealias|associatedtype|func|macro|let|var|case)";

/// A declaration inside a function or closure is visible only inside that block. Prefer the innermost enclosing
/// scope, keeping overloads for the usual multiple-definition picker. This does not infer receiver types.
fn declarations(text: &str, uri: &Value, symbol: &Symbol, cursor: Option<usize>) -> Option<Vec<Location>> {
    static TOKEN: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r##"//|/\*|#*(?:"""|")|[{{}}]|\b(?:extension|init|subscript|{KEYWORDS})\b"##)).unwrap());
    static NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[ \t]+`?([\p{L}_][\p{L}_\p{N}\p{M}]*)").unwrap());
    let mut blocks = Vec::new();
    let mut offsets = Vec::new();
    let mut nearest = None;
    let mut type_body = false;
    let mut signature = None;
    let mut conditional_binding = None;
    let mut local = false;
    let mut pos = 0;
    loop {
        // The user can ask for a definition before typing the closing braces.
        let (kind, start) = match TOKEN.find_at(text, pos) {
            Some(token) => {
                pos = token.end();
                (token.as_str(), token.start())
            }
            None if !blocks.is_empty() => {
                pos = text.len();
                ("}", pos)
            }
            None => break,
        };
        match kind {
            "{" => {
                blocks.push((start, offsets.len(), local, signature.take()));
                if let Some(binding) = conditional_binding.take() {
                    offsets.push(binding);
                }
                local |= !type_body;
                type_body = false;
            }
            "}" => {
                if let Some((start, first, parent, function)) = blocks.pop() {
                    if cursor.is_some_and(|at| start < at && at < pos) {
                        if nearest.is_none() && offsets.len() == first && symbol.receiver == Receiver::Implicit
                            && let Some(from) = function && let Some(offset) = parameter(&text[from..start], &symbol.name)
                        {
                            offsets.push(from + offset);
                        }
                        if symbol.receiver != Receiver::Other && nearest.is_none() && offsets.len() > first {
                            nearest = Some(first..offsets.len());
                        }
                    } else if local {
                        offsets.truncate(first);
                    }
                    local = parent;
                }
            }
            "//" | "/*" => {
                pos += comment_length(&text[pos..], kind == "//");
                if cursor.is_some_and(|at| (start..pos).contains(&at)) {
                    return None;
                }
            }
            marker if marker.ends_with('"') => {
                pos += string_length(&text[pos..], marker, cursor.and_then(|at| at.checked_sub(pos)))?;
            }
            keyword => {
                type_body = matches!(keyword, "class" | "struct" | "enum" | "actor" | "protocol" | "extension");
                signature = matches!(keyword, "func" | "init" | "subscript").then_some(pos);
                if matches!(keyword, "extension" | "init" | "subscript") || (local && keyword == "case") {
                    continue;
                }
                if let Some(id) = NAME.captures(&text[pos..]).and_then(|found| found.get(1))
                    && id.as_str() == symbol.name && offsets.len() < MAX_RESULTS
                {
                    let offset = pos + id.start();
                    if cursor == Some(offset) {
                        return None;
                    }
                    // In "if let value = value" the initializer still sees the enclosing declaration.
                    let prefix = text[..start].trim_end();
                    if matches!(keyword, "let" | "var") && (matches!(previous_word(prefix), "if" | "while") || conditional_binding.is_some() && prefix.ends_with(',')) {
                        if symbol.receiver == Receiver::Implicit && cursor.is_some_and(|at| at > offset) {
                            conditional_binding = Some(offset);
                        }
                    } else if !local || symbol.receiver == Receiver::Implicit && cursor.is_some_and(|at| at > offset || keyword == "func") {
                        offsets.push(offset);
                    }
                }
            }
        }
    }
    // Bindings deferred until a block opens can precede other hits in the source.
    let range = nearest.unwrap_or(0..offsets.len());
    let hits = &mut offsets[range];
    hits.sort_unstable();
    let mut line = 1;
    let mut previous = 0;
    let width = symbol.name.encode_utf16().count();
    Some(hits.iter().filter_map(|&offset| {
        let before = &text[..offset];
        line += before[previous..].bytes().filter(|b| *b == b'\n').count();
        previous = offset;
        let column = before.rsplit('\n').next()?.encode_utf16().count() + 1;
        Location::from_dto(&json!({ "uri": uri, "range": {
            "startLineNumber": line, "startColumn": column, "endLineNumber": line, "endColumn": column + width
        }}))
    }).collect())
}

/// As in swift.tmLanguage.json's declarations-parameter-list, the last name before the colon is the internal name.
fn parameter(signature: &str, name: &str) -> Option<usize> {
    static PARAMETER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*(?:`?[\p{L}_][\p{L}_\p{N}\p{M}]*`?\s+)?`?([\p{L}_][\p{L}_\p{N}\p{M}]*)`?\s*:").unwrap());
    let mut depth = 0;
    for (i, delimiter) in signature.match_indices(['(', ')', '[', ']', ',']) {
        match delimiter {
            "(" | "[" => depth += 1,
            ")" | "]" if depth <= 1 => break,
            ")" | "]" => depth -= 1,
            _ => {}
        }
        if depth == 1 && matches!(delimiter, "(" | ",")
            && let Some(id) = PARAMETER.captures(&signature[i + 1..]).and_then(|found| found.get(1))
            && id.as_str() == name
        {
            return Some(i + 1 + id.start());
        }
    }
    None
}

fn comment_length(rest: &str, single_line: bool) -> usize {
    if single_line {
        return rest.find('\n').unwrap_or(rest.len());
    }
    static COMMENT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"/\*|\*/").unwrap());
    let mut depth = 1;
    for delimiter in COMMENT.find_iter(rest) {
        if delimiter.as_str() == "/*" {
            depth += 1;
        } else {
            depth -= 1;
            if depth == 0 {
                return delimiter.end();
            }
        }
    }
    rest.len()
}

/// A Swift expression inside \(...), or \#(...) in a raw string, can be the source of a jump.
fn string_length(rest: &str, marker: &str, cursor: Option<usize>) -> Option<usize> {
    let hashes = marker.trim_end_matches('"');
    let quotes = &marker[hashes.len()..];
    let mut depth = 0;
    let mut skip = 0;
    for (i, ch) in rest.char_indices() {
        if cursor == Some(i) && depth == 0 {
            return None;
        }
        if i < skip {
            continue;
        }
        match ch {
            '\n' if quotes.len() == 1 => return Some(i),
            '\\' if rest[i + 1..].starts_with(hashes) => {
                let escaped = i + 1 + hashes.len();
                if rest[escaped..].starts_with('(') {
                    depth += 1;
                }
                skip = escaped + 1;
            }
            '(' if depth > 0 => depth += 1,
            ')' if depth > 0 => depth -= 1,
            '"' if depth == 0 && rest[i..].starts_with(quotes) && rest[i + quotes.len()..].starts_with(hashes) => return Some(i + marker.len()),
            _ => {}
        }
    }
    Some(rest.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn find(text: &str, name: &str) -> (usize, usize) {
        let offset = text.find('|').unwrap();
        let source = Source { uri: json!({ "scheme": "file", "path": "/Item.swift" }), text: text.replace('|', ""), name: name.into(), offset };
        let (_, locations) = source.lookup().unwrap();
        assert_eq!(locations.len(), 1);
        locations[0].range.start
    }

    fn definition(body: &str) -> (usize, usize) {
        find(&format!("struct Item {{\n    var value: Int\n{body}\n}}"), "value")
    }

    #[test]
    fn unfinished_scopes_resolve_the_last_binding_or_parameter() {
        let body = "func f(_ value: String??) {\n    if let value = value, let value = value {\n        print(|value)";
        assert_eq!(find(body, "value"), (2, 31));
        assert_eq!(find(&format!("{body} }} }}"), "value"), (2, 31));
        assert_eq!(find("let имя = 0\nfunc показать(_ имя: Int) {\n    print(|имя)", "имя"), (2, 17));
    }

    #[test]
    fn self_prefers_the_property_over_a_local() {
        assert_eq!(definition("    func use() {\n        let value = 1\n        print(|value)\n    }"), (4, 13));
        assert_eq!(definition("    func use() {\n        let value = 1\n        print(self.|value)\n    }"), (2, 9));
    }

    #[test]
    fn the_parameter_is_visible_by_its_internal_name_only_inside_its_body() {
        assert_eq!(definition("    init(initial value: Int) { self.value = |value }"), (3, 18));
        assert_eq!(definition("    func use(_ value: Int) {}\n    func read() -> Int { |value }"), (2, 9));
    }

    #[test]
    fn a_conditional_binding_shadows_a_parameter_only_inside_the_branch() {
        assert_eq!(definition("    func use(value: Int?) {\n        if let value = |value { print(value) }\n    }"), (3, 14));
        assert_eq!(definition("    func use(value: Int?) {\n        if let value = value { print(|value) }\n    }"), (4, 16));
        assert_eq!(definition("    func use(value: Int?) {\n        if let value = value {}\n        print(|value)\n    }"), (3, 14));
    }
}
