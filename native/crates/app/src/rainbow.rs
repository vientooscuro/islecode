//! IntelliJ's semantic highlighting (RainbowHighlighter.java, RainbowVisitor.java): each parameter and variable of a
//! function gets a color of its own from a spectrum. What is a variable comes from a language server's semantic tokens,
//! else from a tree-sitter parse; both run on the background over a mirror of the document (docs/editor.md).

mod language;
mod ranges;
mod scopes;
#[cfg(test)]
mod tests;

use std::collections::HashMap;
use std::ops::Range;
use std::sync::{Arc, Mutex, PoisonError};

use gpui::{Hsla, Rgba, rgb};
use treesitter::tree_sitter::Point;
use treesitter::{TextBuffer, TextRange, TextSource, TreeSitterTree};

use crate::editor::ContentChange;
use crate::semantic_tokens::SemanticTokensLegend;
use language::{Grammar, RainbowLanguage};
pub use ranges::{RainbowLines, RainbowRange};
use scopes::{Resolved, Scopes};

/// RainbowHighlighter.java `RAINBOW_COLORS_BETWEEN`.
const COLORS_BETWEEN: usize = 4;

/// The default of `rscode.semanticHighlighting.colors`.
const DEFAULT_STOPS: [u32; 5] = [0x529D52, 0xBE7070, 0x3D7676, 0xBE9970, 0x9D527C];
/// Sampled from IntelliJ's settings page: it moves these blends of the default stops away from gray by no rule that fits them all.
const DEFAULT_ADJUSTED: [(usize, u32); 8] = [(2, 0x8E5C1D), (3, 0x9F824E), (7, 0xA16964), (8, 0x797135), (9, 0x2D766D), (11, 0x3D876C), (12, 0x5BA944), (13, 0x9C9867)];

/// The colors names are given, in the order of IntelliJ's settings page.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Spectrum(Vec<Hsla>);

impl Spectrum {
    /// ColorGenerator.java `generateLinearColorSequence`: the stops with four blended colors between neighbours.
    pub fn new(stops: &[Rgba]) -> Self {
        let Some(&last) = stops.last() else { return Spectrum::default() };
        let blend = |from: f32, to: f32, step: usize| from + (to - from) * step as f32 / (COLORS_BETWEEN + 1) as f32;
        let segment = |pair: &[Rgba]| {
            let (from, to) = (pair[0], pair[1]);
            (0..=COLORS_BETWEEN).map(move |step| Rgba { r: blend(from.r, to.r, step), g: blend(from.g, to.g, step), b: blend(from.b, to.b, step), a: blend(from.a, to.a, step) })
        };
        let mut colors: Vec<Hsla> = stops.windows(2).flat_map(segment).chain([last]).map(Hsla::from).take(u8::MAX as usize).collect();
        if stops == DEFAULT_STOPS.map(rgb) {
            for (index, color) in DEFAULT_ADJUSTED {
                colors[index] = rgb(color).into();
            }
        }
        Spectrum(colors)
    }

    /// Keep explicit palettes intact. The built-in spectrum was sampled on a dark surface.
    pub fn for_light_background(stops: &[Rgba], background: Rgba) -> Self {
        let mut spectrum = Self::new(stops);
        if stops == DEFAULT_STOPS.map(rgb) {
            for color in &mut spectrum.0 {
                if let Some(adjusted) = crate::terminal::colors::ensure_contrast_ratio(background, Rgba::from(*color), 4.6) {
                    *color = adjusted.into();
                }
            }
        }
        spectrum
    }

    pub fn len(&self) -> usize {
        self.0.len()
    }

    pub fn color(&self, index: u8) -> Option<Hsla> {
        self.0.get(index as usize).copied()
    }
}

/// FNV-1a: the same color for a name in every session.
fn hash(name: &str) -> u64 {
    name.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| (hash ^ byte as u64).wrapping_mul(0x100_0000_01b3))
}

/// The colors one function's names have, kept for the next analysis: a new name never takes another's.
#[derive(Debug, Default)]
struct FunctionColors {
    /// Moved with the edits.
    start: usize,
    colors: Vec<(u64, u8)>,
}

impl FunctionColors {
    fn add_unseen(&mut self, old: &FunctionColors) {
        let seen = self.colors.len();
        let unseen = old.colors.iter().filter(|(name, _)| !self.colors[..seen].iter().any(|(known, _)| known == name)).copied().collect::<Vec<_>>();
        self.colors.extend(unseen);
    }

    /// Colors `names` (hashes, by first use): what `previous` gave, else the hash's color, else the next least used
    /// one. The steps are wide, as neighbours in the spectrum look alike.
    fn assign(start: usize, names: &[u64], previous: Option<&FunctionColors>, count: usize) -> FunctionColors {
        let mut used = vec![0u32; count];
        let kept = |name: &u64| previous.and_then(|previous| previous.colors.iter().find(|(known, _)| known == name)).map(|(_, color)| *color);
        let mut colors: Vec<(u64, Option<u8>)> = names.iter().map(|name| (*name, kept(name))).collect();
        for color in colors.iter().filter_map(|(_, color)| *color) {
            used[color as usize] += 1;
        }
        let coprime = |step: &usize| (2..=*step).all(|divisor| step % divisor != 0 || count % divisor != 0);
        let step = (count * 3 / 8..).find(coprime).unwrap_or(1).max(1);
        for (name, color) in colors.iter_mut().filter(|(_, color)| color.is_none()) {
            let least = used.iter().copied().min().unwrap_or_default();
            let mut index = (*name % count as u64) as usize;
            while used[index] > least {
                index = (index + step) % count;
            }
            used[index] += 1;
            *color = Some(index as u8);
        }
        FunctionColors { start, colors: colors.into_iter().map(|(name, color)| (name, color.expect("colored above"))).collect() }
    }
}

/// A provider's full semantic tokens, with what its legend calls a parameter and a variable.
pub struct RoleTokens {
    pub data: Vec<u32>,
    pub roles: Roles,
    /// The edits since the tokens were asked for.
    pub changes: Vec<ContentChange>,
}

#[derive(Clone, Copy, Debug)]
pub struct Roles {
    parameter: Option<u32>,
    variable: Option<u32>,
    /// The modifier bit of `console` and the like, which are no variables of the code.
    default_library: u32,
}

impl Roles {
    /// `None` for a legend without parameters and variables.
    pub fn of(legend: &SemanticTokensLegend) -> Option<Roles> {
        let position = |names: &[String], name: &str| names.iter().position(|known| known == name).map(|index| index as u32);
        let (parameter, variable) = (position(&legend.token_types, "parameter"), position(&legend.token_types, "variable"));
        let default_library = position(&legend.token_modifiers, "defaultLibrary").and_then(|bit| 1u32.checked_shl(bit)).unwrap_or(0);
        (parameter.is_some() || variable.is_some()).then_some(Roles { parameter, variable, default_library })
    }
}

impl RoleTokens {
    /// The parameters and variables of a document of `line_count` lines, where they are after `later` edits too.
    fn ranges(&self, line_count: usize, later: &[ContentChange]) -> RainbowLines {
        let added = |change: &ContentChange| change.text.matches('\n').count() as isize - (change.end_line - change.start_line) as isize;
        let changes = || self.changes.iter().chain(later);
        let mut lines = vec![Vec::new(); line_count.saturating_add_signed(-changes().map(added).sum::<isize>())];
        let (mut line, mut start) = (0usize, 0u32);
        for token in self.data.chunks_exact(5) {
            start = if token[0] == 0 { start.saturating_add(token[1]) } else { token[1] };
            line = line.saturating_add(token[0] as usize);
            let role = Some(token[3]) == self.roles.parameter || Some(token[3]) == self.roles.variable && token[4] & self.roles.default_library == 0;
            if role && let Some(ranges) = lines.get_mut(line) {
                ranges.push(RainbowRange { start, end: start.saturating_add(token[2]), color: 0 });
            }
        }
        let mut lines = RainbowLines::new(lines.into_iter().map(Vec::into_boxed_slice).collect());
        changes().for_each(|change| lines.accept_edit(change));
        lines
    }
}

/// The background's side of one document.
struct Analyzer {
    text: TextBuffer,
    /// The version the text is at.
    version: u64,
    language: Option<&'static RainbowLanguage>,
    tree: Option<TreeSitterTree>,
    functions: Vec<FunctionColors>,
}

impl Analyzer {
    /// Applies the document's edits to the mirror, the tree and the places of the functions.
    fn apply(&mut self, changes: &[ContentChange]) {
        let mut edits = Vec::with_capacity(changes.len());
        for change in changes {
            let edit = self.edit(change);
            let (end, inserted) = (edit.range_offset + edit.range_length, edit.text.len());
            for function in self.functions.iter_mut().skip(1) {
                // Text inserted right before a function pushes it down.
                if function.start >= end {
                    function.start = function.start - edit.range_length + inserted;
                } else if function.start > edit.range_offset {
                    function.start = edit.range_offset + inserted;
                }
            }
            self.text.apply(&edit);
            edits.push(edit);
        }
        self.version += changes.len() as u64;
        if let Some(tree) = &self.tree {
            tree.handle_content_change(&edits, self.version);
        }
    }

    /// The change in bytes of the mirror, whose lines end in `\n` whatever the document's do.
    fn edit(&self, change: &ContentChange) -> treesitter::ContentChange {
        let point = |line: usize, column: usize| Point::new(line - 1, byte_column(self.text.line_content(line - 1), column - 1));
        let range = TextRange::new(point(change.start_line, change.start_column), point(change.end_line, change.end_column));
        let range_offset = self.text.offset_at(range.start);
        treesitter::ContentChange { range, range_offset, range_length: self.text.offset_at(range.end) - range_offset, text: change.text.replace("\r\n", "\n").replace('\r', "\n") }
    }

    /// The grammar with the tree of the text as it is now.
    fn parse(&mut self) -> Option<(&'static Grammar, Arc<treesitter::ParsedTree>)> {
        let grammar = self.language?.load().inspect_err(|error| eprintln!("[semantic highlighting] {error}")).ok()?;
        if self.tree.is_none() {
            let tree = TreeSitterTree::new(grammar.grammar.clone(), self.version);
            self.tree = tree.inspect_err(|error| eprintln!("[semantic highlighting] {error}")).ok();
        }
        let tree = self.tree.as_ref()?;
        if let Some(parsed) = tree.parsed().filter(|parsed| parsed.version_id() == self.version) {
            return Some((grammar, parsed));
        }
        let update = tree.parse(&self.text, self.version).inspect_err(|error| eprintln!("[semantic highlighting] {error}")).ok()??;
        Some((grammar, update.tree))
    }

    fn analyze(&mut self, tokens: Option<RainbowLines>, count: usize) -> (RainbowLines, Vec<Range<usize>>) {
        if count == 0 {
            return Default::default();
        }
        let parsed = self.parse();
        let text = self.text.text();
        let mut scopes = match &parsed {
            Some((grammar, parsed)) => Scopes::read(parsed.tree(), text, grammar, tokens.is_some()),
            None => Scopes::document(),
        };
        // A server's tokens do not come from the tree.
        let broken: Vec<Range<Point>> = if tokens.is_some() { Vec::new() } else { std::mem::take(&mut scopes.broken) };
        let mut variables: Vec<(usize, usize, u32, u32)> = Vec::new();
        let mut add = |start, end, resolved| {
            if let Resolved::Variable { function, name } = resolved {
                variables.push((start, end, function, name));
            }
        };
        match tokens {
            Some(tokens) => {
                for (row, ranges) in tokens.iter().enumerate().take(self.text.line_count()) {
                    let line = self.text.line_content(row);
                    let line_start = self.text.offset_at(Point::new(row, 0));
                    let mut columns = Columns::new(line);
                    for range in ranges {
                        let (start, end) = (columns.byte(range.start), columns.byte(range.end));
                        if start < end {
                            let resolved = scopes.resolve_token(line_start + start, line_start + end, text);
                            add(line_start + start, line_start + end, resolved);
                        }
                    }
                }
            }
            None => scopes.references.iter().for_each(|reference| add(reference.start as usize, reference.end as usize, scopes.resolve(reference))),
        }
        let (mut functions, colors) = self.assign(&scopes, &variables, count);
        let lines = self.lines(&variables, &colors);
        if !broken.is_empty() {
            self.keep_unseen(&mut functions);
        }
        self.functions = functions;
        // The line the error starts on is the one being typed.
        (lines, broken.into_iter().map(|range| range.start.row + 1..(range.end.row + 1).min(self.text.line_count())).collect())
    }

    /// Functions and names a broken parse does not show keep their colors for the next whole one.
    fn keep_unseen(&self, functions: &mut Vec<FunctionColors>) {
        let (module, mut unseen) = (functions.remove(0), Vec::new());
        for (index, old) in self.functions.iter().enumerate() {
            let known = match index {
                0 => None,
                _ => functions.binary_search_by_key(&old.start, |function| function.start).ok(),
            };
            match known {
                Some(at) => functions[at].add_unseen(old),
                None if index > 0 => unseen.push(FunctionColors { start: old.start, colors: old.colors.clone() }),
                None => {}
            }
        }
        functions.append(&mut unseen);
        functions.sort_by_key(|function| function.start);
        functions.insert(0, module);
        if let Some(old) = self.functions.first() {
            functions[0].add_unseen(old);
        }
    }

    /// The colors of each function's names, and of each (function, name).
    fn assign(&self, scopes: &Scopes, variables: &[(usize, usize, u32, u32)], count: usize) -> (Vec<FunctionColors>, HashMap<(u32, u32), u8>) {
        let mut colors: HashMap<(u32, u32), u8> = HashMap::new();
        let mut names: Vec<Vec<u32>> = vec![Vec::new(); scopes.functions.len()];
        for &(_, _, function, name) in variables {
            if colors.insert((function, name), 0).is_none() {
                names[function as usize].push(name);
            }
        }
        let mut functions = Vec::new();
        for (index, names) in names.iter().enumerate().filter(|(index, names)| *index == 0 || !names.is_empty()) {
            let start = scopes.functions[index];
            let hashes: Vec<u64> = names.iter().map(|&name| hash(scopes.names[name as usize])).collect();
            let previous = match index {
                0 => self.functions.first(),
                _ => self.functions.get(1..).and_then(|functions| functions.binary_search_by_key(&start, |function| function.start).ok().map(|at| &functions[at])),
            };
            let assigned = FunctionColors::assign(start, &hashes, previous, count);
            colors.extend(names.iter().zip(&assigned.colors).map(|(&name, &(_, color))| ((index as u32, name), color)));
            functions.push(assigned);
        }
        (functions, colors)
    }

    fn lines(&self, variables: &[(usize, usize, u32, u32)], colors: &HashMap<(u32, u32), u8>) -> RainbowLines {
        let mut lines: Vec<Box<[RainbowRange]>> = Vec::with_capacity(self.text.line_count());
        let mut left = variables.iter().peekable();
        for row in 0..self.text.line_count() {
            let start = self.text.offset_at(Point::new(row, 0));
            let mut columns = Columns::new(self.text.line_content(row));
            let end = start + columns.line.len();
            let mut ranges = Vec::new();
            while let Some(&(from, to, function, name)) = left.next_if(|variable| variable.1 <= end) {
                ranges.push(RainbowRange { start: columns.utf16(from - start), end: columns.utf16(to - start), color: colors[&(function, name)] });
            }
            lines.push(ranges.into());
        }
        RainbowLines::new(lines)
    }
}

/// Columns of one line asked for in ascending order.
struct Columns<'a> {
    line: &'a str,
    byte: usize,
    units: u32,
}

impl<'a> Columns<'a> {
    fn new(line: &'a str) -> Self {
        Columns { line, byte: 0, units: 0 }
    }

    fn utf16(&mut self, byte: usize) -> u32 {
        self.units += self.line[self.byte..byte].encode_utf16().count() as u32;
        self.byte = byte;
        self.units
    }

    fn byte(&mut self, units: u32) -> usize {
        let rest = &self.line[self.byte..];
        let bytes = byte_column(rest, units.saturating_sub(self.units) as usize);
        self.units += rest[..bytes].encode_utf16().count() as u32;
        self.byte += bytes;
        self.byte
    }
}

/// The byte offset of UTF-16 column `column`, the line's end past it.
fn byte_column(line: &str, column: usize) -> usize {
    let mut units = 0;
    for (byte, c) in line.char_indices() {
        if units >= column {
            return byte;
        }
        units += c.len_utf16();
    }
    line.len()
}

/// One analysis, to run on the background executor.
pub struct RainbowJob {
    analyzer: Arc<Mutex<Analyzer>>,
    changes: Vec<ContentChange>,
    tokens: Option<(RoleTokens, u64)>,
    colors: usize,
}

pub struct RainbowResult {
    version: u64,
    lines: RainbowLines,
    /// The lines that do not parse, which keep the colors they had.
    broken: Vec<Range<usize>>,
}

impl RainbowJob {
    pub fn run(self) -> RainbowResult {
        let mut analyzer = self.analyzer.lock().unwrap_or_else(PoisonError::into_inner);
        analyzer.apply(&self.changes);
        let line_count = analyzer.text.line_count();
        let tokens = self.tokens.map(|(tokens, version)| {
            let later = (analyzer.version - version) as usize;
            tokens.ranges(line_count, &self.changes[self.changes.len() - later..])
        });
        let (lines, broken) = analyzer.analyze(tokens, self.colors);
        RainbowResult { version: analyzer.version, lines, broken }
    }
}

/// The variable colors of one model, while its setting is on.
pub struct ModelRainbow {
    pub lines: RainbowLines,
    analyzer: Arc<Mutex<Analyzer>>,
    /// The edits the mirror does not have yet.
    pending: Vec<ContentChange>,
    /// One more per edit; `tokens` came at the version beside them.
    version: u64,
    tokens: Option<(RoleTokens, u64)>,
    colors: usize,
    /// A job runs or waits for its delay.
    pub scheduled: bool,
}

impl ModelRainbow {
    /// `None` for a language without a grammar, whose variables only a language server knows.
    pub fn for_language(language_id: &str, lines: &[String], colors: usize) -> Option<ModelRainbow> {
        RainbowLanguage::of(language_id).map(|_| Self::new(language_id, lines, colors))
    }

    /// Copies the text once; the edits keep the copy up to date.
    pub fn new(language_id: &str, lines: &[String], colors: usize) -> ModelRainbow {
        let analyzer = Analyzer { text: TextBuffer::new(lines.join("\n")), version: 0, language: RainbowLanguage::of(language_id), tree: None, functions: Vec::new() };
        ModelRainbow { lines: RainbowLines::default(), analyzer: Arc::new(Mutex::new(analyzer)), pending: Vec::new(), version: 0, tokens: None, colors, scheduled: false }
    }

    pub fn accept_edit(&mut self, change: &ContentChange) {
        self.lines.accept_edit(change);
        self.pending.push(change.clone());
        self.version += 1;
    }

    /// A provider's tokens, right at the model's version after their own `changes`.
    pub fn set_tokens(&mut self, tokens: RoleTokens) {
        self.tokens = Some((tokens, self.version));
    }

    pub fn next_job(&mut self) -> RainbowJob {
        RainbowJob { analyzer: self.analyzer.clone(), changes: std::mem::take(&mut self.pending), tokens: self.tokens.take(), colors: self.colors }
    }

    /// Takes the colors of a result for the text as it is now; gives back the ones it does not need any more, to free
    /// on the background.
    pub fn accept(&mut self, mut result: RainbowResult) -> Result<RainbowLines, RainbowLines> {
        if result.version != self.version {
            return Err(result.lines);
        }
        for rows in result.broken {
            result.lines.swap(&mut self.lines, rows);
        }
        Ok(std::mem::replace(&mut self.lines, result.lines))
    }

    /// Whether `job_owner` still is this state: the setting can have been off and on since.
    pub fn is(&self, job_owner: &JobOwner) -> bool {
        Arc::ptr_eq(&self.analyzer, &job_owner.0)
    }

    pub fn owner(&self) -> JobOwner {
        JobOwner(self.analyzer.clone())
    }

    /// Edits or tokens came in since the last job started.
    pub fn has_work(&self) -> bool {
        !self.pending.is_empty() || self.tokens.is_some()
    }
}

#[derive(Clone)]
pub struct JobOwner(Arc<Mutex<Analyzer>>);
