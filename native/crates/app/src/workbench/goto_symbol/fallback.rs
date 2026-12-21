//! Explicit Go to Definition can use the outline and local declarations while a language server is unavailable.
//! Providers, API calls and hovers stay semantic.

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

use super::declarations::{Pattern, Syntax, accepts_kind, is_call};
use super::{Candidate, DEFINITION, Location, Workbench, swift};
use crate::editor::TextDocument;
use crate::languages::{LanguageFiles, PLAINTEXT};
use crate::outline_model::{OutlineModel, Range};

const MAX_BYTES: usize = 2 * 1024 * 1024;
pub(super) const MAX_RESULTS: usize = 64;

/// Held with the navigation task so losing trust can stop ripgrep before another executor poll.
#[derive(Default)]
pub(super) struct CancelOnDrop(Arc<Cancellation>);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

pub(super) fn enabled(wb: &Workbench, doc: &TextDocument) -> bool {
    let language = doc.language_id.as_str();
    if !matches!(doc.scheme.as_str(), "file" | "untitled") || language == PLAINTEXT || !wb.languages.is_registered(language) {
        return false;
    }
    // SourceKit and rust-analyzer can register before they have indexed the workspace.
    matches!(language, "swift" | "rust") || !has_provider(wb, doc)
}

pub(super) fn has_provider(wb: &Workbench, doc: &TextDocument) -> bool {
    !wb.language_features.ordered(DEFINITION.register, &Candidate { uri: &doc.uri(), language: &doc.language_id }).is_empty()
}

pub(super) fn with_fallback(task: Task<Vec<Location>>, current: impl Fn(&Workbench) -> bool + 'static, cancel: &CancelOnDrop, cx: &mut Context<Workbench>) -> Task<Vec<Location>> {
    let cancellation = cancel.0.clone();
    cx.spawn(async move |wb, cx| {
        let links = task.await;
        if !links.is_empty() || cancellation.is_cancelled() {
            return links;
        }
        let Ok(Some((source, outline))) = wb.update(cx, |wb, cx| {
            if !current(wb) {
                return None;
            }
            let source = Source::at_cursor(wb)?;
            let id = wb.editors.active()?.model_id;
            let outline = (source.syntax.is_some() && wb.has_document_symbol_provider(id)).then(|| wb.outline_model(id, cx));
            Some((source, outline))
        }) else { return links };
        // Reuse the model's shared request, but don't block navigation on a stalled provider.
        let outline = if let Some(outline) = outline
            && let Either::Left((model, _)) = select(outline, cx.background_executor().timer(Duration::from_millis(200))).await
        {
            model
        } else {
            None
        };
        if source.snapshot.is_none() && outline.is_none() {
            return links;
        }
        let (symbol, mut local) = cx.background_spawn(async move { source.lookup(outline) }).await;
        // A member of a different receiver in this file is no better a match than one in another file.
        if let Some(symbol) = symbol
            && (symbol.receiver == Receiver::Other || local.is_empty())
            && !cancellation.is_cancelled()
            && let Ok(Some(project)) = wb.read_with(cx, |wb, _| current(wb).then(|| Project::new(wb, &symbol)).flatten())
        {
            let root = project.query.folder_queries[0].folder.clone();
            let valid = |cx: &gpui::AsyncApp| wb.read_with(cx, |wb, _| current(wb) && project_root(wb) == Some(&root)).unwrap_or(false);
            let results = search_project(project, symbol, &cancellation, valid, cx).await;
            local.extend(results.into_iter().take(MAX_RESULTS - local.len()));
        }
        if local.len() == 1 || cancellation.is_cancelled() {
            return local;
        }
        // During a workspace reload rust-analyzer can return an empty list between two
        // correct replies. Give it one bounded retry before showing ambiguous matches.
        let can_retry = |wb: &Workbench| current(wb) && wb.editors.active().is_some_and(|editor| has_provider(wb, &editor.document()));
        if !wb.read_with(cx, |wb, _| can_retry(wb)).unwrap_or(false) {
            return local;
        }
        cx.background_executor().timer(Duration::from_millis(200)).await;
        let Ok(Some(retry)) = wb.update(cx, |wb, cx| {
            if cancellation.is_cancelled() || !can_retry(wb) {
                return None;
            }
            let editor = wb.editors.active()?;
            let position = Workbench::symbol_position(editor, editor.selection().head);
            Some(wb.provide_locations(DEFINITION, editor, position, false, cx))
        }) else { return local };
        match select(retry, cx.background_executor().timer(Duration::from_millis(500))).await {
            Either::Left((links, _)) if !links.is_empty() => links,
            _ => local,
        }
    })
}

async fn search_project(project: Project, symbol: Symbol, cancellation: &Arc<Cancellation>, valid: impl Fn(&gpui::AsyncApp) -> bool, cx: &gpui::AsyncApp) -> Vec<Location> {
    let token = cancellation.clone();
    let mut search = cx.background_spawn(async move { project.search(&symbol, &token) });
    // Dropping a background task alone does not stop its ripgrep child.
    for _ in 0..20 {
        let timer = cx.background_executor().timer(Duration::from_millis(100));
        match select(search, timer).await {
            Either::Left((locations, _)) => return if valid(cx) { locations } else { Vec::new() },
            Either::Right((_, pending)) => search = pending,
        }
        if !valid(cx) {
            break;
        }
    }
    cancellation.cancel();
    Vec::new()
}

fn snapshot(document: &TextDocument, budget: usize) -> Option<String> {
    if document.lines.len() > 50_000 {
        return None;
    }
    document.lines.iter().try_fold(budget, |left, line| left.checked_sub(line.len() + 1))?;
    Some(document.lines.join("\n"))
}

pub(super) struct Symbol {
    pub(super) name: String,
    pub(super) receiver: Receiver,
    pattern: Option<Pattern>,
}

impl Symbol {
    pub(super) fn new(text: &str, name: String, offset: usize, syntax: Option<Syntax>) -> Option<Self> {
        let prefix = text[..offset].trim_end_matches('`').trim_end();
        let receiver = match prefix.strip_suffix('.') {
            Some(before) if matches!(previous_word(before), "self" | "Self") => Receiver::ExplicitSelf,
            Some(before) if syntax.is_some() && previous_word(before) == "this" => Receiver::ExplicitSelf,
            Some(_) => Receiver::Other,
            None if syntax.is_some() && (prefix.ends_with("::") || prefix.ends_with("->")) => Receiver::Other,
            None => Receiver::Implicit,
        };
        let pattern = match syntax {
            Some(syntax) => Some(Pattern::new(syntax, &name, text[offset + name.len()..].trim_start())?),
            None => None,
        };
        Some(Self { name, receiver, pattern })
    }

    fn declarations(&self, text: &str, uri: &Value, cursor: Option<usize>) -> Option<Vec<Location>> {
        match &self.pattern {
            Some(pattern) => Some(locations(text, uri, &self.name, &pattern.offsets(text, cursor)?)),
            None => swift::declarations(text, uri, self, cursor),
        }
    }
}

#[derive(PartialEq)]
pub(super) enum Receiver {
    Implicit,
    ExplicitSelf,
    Other,
}

pub(super) fn previous_word(text: &str) -> &str {
    text.trim_end().rsplit(|c: char| c != '_' && !c.is_alphanumeric()).next().unwrap_or_default()
}

struct Source {
    uri: Value,
    name: String,
    word: Range,
    call: bool,
    snapshot: Option<(String, usize)>,
    syntax: Option<Syntax>,
}

impl Source {
    fn at_cursor(wb: &Workbench) -> Option<Self> {
        let editor = wb.editors.active()?;
        let doc = editor.document();
        let head = editor.selection().head;
        let word = doc.word_at(&wb.languages, head.line, head.column).filter(|word| !word.is_empty())?;
        let line = &doc.lines[head.line];
        let start = line.char_indices().nth(word.start)?.0;
        let name: String = line[start..].chars().take(word.len()).collect();
        let column = line[..start].encode_utf16().count() + 1;
        let word = Range::new(head.line + 1, column, head.line + 1, column + name.encode_utf16().count());
        let call = is_call(line[start + name.len()..].trim_start());
        // A provider may understand identifiers outside the lexical grammar or documents beyond the snapshot limit.
        static IDENTIFIER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[\p{L}_][\p{L}_\p{N}\p{M}]*$").unwrap());
        let snapshot = if name.len() <= 256 && IDENTIFIER.is_match(&name) && name != "_" {
            snapshot(&doc, MAX_BYTES).map(|text| (text, start + doc.lines[..head.line].iter().map(|line| line.len() + 1).sum::<usize>()))
        } else {
            None
        };
        if snapshot.is_none()
            && (doc.language_id == "swift" || matches!(doc.tokens.stored_token_type_at(&doc.lines, head.line, start), textmate::StandardTokenType::String | textmate::StandardTokenType::Comment))
        {
            return None;
        }
        let syntax = (doc.language_id != "swift").then(|| Syntax::new(wb.languages.comments(&doc.language_id)));
        Some(Self { uri: doc.uri(), name, word, call, snapshot, syntax })
    }

    fn lookup(self, outline: Option<OutlineModel>) -> (Option<Symbol>, Vec<Location>) {
        let exact: Vec<_> = outline.into_iter().flat_map(|model| model.as_list_of_document_symbols())
            .filter(|entry| entry.name == self.name && accepts_kind(self.call, entry.kind))
            .filter(|entry| !entry.selection_range.contains(self.word.start) && !self.word.contains(entry.selection_range.start))
            .take(MAX_RESULTS)
            .filter_map(|entry| location(&self.uri, entry.selection_range.start, entry.selection_range.end)).collect();
        let Some((text, offset)) = self.snapshot else { return (None, exact) };
        let Some(symbol) = Symbol::new(&text, self.name, offset, self.syntax) else { return (None, exact) };
        // Reject the cursor in a literal, a comment or the declaration itself even if an outline has the same name.
        let Some(local) = symbol.declarations(&text, &self.uri, Some(offset)) else { return (None, Vec::new()) };
        (Some(symbol), if exact.is_empty() { local } else { exact })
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
    files: LanguageFiles,
    buffers: HashMap<PathBuf, Option<String>>,
}

impl Project {
    fn new(wb: &Workbench, symbol: &Symbol) -> Option<Self> {
        let source = wb.editors.active()?.document();
        let root = project_root(wb)?;
        let settings = wb.settings.lock().unwrap();
        let associations = settings.get_value(Some("files.associations"), &Overrides::default()).unwrap_or_default();
        let files = wb.languages.files_for(&source.language_id, associations);
        let include = files.patterns();
        if include.is_empty() {
            return None;
        }
        let pattern = match &symbol.pattern {
            Some(pattern) => pattern.query.clone(),
            None => format!(r"\b{}[ \t]+`?{}\b", swift::KEYWORDS, regex::escape(&symbol.name)),
        };
        let query = search::query::text_query(
            &json!({ "pattern": pattern, "isRegExp": true, "isCaseSensitive": true }),
            &[root.to_path_buf()],
            &json!({
                "includePattern": include, "ignoreGlobCase": true, "excludePattern": "**/{.build,DerivedData,Pods,Carthage,node_modules,target,.git}/**",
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
            if doc.scheme == "file" && doc.path.starts_with(root) && editor.is_dirty() && !buffers.contains_key(&doc.path) {
                let text = if doc.language_id == source.language_id { snapshot(&doc, budget) } else { None };
                budget -= text.as_ref().map_or(0, String::len);
                buffers.insert(doc.path.clone(), text);
            }
        }
        Some(Self { query, rg: search::ripgrep::rg_path(&wb.app_root), files, buffers })
    }

    fn search(self, symbol: &Symbol, cancellation: &Cancellation) -> Vec<Location> {
        let root = &self.query.folder_queries[0].folder;
        if cancellation.is_cancelled() || files::unc::check_unc_access(root).is_err() {
            return Vec::new();
        }
        let Ok(root) = root.canonicalize() else { return Vec::new() };
        let mut results = Vec::new();
        for (path, text) in &self.buffers {
            if let Some(text) = text && self.files.matches(path) && search::query::path_included_in_query(&self.query, path) {
                results.extend(symbol.declarations(text, &exthost::scan::file_uri(path), None).unwrap_or_default());
                if cancellation.is_cancelled() || results.len() >= MAX_RESULTS {
                    results.truncate(MAX_RESULTS);
                    return results;
                }
            }
        }
        // Ripgrep narrows the files. Check the full source so examples in block comments and multiline strings do not become definitions.
        let _ = search::text_search::search(&self.query, &self.rg, cancellation, &mut |path, _| {
            if !self.buffers.contains_key(path) && results.len() < MAX_RESULTS && !cancellation.is_cancelled() && self.files.matches(path)
                && let Some(text) = read_source(&root, path)
            {
                results.extend(symbol.declarations(&text, &exthost::scan::file_uri(path), None).unwrap_or_default());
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

pub(super) fn locations(text: &str, uri: &Value, name: &str, hits: &[usize]) -> Vec<Location> {
    let mut line = 1;
    let mut previous = 0;
    let width = name.encode_utf16().count();
    hits.iter().filter_map(|&offset| {
        let before = &text[..offset];
        line += before[previous..].bytes().filter(|b| *b == b'\n').count();
        previous = offset;
        let column = before.rsplit('\n').next()?.encode_utf16().count() + 1;
        location(uri, (line, column), (line, column + width))
    }).collect()
}

fn location(uri: &Value, start: (usize, usize), end: (usize, usize)) -> Option<Location> {
    Location::from_dto(&json!({ "uri": uri, "range": {
        "startLineNumber": start.0, "startColumn": start.1, "endLineNumber": end.0, "endColumn": end.1
    }}))
}

pub(super) fn comment_length(rest: &str, single_line: bool) -> usize {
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
