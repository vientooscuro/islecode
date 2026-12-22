//! A board's file: queries with their titles and views, and the names of the databases they read. It never holds a
//! row, an address or a login. It can come from anyone's branch, so nothing in it is trusted.
use super::super::agent_runtime::{Input, Presentation, Query, Source, ViewKind, check_query, hidden};
use super::card::{Card, one_line};
use serde::{Deserialize, Serialize};
use serde_json::to_string;
use std::{
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Arc,
};

/// Below a workspace folder.
pub(super) const FOLDER: &str = ".islecode/boards";
pub(super) const MAX_CARDS: usize = 24;
const VERSION: u32 = 1;
const MAX_FILE: u64 = 1024 * 1024;
const MAX_LISTED: usize = 200;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Board {
    pub title: String,
    pub entries: Vec<Entry>,
}

/// A card as the file has it.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub(super) struct Entry {
    title: String,
    #[serde(default)]
    view: ViewKind,
    #[serde(default)]
    x: Option<String>,
    #[serde(default)]
    y: Vec<String>,
    #[serde(default)]
    source: Option<String>,
    #[serde(default)]
    engine: Option<String>,
    #[serde(default)]
    collection: Option<String>,
    #[serde(default)]
    inputs: Vec<EntryInput>,
    query: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
struct EntryInput {
    name: String,
    source: String,
    engine: String,
    #[serde(default)]
    collection: Option<String>,
    query: String,
}

#[derive(Deserialize)]
struct Stored {
    version: u32,
    #[serde(default)]
    title: String,
    #[serde(default)]
    cards: Vec<Entry>,
}

fn source(name: &str, engine: &str) -> Result<Source, String> {
    let plain = |text: &str, limit: usize| !text.trim().is_empty() && text.len() <= limit && !text.contains(hidden) && !text.contains('\n');
    if !plain(name, 200) || !plain(engine, 40) || !engine.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return Err("The data source has no valid name and engine.".into());
    }
    Ok(Source {
        id: String::new(),
        name: name.to_owned(),
        engine: engine.to_owned(),
        production: false,
        alias: String::new(),
    })
}

/// A database named after its address, or a file after its folder, must not reach a file that others read.
fn address(source: &Source) -> bool {
    let name = source.name.as_str();
    if source.engine == "sqlite" {
        return name.contains(['/', '\\']);
    }
    let host = |word: &str| {
        let word = word.trim_matches(['(', ')', ',']).split(['/', ':']).next().unwrap_or_default();
        let labels: Vec<_> = word.split('.').collect();
        let plain = labels
            .iter()
            .all(|label| !label.is_empty() && label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'));
        let domain = labels
            .last()
            .is_some_and(|last| last.len() >= 2 && last.bytes().all(|b| b.is_ascii_alphabetic()));
        plain && ((labels.len() >= 2 && domain) || (labels.len() == 4 && labels.iter().all(|label| label.parse::<u8>().is_ok())))
    };
    let port = |word: &str| word.split_once(':').is_some_and(|(_, port)| port.starts_with(|c: char| c.is_ascii_digit()));
    name.contains(['@', '\\']) || name.contains("://") || name.split_whitespace().any(|word| host(word) || port(word))
}

impl Entry {
    /// What a card leaves in a file, or why it cannot be shared.
    pub fn of(card: &Card) -> Result<Self, String> {
        if let Some(named) = card.sources.iter().find(|source| address(source)) {
            return Err(format!(
                "Rename the connection {} in Databases first. A board is a file of the project, and this name holds an address.",
                named.name
            ));
        }
        let query = &card.query;
        let joined = !query.inputs.is_empty();
        let first = card.sources.first().filter(|_| !joined);
        let input = |input: &Input| {
            let source = card.sources.get(input.source)?;
            Some(EntryInput {
                name: input.name.clone(),
                source: source.name.clone(),
                engine: source.engine.clone(),
                collection: input.item.clone(),
                query: input.text.clone(),
            })
        };
        Ok(Self {
            title: query.show.title.clone(),
            view: query.show.view,
            x: query.show.x.clone(),
            y: query.show.y.clone(),
            source: first.map(|source| source.name.clone()),
            engine: first.map(|source| source.engine.clone()),
            collection: query.item.clone(),
            inputs: query.inputs.iter().filter_map(input).collect(),
            query: query.text.clone(),
        })
    }

    pub fn title(&self) -> String {
        let title: String = one_line(&self.title, 80).chars().filter(|&c| !hidden(c)).collect();
        if title.trim().is_empty() { "Query Result".into() } else { title }
    }

    /// Its rows would be drawn the same way.
    pub fn same_look(&self, other: &Self) -> bool {
        (self.view, &self.x, &self.y) == (other.view, &other.x, &other.y)
    }

    pub fn rename(&mut self, title: &str) {
        self.title = one_line(title.trim(), 80);
    }

    /// The query with the databases it names, after the same check an agent's query passes.
    pub fn query(&self) -> Result<(Arc<Query>, Vec<Source>), String> {
        let mut sources: Vec<Source> = Vec::new();
        let mut inputs = Vec::new();
        if self.inputs.is_empty() {
            sources.push(source(self.source.as_deref().unwrap_or_default(), self.engine.as_deref().unwrap_or_default())?);
        }
        for input in self.inputs.iter().take(7) {
            let wanted = source(&input.source, &input.engine)?;
            let index = sources.iter().position(|known| known.same(&wanted)).unwrap_or_else(|| {
                sources.push(wanted);
                sources.len() - 1
            });
            inputs.push(Input {
                name: input.name.clone(),
                source: index,
                text: input.query.clone(),
                item: input.collection.clone(),
            });
        }
        let query = Query {
            text: self.query.clone(),
            item: self.collection.clone().filter(|_| self.inputs.is_empty()),
            show: Presentation {
                title: self.title(),
                view: self.view,
                x: self.x.clone(),
                y: self.y.iter().take(4).cloned().collect(),
            },
            inputs,
        };
        if [&query.item]
            .into_iter()
            .chain(query.inputs.iter().map(|input| &input.item))
            .flatten()
            .any(|item| item.contains(hidden))
        {
            return Err("The collection has no valid name.".into());
        }
        check_query(&query, &sources)?;
        Ok((Arc::new(query), sources))
    }

    /// Names what would run and where, whatever its title, its view or its place on the board.
    pub fn fingerprint(&self) -> String {
        use sha2::Digest;
        let inputs: Vec<_> = self.inputs.iter().map(|i| (&i.name, &i.source, &i.engine, &i.collection, &i.query)).collect();
        let text = serde_json::to_string(&(&self.source, &self.engine, &self.collection, inputs, &self.query)).unwrap_or_default();
        sha2::Sha256::digest(text.as_bytes())
            .iter()
            .take(16)
            .map(|byte| format!("{byte:02x}"))
            .collect()
    }
}

impl Board {
    pub fn parse(text: &str) -> Result<Self, String> {
        let stored: Stored = serde_json::from_str(text).map_err(|error| format!("This is not a board: {error}."))?;
        if stored.version != VERSION {
            return Err(format!("This board needs another version of IsleCode (format {}).", stored.version));
        }
        if stored.cards.len() > MAX_CARDS {
            return Err(format!("A board holds up to {MAX_CARDS} cards."));
        }
        let title: String = one_line(stored.title.trim(), 80).chars().filter(|&c| !hidden(c)).collect();
        Ok(Self {
            title: if title.is_empty() { "Board".into() } else { title },
            entries: stored.cards,
        })
    }

    /// The same bytes for the same board: a line for each field, in one order, so a change reads as one line in Git.
    pub fn text(&self) -> String {
        let mut cards = Vec::new();
        for entry in &self.entries {
            let mut lines = Lines::default();
            lines.add("title", &entry.title);
            lines.add("view", &entry.view);
            lines.maybe("x", &entry.x);
            if !entry.y.is_empty() {
                let names: Vec<_> = entry.y.iter().map(|name| to_string(name).unwrap_or_default()).collect();
                lines.0.push(format!("\"y\": [{}]", names.join(", ")));
            }
            lines.maybe("source", &entry.source);
            lines.maybe("engine", &entry.engine);
            lines.maybe("collection", &entry.collection);
            if !entry.inputs.is_empty() {
                let input = |input: &EntryInput| {
                    let mut lines = Lines::default();
                    lines.add("name", &input.name);
                    lines.add("source", &input.source);
                    lines.add("engine", &input.engine);
                    lines.maybe("collection", &input.collection);
                    lines.add("query", &input.query);
                    lines.object(8)
                };
                let inputs: Vec<_> = entry.inputs.iter().map(input).collect();
                lines.0.push(format!("\"inputs\": [\n{}\n      ]", inputs.join(",\n")));
            }
            lines.add("query", &entry.query);
            cards.push(lines.object(4));
        }
        let cards = if cards.is_empty() {
            "[]".into()
        } else {
            format!("[\n{}\n  ]", cards.join(",\n"))
        };
        let title = to_string(&self.title).unwrap_or_default();
        format!("{{\n  \"version\": {VERSION},\n  \"title\": {title},\n  \"cards\": {cards}\n}}\n")
    }
}

#[derive(Default)]
struct Lines(Vec<String>);

impl Lines {
    fn add(&mut self, key: &str, value: &impl Serialize) {
        self.0.push(format!("\"{key}\": {}", to_string(value).unwrap_or_default()));
    }

    fn maybe(&mut self, key: &str, value: &Option<String>) {
        if let Some(value) = value {
            self.add(key, value);
        }
    }

    fn object(self, indent: usize) -> String {
        let space = " ".repeat(indent);
        let lines: Vec<_> = self.0.into_iter().map(|line| format!("{space}  {line}")).collect();
        format!("{space}{{\n{}\n{space}}}", lines.join(",\n"))
    }
}

/// `path` lies in a board folder of `root`.
pub(super) fn is_board(root: &Path, path: &Path) -> bool {
    path.parent() == Some(&root.join(FOLDER)) && path.extension().is_some_and(|extension| extension == "json")
}

/// The board folder itself, not a link that leads out of the project.
fn folder(root: &Path) -> Result<PathBuf, String> {
    let folder = root.join(FOLDER);
    let real = |path: &Path| path.canonicalize().map_err(|error| error.to_string());
    if real(&folder)? != real(root)?.join(FOLDER) {
        return Err("The board folder is a link.".into());
    }
    Ok(folder)
}

pub(super) fn read(root: &Path, path: &Path) -> Result<String, String> {
    if !is_board(root, path) {
        return Err("The board is not in the project.".into());
    }
    folder(root)?;
    let meta = path.symlink_metadata().map_err(|error| error.to_string())?;
    if !meta.is_file() || meta.len() > MAX_FILE {
        return Err("A board is a file of up to 1 MiB.".into());
    }
    let mut text = String::new();
    let file = std::fs::File::open(path).map_err(|error| error.to_string())?;
    file.take(MAX_FILE).read_to_string(&mut text).map_err(|error| error.to_string())?;
    Ok(text)
}

/// Replaces the text `before` or creates the file, `None`. A file that changed meanwhile is left alone.
pub(super) fn write(root: &Path, path: &Path, before: Option<&str>, text: &str) -> Result<(), String> {
    if !is_board(root, path) {
        return Err("The board is not in the project.".into());
    }
    // Before anything is made: `.islecode` can be a link out of the project.
    if root.join(".islecode").symlink_metadata().is_ok_and(|meta| !meta.is_dir()) {
        return Err("The board folder is a link.".into());
    }
    std::fs::create_dir_all(root.join(FOLDER)).map_err(|error| error.to_string())?;
    let folder = folder(root)?;
    match before {
        Some(before) if read(root, path)? != before => return Err("The board changed on disk. Try again.".into()),
        None if path.symlink_metadata().is_ok() => return Err("A board with this name exists.".into()),
        _ => (),
    }
    let staged = folder.join(format!(".{}.tmp", super::new_key()));
    let result = std::fs::File::create_new(&staged)
        .and_then(|mut file| file.write_all(text.as_bytes()))
        .and_then(|()| std::fs::rename(&staged, path));
    if result.is_err() {
        let _ = std::fs::remove_file(&staged);
    }
    result.map_err(|error| error.to_string())
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Listed {
    pub title: String,
    pub cards: usize,
    pub path: PathBuf,
}

/// The boards of the project by title. One that cannot be read shows under its file's name.
pub(super) fn list(roots: &[PathBuf]) -> Vec<Listed> {
    let mut boards = Vec::new();
    for root in roots {
        let Ok(files) = std::fs::read_dir(root.join(FOLDER)) else { continue };
        for path in files.flatten().map(|file| file.path()).filter(|path| is_board(root, path)).take(MAX_LISTED) {
            let Ok(text) = read(root, &path) else { continue };
            let (title, cards) = match Board::parse(&text) {
                Ok(board) => (board.title, board.entries.len()),
                Err(_) => (path.file_stem().unwrap_or_default().to_string_lossy().into_owned(), 0),
            };
            boards.push(Listed { title, cards, path });
        }
    }
    boards.sort_by_cached_key(|board| (board.title.to_lowercase(), board.path.clone()));
    boards
}

/// A new board's file, which no other has.
pub(super) fn new_path(root: &Path, title: &str) -> PathBuf {
    let mut name = String::new();
    for c in title.to_lowercase().chars() {
        if c.is_alphanumeric() {
            name.push(c);
        } else if !name.is_empty() && !name.ends_with('-') {
            name.push('-');
        }
    }
    let name: String = name.trim_end_matches('-').chars().take(60).collect();
    let name = if name.is_empty() { "board".into() } else { name };
    let folder = root.join(FOLDER);
    let free = |path: &PathBuf| path.symlink_metadata().is_err();
    std::iter::once(folder.join(format!("{name}.json")))
        .chain((2..1000).map(|n| folder.join(format!("{name}-{n}.json"))))
        .find(free)
        .unwrap_or_else(|| folder.join(format!("{name}-{}.json", super::new_key())))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn named(name: &str, engine: &str) -> Source {
        Source {
            id: "login-secret".into(),
            production: true,
            alias: "db1".into(),
            ..source(name, engine).unwrap()
        }
    }

    fn card(query: Query, sources: Vec<Source>) -> Card {
        let rows = json!({ "columns": [{ "name": "Name" }], "rows": [["secret-row"]], "elapsed": 1 });
        let loaded = super::super::card::Loaded::new(rows, &query).unwrap();
        Card::new(Arc::new(query), sources, Arc::new(loaded), false)
    }

    fn simple() -> Query {
        Query {
            text: "select name\nfrom t".into(),
            item: None,
            show: serde_json::from_value(json!({ "title": "People", "view": "bar", "x": "Name", "y": ["Total"] })).unwrap(),
            inputs: Vec::new(),
        }
    }

    fn joined() -> Query {
        let input = |name: &str, source: usize| Input {
            name: name.into(),
            source,
            text: "select 1 as id".into(),
            item: None,
        };
        Query {
            text: "select * from a join b".into(),
            inputs: vec![input("a", 1), input("b", 0)],
            ..simple()
        }
    }

    #[test]
    fn a_board_survives_its_file_and_holds_no_secret() {
        let sources = vec![named("Shop", "sqlite"), named("People", "ozma")];
        let entries = vec![
            Entry::of(&card(simple(), sources[..1].to_vec())).unwrap(),
            Entry::of(&card(joined(), sources.clone())).unwrap(),
        ];
        let board = Board {
            title: "Sales".into(),
            entries,
        };
        let text = board.text();
        assert!(!text.contains("secret") && !text.contains("db1") && !text.contains("production"), "{text}");
        assert!(text.starts_with("{\n  \"version\": 1,\n  \"title\": \"Sales\",\n  \"cards\": [\n    {\n      \"title\": \"People\",\n      \"view\": \"bar\",\n      \"x\": \"Name\",\n      \"y\": [\"Total\"],\n"), "{text}");
        assert_eq!(Board::parse(&text).unwrap(), board);
        let (query, read) = board.entries[1].query().unwrap();
        assert_eq!(read.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(), ["People", "Shop"]);
        assert_eq!(query.inputs.iter().map(|i| i.source).collect::<Vec<_>>(), [0, 1]);
    }

    #[test]
    fn a_name_with_an_address_is_not_shared() {
        for name in [
            "shop at db.example.com",
            "db.example.com:5432/shop",
            "10.0.0.7",
            "me@shop",
            "postgres://shop",
            "localhost:5432",
        ] {
            assert!(Entry::of(&card(simple(), vec![named(name, "postgres")])).is_err(), "{name}");
        }
        for name in ["Shop", "Shop 2", "Orders (EU)", "Склад", "Orders v1.2"] {
            assert!(Entry::of(&card(simple(), vec![named(name, "postgres")])).is_ok(), "{name}");
        }
        assert!(Entry::of(&card(simple(), vec![named("shop.sqlite", "sqlite")])).is_ok());
        assert!(Entry::of(&card(simple(), vec![named("/home/ann/shop.sqlite", "sqlite")])).is_err());
    }

    #[test]
    fn a_file_from_a_stranger_is_checked() {
        let entry = |value: serde_json::Value| serde_json::from_value::<Entry>(value).unwrap().query();
        assert!(entry(json!({ "title": "x", "source": "Shop", "engine": "sqlite", "query": "select 1" })).is_ok());
        for bad in [
            json!({ "title": "x", "source": "Shop", "engine": "sqlite", "query": "delete from t" }),
            json!({ "title": "x", "source": "Shop", "engine": "sqlite", "query": "select 1; drop table t" }),
            json!({ "title": "x", "source": "Shop", "engine": "sqlite", "query": "select 1 \u{202e}" }),
            json!({ "title": "x", "source": "Sh\u{200b}op", "engine": "sqlite", "query": "select 1" }),
            json!({ "title": "x", "source": "Shop", "engine": "a b", "query": "select 1" }),
            json!({ "title": "x", "query": "select 1" }),
            json!({ "title": "x", "query": "select 1", "inputs": [{ "name": "a", "source": "Shop", "engine": "sqlite", "query": "select 1" }] }),
        ] {
            assert!(entry(bad.clone()).is_err(), "{bad}");
        }
        assert!(Board::parse("{\"version\":2}").is_err() && Board::parse("[]").is_err());
        let many = json!({ "version": 1, "cards": vec![json!({ "title": "x", "query": "select 1" }); MAX_CARDS + 1] });
        assert!(Board::parse(&many.to_string()).is_err());
    }

    #[test]
    fn a_fingerprint_follows_the_query_and_not_its_look() {
        let entry = Entry::of(&card(simple(), vec![named("Shop", "sqlite")])).unwrap();
        let mut other = entry.clone();
        other.rename("Else");
        other.view = ViewKind::Table;
        assert_eq!(entry.fingerprint(), other.fingerprint());
        other.source = Some("Payroll".into());
        assert_ne!(entry.fingerprint(), other.fingerprint());
        other = entry.clone();
        other.query.push_str(" where 1");
        assert_ne!(entry.fingerprint(), other.fingerprint());
    }

    #[test]
    fn a_file_is_written_once_and_never_through_a_link() {
        let root = std::env::temp_dir().join(format!("rscode-board-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let path = new_path(&root, "Sales: EU / 2026");
        assert_eq!(path, root.join(FOLDER).join("sales-eu-2026.json"));
        write(&root, &path, None, "one").unwrap();
        assert!(write(&root, &path, None, "two").is_err());
        assert_eq!(new_path(&root, "sales eu 2026").file_name().unwrap(), "sales-eu-2026-2.json");
        write(&root, &path, Some("one"), "two").unwrap();
        assert!(write(&root, &path, Some("one"), "three").unwrap_err().contains("changed on disk"));
        assert_eq!(read(&root, &path).unwrap(), "two");
        assert_eq!(list(std::slice::from_ref(&root))[0].title, "sales-eu-2026");
        assert!(read(&root, &root.join("sales.json")).is_err());
        #[cfg(unix)]
        {
            let other = root.join("other");
            std::fs::create_dir_all(other.join(".islecode")).unwrap();
            std::os::unix::fs::symlink(root.join(FOLDER), other.join(FOLDER)).unwrap();
            assert!(read(&other, &other.join(FOLDER).join("sales-eu-2026.json")).is_err());
            assert!(write(&other, &other.join(FOLDER).join("new.json"), None, "x").is_err());
        }
        std::fs::remove_dir_all(root).unwrap();
    }
}
