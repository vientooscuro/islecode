//! What the Databases and Ozma pages show, without drawing it: the home screen, one `Session` for each open connection
//! and the state of an object or result tab. Inputs are the messages of the extension
//! (`port/extensions/databases/extension.js` and `tabs.js`) and the person's actions; each answers with the `Effect`s
//! the page carries out. Actions take the text of the query editor, because the editor owns it while it is on screen.

use std::borrow::Cow;
use std::cell::OnceCell;
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::mem;
use std::rc::Rc;

use serde_json::{Map, Value, json};

use super::logic::{AskKind, Table, slow};

#[cfg(test)]
mod tests;

pub(super) const RUN_SHORTCUT: &str = if cfg!(target_os = "macos") { "⌘↵" } else { "Ctrl+↵" };
pub(super) const STRUCTURE_HEADERS: [&str; 5] = ["Column", "Type", "Nullable", "Key", "References"];
/// Records the form view adds at a time.
const CARD_PAGE: usize = 20;
const REQUEST_FAILED: &str = "The request failed.";
const NO_MATCHING_ROW: &str = "No loaded row matches the filter. Change or clear it.";
const LOST_OBJECTS: &str = "Some drafts belong to objects that are no longer in the catalog. Their text is under Restore Draft while no object is selected.";
const LOADED_ROWS_ONLY: &str = "Sorting and filtering cover the loaded rows only.";

#[derive(Clone, PartialEq)]
pub(super) enum Effect {
    /// A message for the extension, exactly as the web page posted it.
    Post(Value),
    SetEditor(String),
    FocusEditor,
    /// The result came, changed or went: rebuild or drop the grid, and take the filter's text from the state.
    ShowResult,
    /// Another session or the home screen is on screen now.
    Switched,
    /// The host has no such session any more: drop what the view kept for it.
    Forget(String),
    /// An object was opened: fold the explorer when the page is narrow.
    FoldIfNarrow,
    /// A draft was opened: fold the explorer when the page is narrow, unfold it when it is wide.
    FoldToWidth,
    /// Set the inputs to the values of `Form::fields`. `all` includes the connection name and authentication database.
    ResetForm { all: bool },
    ClearSecrets,
    FocusField(Field),
    FocusNewConnection,
    /// For screen readers, where the web page had a live region.
    Announce(String),
    /// Draft a question for the agent, then post it with `ask_message`.
    Ask { session: Option<String>, kind: AskKind, object: String, query: String, hint: Option<String> },
}

// A `connect` message holds secrets, so only its type is printed.
impl fmt::Debug for Effect {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Post(message) => write!(f, "Post({})", message["type"]),
            Self::SetEditor(_) => f.write_str("SetEditor"),
            Self::FocusEditor => f.write_str("FocusEditor"),
            Self::ShowResult => f.write_str("ShowResult"),
            Self::Switched => f.write_str("Switched"),
            Self::Forget(id) => write!(f, "Forget({id})"),
            Self::FoldIfNarrow => f.write_str("FoldIfNarrow"),
            Self::FoldToWidth => f.write_str("FoldToWidth"),
            Self::ResetForm { all } => write!(f, "ResetForm({all})"),
            Self::ClearSecrets => f.write_str("ClearSecrets"),
            Self::FocusField(field) => write!(f, "FocusField({field:?})"),
            Self::FocusNewConnection => f.write_str("FocusNewConnection"),
            Self::Announce(text) => write!(f, "Announce({text})"),
            Self::Ask { kind, .. } => write!(f, "Ask({kind:?})"),
        }
    }
}

/// `session` and `text` as `Effect::Ask` and the drafted question give them.
pub(super) fn ask_message(session: Option<&str>, text: &str) -> Value {
    message("ask", session, json!({ "text": text }))
}

/// A null is a value the page left out.
fn message(kind: &str, session: Option<&str>, extra: Value) -> Value {
    let mut fields = Map::new();
    fields.insert("type".into(), kind.into());
    if let Some(session) = session {
        fields.insert("session".into(), session.into());
    }
    if let Value::Object(extra) = extra {
        fields.extend(extra.into_iter().filter(|(_, value)| !value.is_null()));
    }
    Value::Object(fields)
}

fn string(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_owned()
}

fn filled(value: &Value) -> Option<&str> {
    value.as_str().filter(|text| !text.is_empty())
}

fn position(value: &Value) -> Option<usize> {
    value.as_u64().and_then(|index| usize::try_from(index).ok())
}

fn joined(schema: &str, name: &str) -> String {
    if schema.is_empty() { name.to_owned() } else { format!("{schema}.{name}") }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Engine {
    Postgres,
    MySql,
    MariaDb,
    MongoDb,
    Sqlite,
    Files,
    Ozma,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum EngineIcon {
    Database,
    File,
    Table,
    Documents,
    Code,
}

impl Engine {
    pub(super) fn parse(key: &str) -> Option<Self> {
        Some(match key {
            "postgres" => Self::Postgres,
            "mysql" => Self::MySql,
            "mariadb" => Self::MariaDb,
            "mongodb" => Self::MongoDb,
            "sqlite" => Self::Sqlite,
            "files" => Self::Files,
            "ozma" => Self::Ozma,
            _ => return None,
        })
    }

    pub(super) fn key(self) -> &'static str {
        match self {
            Self::Postgres => "postgres",
            Self::MySql => "mysql",
            Self::MariaDb => "mariadb",
            Self::MongoDb => "mongodb",
            Self::Sqlite => "sqlite",
            Self::Files => "files",
            Self::Ozma => "ozma",
        }
    }

    pub(super) fn label(self) -> &'static str {
        match self {
            Self::Postgres => "PostgreSQL",
            Self::MySql => "MySQL",
            Self::MariaDb => "MariaDB",
            Self::MongoDb => "MongoDB",
            Self::Sqlite => "SQLite",
            Self::Files => "CSV / JSON Files",
            Self::Ozma => "OzmaCRM / DB",
        }
    }

    pub(super) fn icon(self) -> EngineIcon {
        match self {
            Self::Postgres | Self::MySql | Self::MariaDb => EngineIcon::Database,
            Self::MongoDb => EngineIcon::Documents,
            Self::Sqlite => EngineIcon::File,
            Self::Files => EngineIcon::Table,
            Self::Ozma => EngineIcon::Code,
        }
    }

    fn port(self) -> &'static str {
        match self {
            Self::Postgres => "5432",
            Self::MySql | Self::MariaDb => "3306",
            Self::MongoDb => "27017",
            Self::Sqlite | Self::Files | Self::Ozma => "",
        }
    }

    fn is_local(self) -> bool {
        matches!(self, Self::Sqlite | Self::Files)
    }

    pub(super) fn modes(self) -> &'static [Mode] {
        match self {
            Self::Ozma => &[Mode::FunQl, Mode::Sql, Mode::JavaScript, Mode::View],
            Self::MongoDb => &[Mode::Filter],
            _ => &[Mode::Sql],
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(super) enum Mode {
    Sql,
    FunQl,
    JavaScript,
    /// The arguments of a UserView.
    View,
    Filter,
}

impl Mode {
    fn parse(key: &str) -> Option<Self> {
        Some(match key {
            "sql" => Self::Sql,
            "funql" => Self::FunQl,
            "javascript" => Self::JavaScript,
            "view" => Self::View,
            "filter" => Self::Filter,
            _ => return None,
        })
    }

    pub(super) fn key(self) -> &'static str {
        match self {
            Self::Sql => "sql",
            Self::FunQl => "funql",
            Self::JavaScript => "javascript",
            Self::View => "view",
            Self::Filter => "filter",
        }
    }

    pub(super) fn label(self, engine: Engine) -> &'static str {
        match self {
            Self::Sql if engine == Engine::Ozma => "SQL · Read Only",
            Self::Sql => "SQL",
            Self::FunQl => "FunQL",
            Self::JavaScript => "JavaScript · Check",
            Self::View => "View Arguments",
            Self::Filter => "JSON Filter",
        }
    }

    pub(super) fn placeholder(self) -> &'static str {
        match self {
            Self::Sql => "select 1",
            Self::FunQl => "select id from public.entities",
            Self::JavaScript => "export default async function () {\n\n}",
            Self::View => "{\"id\": 1}",
            Self::Filter => "{}",
        }
    }

    pub(super) fn language(self) -> &'static str {
        match self {
            Self::Sql => "sql",
            Self::FunQl => "funql",
            Self::JavaScript => "javascript",
            Self::View | Self::Filter => "json",
        }
    }
}

// The home screen.

/// A connected session or a saved connection. The `id` of a connected one is that of its session.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Profile {
    pub(super) id: String,
    pub(super) engine: Engine,
    pub(super) name: String,
    pub(super) location: String,
    pub(super) production: bool,
    pub(super) remember: bool,
}

impl Profile {
    fn parse(value: &Value) -> Option<Self> {
        Some(Self {
            id: value["id"].as_str()?.to_owned(),
            engine: Engine::parse(value["engine"].as_str()?)?,
            name: string(&value["name"]),
            location: string(&value["location"]),
            production: value["production"] == true,
            remember: value["remember"] == true,
        })
    }

    fn list(value: &Value) -> Option<Vec<Self>> {
        value.as_array().map(|entries| entries.iter().filter_map(Self::parse).collect())
    }

    pub(super) fn detail(&self) -> String {
        if self.location.is_empty() { self.engine.label().to_owned() } else { format!("{} · {}", self.engine.label(), self.location) }
    }

    /// The menu of a saved connection's row.
    pub(super) fn saved_menu(&self) -> Vec<MenuEntry> {
        let edit = |title, kind| MenuEntry::action(title, MenuAction::Edit { kind, id: self.id.clone() });
        let mut entries = vec![edit("Rename…", "rename")];
        if !self.engine.is_local() {
            entries.push(edit(if self.remember { "Forget Password" } else { "Remember Password" }, "remember"));
        }
        entries.push(edit(if self.production { "Remove Production Mark" } else { "Mark as Production" }, "production"));
        entries.push(edit("Forget…", "forget"));
        entries
    }

    /// The menu of a connected session's row.
    pub(super) fn open_menu(&self) -> Vec<MenuEntry> {
        vec![MenuEntry::action("Disconnect", MenuAction::Disconnect(self.id.clone()))]
    }
}

#[derive(Default)]
pub(super) struct Roster {
    pub(super) sessions: Vec<Profile>,
    pub(super) saved: Vec<Profile>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum MenuEntry {
    Separator,
    Group(&'static str),
    Item {
        title: Cow<'static, str>,
        action: MenuAction,
        /// Set on an entry that is one of a choice.
        checked: Option<bool>,
        detail: Option<&'static str>,
        production: bool,
    },
}

impl MenuEntry {
    fn action(title: &'static str, action: MenuAction) -> Self {
        Self::Item { title: title.into(), action, checked: None, detail: None, production: false }
    }

    fn profile(profile: &Profile, action: MenuAction, checked: Option<bool>) -> Self {
        Self::Item { title: profile.name.clone().into(), action, checked, detail: Some(profile.engine.label()), production: profile.production }
    }
}

/// What `Workspace::pick` does for a menu entry.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum MenuAction {
    /// The query editor's language.
    Mode(Mode),
    Switch(String),
    Connect { id: String, name: String },
    Home { form: bool },
    Disconnect(String),
    /// `kind` is the type of the message: `rename`, `remember`, `production` or `forget`.
    Edit { kind: &'static str, id: String },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Field {
    Name,
    Host,
    Port,
    Database,
    User,
    Secret,
    Username,
    Password,
    AuthSource,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct FieldSpec {
    pub(super) field: Field,
    pub(super) label: &'static str,
    pub(super) placeholder: &'static str,
    /// What the input holds once the engine is chosen.
    pub(super) value: &'static str,
    pub(super) required: bool,
    /// Typed text is not shown.
    pub(super) masked: bool,
    /// Takes the whole width of the form.
    pub(super) wide: bool,
}

impl FieldSpec {
    const fn new(field: Field, label: &'static str) -> Self {
        Self { field, label, placeholder: "", value: "", required: false, masked: false, wide: false }
    }

    const fn optional(self) -> Self {
        Self { placeholder: "Optional", ..self }
    }

    const fn masked(self) -> Self {
        Self { masked: true, ..self }
    }

    const fn wide(self) -> Self {
        Self { wide: true, ..self }
    }
}

/// The text of the form's inputs. It holds secrets: it is borrowed for one call, and has no `Debug`.
#[derive(Clone, Copy, Default)]
pub(super) struct FormValues<'a> {
    pub(super) name: &'a str,
    pub(super) host: &'a str,
    pub(super) port: &'a str,
    pub(super) database: &'a str,
    pub(super) user: &'a str,
    pub(super) secret: &'a str,
    pub(super) username: &'a str,
    pub(super) password: &'a str,
    pub(super) auth_source: &'a str,
}

impl<'a> FormValues<'a> {
    fn get(&self, field: Field) -> &'a str {
        match field {
            Field::Name => self.name,
            Field::Host => self.host,
            Field::Port => self.port,
            Field::Database => self.database,
            Field::User => self.user,
            Field::Secret => self.secret,
            Field::Username => self.username,
            Field::Password => self.password,
            Field::AuthSource => self.auth_source,
        }
    }
}

/// The connection form, except the text of its inputs.
#[derive(Default)]
pub(super) struct Form {
    pub(super) engines: Vec<Engine>,
    pub(super) engine: Option<Engine>,
    /// The page belongs to a database project, which saves every connection.
    pub(super) project: bool,
    pub(super) open: bool,
    /// There were connections to list when the form was last opened or closed, so that it can be closed.
    pub(super) closable: bool,
    pub(super) tls: bool,
    pub(super) save: bool,
    pub(super) remember: bool,
    fields: Vec<FieldSpec>,
}

impl Form {
    pub(super) fn fields(&self) -> &[FieldSpec] {
        &self.fields
    }

    pub(super) fn shows_tls(&self) -> bool {
        self.engine.is_some_and(|engine| !engine.is_local() && engine != Engine::Ozma)
    }

    pub(super) fn shows_save(&self) -> bool {
        !self.project
    }

    pub(super) fn shows_remember(&self) -> bool {
        self.engine.is_some_and(|engine| !engine.is_local())
    }

    pub(super) fn shows_new(&self) -> bool {
        self.closable && !self.open
    }

    /// The line above the engines while there is no connection.
    pub(super) fn empty_text(&self) -> Option<&'static str> {
        (!self.closable).then_some("No saved connections yet. Choose an engine, then its address or files, and connect.")
    }

    pub(super) fn hint(&self) -> &'static str {
        match self.engine {
            None => "",
            Some(Engine::Files) => "Choose CSV, TSV, JSON or NDJSON files, or a folder of them. Each file is a table. The files are only read, and their rows are not written to disk.",
            Some(Engine::Sqlite) => "Choose a local SQLite file. Queries can modify this file.",
            Some(Engine::Ozma) => "Enter an OzmaCRM instance name or OzmaDB API URL. Sign in with a client ID and its secret, or with a client ID, a user name and a password. Without a client ID, an access token is asked for next. Leave it blank for anonymous access.",
            Some(Engine::MongoDb) => "A password is asked for next, and kept in the system keychain only if you choose Remember Password. Use Extended JSON to filter documents.",
            Some(Engine::Postgres | Engine::MySql | Engine::MariaDb) => "A password is asked for next, and kept in the system keychain only if you choose Remember Password. SQL statements run directly on this database.",
        }
    }

    fn choose(&mut self, engine: Engine) {
        self.engine = Some(engine);
        self.fields.clear();
        self.fields.push(FieldSpec::new(Field::Name, "Connection Name").optional().wide());
        if engine.is_local() {
            return;
        }
        if engine == Engine::Ozma {
            self.fields.extend([
                FieldSpec { required: true, ..FieldSpec::new(Field::Host, "Instance or API URL").wide() },
                FieldSpec { placeholder: "Default Ozma account server", ..FieldSpec::new(Field::Database, "OAuth Token URL").wide() },
                FieldSpec::new(Field::User, "Client ID").optional(),
                FieldSpec::new(Field::Secret, "Client Secret").optional().masked(),
                FieldSpec::new(Field::Username, "User Name").optional(),
                FieldSpec::new(Field::Password, "Password").optional().masked(),
            ]);
            return;
        }
        self.fields.extend([
            FieldSpec { value: "localhost", required: true, ..FieldSpec::new(Field::Host, "Host") },
            FieldSpec { value: engine.port(), required: true, ..FieldSpec::new(Field::Port, "Port") },
            FieldSpec::new(Field::Database, "Database"),
            FieldSpec::new(Field::User, "User"),
        ]);
        if engine == Engine::MongoDb {
            self.fields.push(FieldSpec { placeholder: "Same as database", ..FieldSpec::new(Field::AuthSource, "Authentication Database") });
        }
    }

    /// Answers whether the inputs have to follow.
    fn setup(&mut self, message: &Value) -> bool {
        if let Some(project) = message["project"].as_bool()
            && project != self.project
        {
            self.project = project;
            self.remember = project;
        }
        if let Some(engines) = message["engines"].as_array() {
            self.engines = engines.iter().filter_map(|engine| Engine::parse(engine.as_str()?)).collect();
        }
        if self.engine.is_some_and(|engine| self.engines.contains(&engine)) {
            return false;
        }
        let first = self.engines.first().copied();
        if let Some(engine) = first {
            self.choose(engine);
        }
        first.is_some()
    }

    fn reset(&mut self, engine: Option<Engine>) {
        self.tls = true;
        self.save = true;
        self.remember = self.project;
        if let Some(engine) = engine.filter(|engine| self.engines.contains(engine)).or(self.engines.first().copied()) {
            self.choose(engine);
        }
    }

    /// The first input the web form would not submit, and why.
    fn problem(&self, values: &FormValues) -> Option<(Field, &'static str)> {
        self.fields.iter().filter(|spec| spec.required).find_map(|spec| match spec.field {
            Field::Port if !values.port.trim().parse::<u16>().is_ok_and(|port| port > 0) => Some((Field::Port, "Enter a port from 1 to 65535.")),
            Field::Host if values.host.trim().is_empty() => Some((Field::Host, "Enter a host or instance.")),
            _ => None,
        })
    }

    pub(super) fn connect_message(&self, values: &FormValues) -> Option<Value> {
        let engine = self.engine?;
        // An input that is not on screen can still hold the text of another engine.
        let value = |field| if self.fields.iter().any(|spec| spec.field == field) { values.get(field) } else { "" };
        let secret = |field| Some(value(field)).filter(|text| !text.is_empty());
        let profile = json!({
            "engine": engine.key(),
            "name": value(Field::Name),
            "host": value(Field::Host),
            "port": value(Field::Port),
            "database": value(Field::Database),
            "user": value(Field::User),
            "username": value(Field::Username),
            "authSource": value(Field::AuthSource),
            "tls": self.tls,
            "remember": self.shows_remember() && self.save && self.remember,
        });
        Some(message("connect", None, json!({ "profile": profile, "save": self.save, "secret": secret(Field::Secret), "password": secret(Field::Password) })))
    }
}

// The workspace of one session.

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct ObjectKey {
    kind: String,
    id: String,
    schema: String,
    name: String,
}

impl ObjectKey {
    fn of(value: &Value) -> Self {
        let Item { kind, schema, name } = Item::of(value);
        Self { kind: kind.to_owned(), id: value["id"].to_string(), schema: schema.to_owned(), name: name.to_owned() }
    }

    /// The same object in a later catalog, else one of its kind and name: a server can give it a new id.
    fn find(&self, items: &[Value]) -> Option<usize> {
        let named = |value: &&Value| {
            let Item { kind, schema, name } = Item::of(value);
            (kind, schema, name) == (self.kind.as_str(), self.schema.as_str(), self.name.as_str())
        };
        let exact = items.iter().position(|value| named(&value) && value["id"].to_string() == self.id);
        exact.or_else(|| items.iter().position(|value| named(&value)))
    }
}

/// What a draft belongs to: a mode, and the object where the text is the object's own.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct DraftKey {
    mode: Mode,
    object: Option<ObjectKey>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Item<'a> {
    pub(super) kind: &'a str,
    pub(super) schema: &'a str,
    pub(super) name: &'a str,
}

impl<'a> Item<'a> {
    fn of(value: &'a Value) -> Self {
        let text = |key| value[key].as_str().unwrap_or_default();
        Self { kind: text("kind"), schema: text("schema"), name: text("name") }
    }

    /// It has rows, so it is drawn with the table icon; the others are code.
    pub(super) fn is_table(self) -> bool {
        matches!(self.kind, "Entity" | "Table" | "View")
    }

    fn is_queryable(self) -> bool {
        matches!(self.kind, "Table" | "View" | "Entity" | "Collection")
    }

    fn is_code(self) -> bool {
        matches!(self.kind, "Action" | "Trigger" | "Module")
    }
}

/// The texts of one session that outlive its extension host, for the next session of the same connection. A result, a
/// secret and the revision of a source are never kept: the source may have changed, so publishing needs a fresh one.
pub(super) struct Kept {
    engine: Engine,
    name: String,
    location: String,
    mode: Mode,
    object: Option<ObjectKey>,
    drafts: Vec<(DraftKey, String)>,
    replaced: Vec<(DraftKey, String)>,
    last_preview: Option<String>,
}

impl Kept {
    /// Takes the first one of the connection whose session `message` brings to the screen.
    pub(super) fn claim(all: &mut Vec<Self>, message: &Value) -> Option<Self> {
        if all.is_empty() || message["type"] != "catalog" || message["show"] != true {
            return None;
        }
        let id = message["session"].as_str()?;
        let connection = Profile::list(&message["sessions"])?.into_iter().find(|profile| profile.id == id)?;
        let at = all.iter().position(|kept| (kept.engine, &kept.name, &kept.location) == (connection.engine, &connection.name, &connection.location))?;
        Some(all.remove(at))
    }
}

/// Nobody misses it: an empty text, or the empty object the editor starts with.
fn is_blank(mode: Mode, text: &str) -> bool {
    let text = text.trim();
    text.is_empty() || text == "{}" && matches!(mode, Mode::Filter | Mode::View)
}

/// Objects of one schema and kind. `items` are positions in `Session::items`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Group {
    pub(super) label: String,
    pub(super) items: Vec<usize>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) enum ObjectView {
    #[default]
    Data,
    Structure,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Column {
    pub(super) name: String,
    pub(super) kind: String,
    pub(super) nullable: Option<bool>,
    pub(super) key: bool,
    pub(super) references: Option<String>,
}

impl Column {
    pub(super) fn nullable_text(&self) -> &'static str {
        match self.nullable {
            None => "",
            Some(true) => "Yes",
            Some(false) => "No",
        }
    }

    pub(super) fn key_text(&self) -> &'static str {
        if self.key { "Primary" } else { "" }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Structure {
    /// Shared with the view, which keeps its layout for as long as the columns are these.
    Columns(Rc<[Column]>),
    Failed(String),
}

impl Structure {
    fn parse(message: &Value) -> Self {
        if let Some(error) = filled(&message["error"]) {
            return Self::Failed(error.to_owned());
        }
        let columns = message["columns"].as_array().map(Vec::as_slice).unwrap_or_default();
        Self::Columns(
            columns
                .iter()
                .map(|column| Column {
                    name: string(&column["name"]),
                    kind: string(&column["type"]),
                    nullable: column["nullable"].as_bool(),
                    key: column["key"] == true,
                    references: filled(&column["references"]).map(str::to_owned),
                })
                .collect(),
        )
    }

    pub(super) fn columns(&self) -> Option<&Rc<[Column]>> {
        match self {
            Self::Columns(columns) => Some(columns),
            Self::Failed(_) => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum MessageAction {
    /// "Ask Agent" about the failure.
    Ask,
    /// "Connect" again.
    Connect,
}

/// The text in the place of the rows.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct Message {
    pub(super) text: Cow<'static, str>,
    pub(super) detail: Option<String>,
    pub(super) action: Option<MessageAction>,
}

impl Message {
    fn new(text: impl Into<Cow<'static, str>>) -> Self {
        Self { text: text.into(), ..Self::default() }
    }
}

pub(super) struct ResultData {
    pub(super) table: Rc<Table>,
    pub(super) columns: usize,
    pub(super) rows: usize,
    pub(super) clipped: bool,
    pub(super) affected: Option<String>,
    /// The rows are records of a form.
    pub(super) form: bool,
    pub(super) elapsed: String,
    pub(super) preview: bool,
}

impl ResultData {
    fn parse(data: &Value, elapsed: &Value, preview: bool) -> Self {
        let number = |value: &Value| if value.is_null() { None } else { Some(value.to_string()) };
        let table = Rc::new(Table::parse(data));
        Self {
            columns: table.columns.len(),
            rows: table.rows.len(),
            clipped: data["clipped"] == true,
            affected: number(&data["affected"]),
            form: !matches!(data["form"], Value::Null | Value::Bool(false)),
            elapsed: number(elapsed).unwrap_or_else(|| "0".into()),
            preview,
            table,
        }
    }

    /// How long it took, when that is worth an analysis. A statement without columns has no plan to read.
    fn slow(&self) -> Option<u64> {
        slow(&self.elapsed).filter(|_| self.columns > 0)
    }
}

/// How the grid shows the result: its filter, its sort (column, descending) and the rows left.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct Arrangement {
    pub(super) filter: String,
    pub(super) sort: Option<(usize, bool)>,
    pub(super) shown: Option<usize>,
}

impl Arrangement {
    fn set(&mut self, filter: &str, sort: Option<(usize, bool)>, shown: usize) {
        filter.clone_into(&mut self.filter);
        self.sort = sort;
        self.shown = Some(shown);
    }

    fn row_count(&self, result: &ResultData) -> Option<String> {
        if result.columns == 0 {
            return result.affected.as_ref().map(|affected| format!("{affected} affected"));
        }
        let shown = self.shown.unwrap_or(result.rows);
        Some(if shown < result.rows { format!("{shown} of {}", result.rows) } else { result.rows.to_string() })
    }

    fn is_changed(&self) -> bool {
        self.sort.is_some() || !self.filter.is_empty()
    }
}

/// A passing text in the place of the statistics, until they are drawn again.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Note {
    Working,
    Copied,
}

/// The buttons above and below the query editor. A `None` and a `false` are hidden.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct EditorBar {
    pub(super) restore: bool,
    pub(super) open_crm: bool,
    pub(super) source: Option<&'static str>,
    pub(super) publish: bool,
    pub(super) validate: bool,
    pub(super) run: &'static str,
}

/// The controls above the results. A `None` and a `false` are hidden.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct ResultsBar {
    /// Data and Structure, in the place of the title.
    pub(super) tabs: bool,
    pub(super) filter: bool,
    pub(super) ask: bool,
    /// Analyze with Agent, for a result that took long.
    pub(super) slow: bool,
    pub(super) presentation: Option<&'static str>,
    pub(super) inspect: bool,
    pub(super) copy: bool,
}

/// What a session's change asks of the page. Dropped for a session that is not on screen.
#[derive(Default)]
struct Out {
    effects: Vec<Effect>,
    notice: Option<&'static str>,
    text: bool,
    result: bool,
}

pub(super) struct Session {
    pub(super) id: String,
    pub(super) engine: Engine,
    pub(super) name: String,
    /// As the roster had it when the session came.
    location: String,
    pub(super) production: bool,
    pub(super) index: Option<usize>,
    pub(super) mode: Mode,
    /// One request runs at a time: while it does, only Disconnect, the switcher and the filters work.
    pub(super) busy: bool,
    pub(super) result: Option<ResultData>,
    pub(super) arrangement: Arrangement,
    pub(super) structure: Option<Structure>,
    pub(super) view: ObjectView,
    pub(super) inspecting: bool,
    /// The records are drawn as a form.
    pub(super) cards: bool,
    pub(super) cards_shown: usize,
    pub(super) folded: bool,
    pub(super) message: Message,
    crm: bool,
    items: Rc<Vec<Value>>,
    search: String,
    groups: OnceCell<Vec<Group>>,
    /// Where each column's reference points, for the present `structure` and `items`.
    targets: OnceCell<Vec<Option<usize>>>,
    /// The editor's text as of the last action, or since the session left the screen.
    text: String,
    draft_key: Option<DraftKey>,
    drafts: HashMap<DraftKey, String>,
    /// The published revision a source was loaded from. A source without one cannot be published.
    revisions: HashMap<DraftKey, Value>,
    replaced: HashMap<DraftKey, (String, Option<Value>)>,
    last_preview: Option<String>,
    last_query: String,
    /// An agent can ask for its plan: not for a check of code, nor for the SQL of an Ozma server.
    explainable: bool,
    /// The hint of the last failure, the only part of it an agent may read.
    failure: Option<String>,
    note: Option<Note>,
}

impl Session {
    fn new(id: &str, engine: Engine) -> Self {
        Self {
            id: id.to_owned(),
            engine,
            name: String::new(),
            location: String::new(),
            production: false,
            index: None,
            mode: engine.modes()[0],
            busy: false,
            result: None,
            arrangement: Arrangement::default(),
            structure: None,
            view: ObjectView::Data,
            inspecting: false,
            cards: false,
            cards_shown: CARD_PAGE,
            folded: false,
            message: Message::default(),
            crm: false,
            items: Rc::default(),
            search: String::new(),
            groups: OnceCell::new(),
            targets: OnceCell::new(),
            text: String::new(),
            draft_key: None,
            drafts: HashMap::new(),
            revisions: HashMap::new(),
            replaced: HashMap::new(),
            last_preview: None,
            last_query: String::new(),
            explainable: true,
            failure: None,
            note: None,
        }
    }

    // What the view reads.

    pub(super) fn item(&self, index: usize) -> Option<Item<'_>> {
        self.items.get(index).map(Item::of)
    }

    fn selected(&self) -> Option<Item<'_>> {
        self.item(self.index?)
    }

    pub(super) fn search(&self) -> &str {
        &self.search
    }

    /// The objects the explorer's filter leaves, by schema and kind.
    pub(super) fn groups(&self) -> &[Group] {
        self.groups.get_or_init(|| {
            let search = self.search.to_lowercase();
            let mut groups: Vec<Group> = Vec::new();
            let mut known = HashMap::new();
            for (index, value) in self.items.iter().enumerate() {
                let Item { kind, schema, name } = Item::of(value);
                if !search.is_empty() && !format!("{schema} {name} {kind}").to_lowercase().contains(&search) {
                    continue;
                }
                let at = *known.entry((schema, kind)).or_insert_with(|| {
                    let plural = match kind {
                        "Entity" => Cow::Borrowed("Entities"),
                        "View" if self.engine == Engine::Ozma => Cow::Borrowed("UserViews"),
                        _ => Cow::Owned(format!("{kind}s")),
                    };
                    let label = if schema.is_empty() { plural.into_owned() } else { format!("{schema} · {plural}") };
                    groups.push(Group { label, items: Vec::new() });
                    groups.len() - 1
                });
                groups[at].items.push(index);
            }
            groups
        })
    }

    /// The text of an explorer without groups.
    pub(super) fn no_groups_text(&self) -> &'static str {
        if self.search.is_empty() { "No objects found" } else { "No matches" }
    }

    pub(super) fn has_structure(&self) -> bool {
        self.selected().is_some_and(|item| item.is_queryable() && !(self.engine == Engine::Ozma && item.kind == "View"))
    }

    pub(super) fn object_name(&self) -> String {
        self.selected().map(|item| joined(item.schema, item.name)).unwrap_or_default()
    }

    pub(super) fn is_read_only(&self) -> bool {
        self.engine == Engine::Files
    }

    pub(super) fn switcher_label(&self) -> String {
        format!("Connection {}, {}. Switch connection", self.name, self.engine.label())
    }

    pub(super) fn disconnect_label(&self) -> &'static str {
        if self.busy { "Stop & Disconnect" } else { "Disconnect" }
    }

    fn is_user_view(&self) -> bool {
        self.engine == Engine::Ozma && self.selected().is_some_and(|item| item.kind == "View")
    }

    /// The editor holds the source of the selected object.
    fn is_editing_source(&self) -> bool {
        match self.mode {
            Mode::FunQl => self.is_user_view(),
            Mode::JavaScript => self.engine == Engine::Ozma && self.selected().is_some_and(Item::is_code),
            _ => false,
        }
    }

    pub(super) fn editor_bar(&self) -> EditorBar {
        let view = self.is_user_view();
        let editing = self.is_editing_source();
        let loaded = self.has_revision();
        EditorBar {
            restore: self.draft_key.as_ref().is_some_and(|key| self.replaced.contains_key(key)),
            open_crm: self.crm && view && matches!(self.mode, Mode::View | Mode::FunQl),
            source: (view || editing).then_some(if editing && loaded { "Reload Source" } else { "Edit Source" }),
            publish: editing && loaded,
            validate: self.mode == Mode::FunQl,
            run: if self.mode == Mode::JavaScript { "Check" } else { "▶ Run" },
        }
    }

    /// The languages of the query editor.
    pub(super) fn mode_menu(&self) -> Vec<MenuEntry> {
        let entry = |&mode: &Mode| MenuEntry::Item { title: mode.label(self.engine).into(), action: MenuAction::Mode(mode), checked: Some(mode == self.mode), detail: None, production: false };
        self.engine.modes().iter().map(entry).collect()
    }

    pub(super) fn results_bar(&self, askable: bool) -> ResultsBar {
        let data = self.view == ObjectView::Data;
        let rows = data && self.has_rows();
        ResultsBar {
            tabs: self.has_structure(),
            filter: rows,
            ask: askable && if data { self.result.is_some() } else { self.structure.as_ref().is_some_and(|structure| structure.columns().is_some()) },
            slow: askable && data && self.slow().is_some(),
            presentation: (rows && self.engine == Engine::Ozma).then_some(if self.cards { "Table" } else { "Form" }),
            inspect: rows && !self.cards,
            copy: rows,
        }
    }

    fn slow(&self) -> Option<u64> {
        self.result.as_ref().filter(|_| self.explainable).and_then(ResultData::slow)
    }

    pub(super) fn context_line(&self) -> Cow<'static, str> {
        let name = self.object_name();
        if !name.is_empty() {
            name.into()
        } else if self.mode == Mode::Filter {
            "Choose a collection".into()
        } else {
            "Up to 250 rows".into()
        }
    }

    pub(super) fn stats_line(&self) -> Cow<'static, str> {
        match (self.note, &self.result) {
            (Some(Note::Copied), _) => "Copied".into(),
            (Some(Note::Working), _) => "Working…".into(),
            (None, None) => if self.busy { "Working…" } else { "" }.into(),
            (None, Some(result)) => {
                let count = self.arrangement.row_count(result).map(|count| if result.columns > 0 { count + " rows" } else { count });
                let parts = [
                    result.preview.then(|| "Preview".to_owned()),
                    count,
                    result.clipped.then(|| "Truncated".to_owned()),
                    self.arrangement.sort.map(|_| "Sorted locally".to_owned()),
                    Some(format!("{} ms", result.elapsed)),
                ];
                parts.into_iter().flatten().collect::<Vec<_>>().join(" · ").into()
            }
        }
    }

    pub(super) fn stats_tooltip(&self) -> String {
        let line = self.stats_line();
        if self.result.is_some() && self.arrangement.is_changed() { format!("{line}. {LOADED_ROWS_ONLY}") } else { line.into_owned() }
    }

    pub(super) fn has_rows(&self) -> bool {
        self.result.as_ref().is_some_and(|result| result.rows > 0)
    }

    pub(super) fn shows_inspector(&self) -> bool {
        self.inspecting && !self.cards && self.view == ObjectView::Data && self.has_rows()
    }

    /// The text of a structure pane that has no table.
    pub(super) fn structure_text(&self) -> Option<Cow<'static, str>> {
        match &self.structure {
            None => Some("Loading structure…".into()),
            Some(Structure::Failed(error)) => Some(format!("{error} Select the Structure tab to try again.").into()),
            Some(Structure::Columns(columns)) => columns.is_empty().then_some("No columns found. Refresh the catalog and try again.".into()),
        }
    }

    /// For each column of the structure, the object its reference points at. `find` runs once for each structure.
    pub(super) fn reference_targets(&self, find: impl Fn(&[Value], &str) -> Option<usize>) -> &[Option<usize>] {
        self.targets.get_or_init(|| {
            let columns = self.structure.as_ref().and_then(Structure::columns).map(|columns| &columns[..]).unwrap_or_default();
            columns.iter().map(|column| find(&self.items, column.references.as_deref()?)).collect()
        })
    }

    // How it changes.

    fn post(&self, kind: &str, extra: Value) -> Effect {
        Effect::Post(message(kind, Some(&self.id), extra))
    }

    fn sync(&mut self, text: &str) {
        if self.text != text {
            text.clone_into(&mut self.text);
        }
    }

    fn set_text(&mut self, text: String, out: &mut Out) {
        out.text |= self.text != text;
        self.text = text;
    }

    fn set_busy(&mut self, busy: bool, out: &mut Out) {
        self.busy = busy;
        self.note = busy.then_some(Note::Working);
        if busy {
            out.effects.push(Effect::Announce("Working…".into()));
        }
    }

    fn request(&mut self, kind: &str, extra: Value, out: &mut Out) {
        if self.busy {
            return;
        }
        out.notice = Some("");
        self.set_busy(true, out);
        out.effects.push(self.post(kind, extra));
    }

    fn set_structure(&mut self, structure: Option<Structure>) {
        self.structure = structure;
        self.targets = OnceCell::new();
    }

    /// What follows every change of the toolbar on the web page.
    fn settle(&mut self) {
        if self.view == ObjectView::Structure && !self.has_structure() {
            self.view = ObjectView::Data;
        }
        self.note = None;
    }

    fn clear_results(&mut self, text: impl Into<Cow<'static, str>>, out: &mut Out) {
        out.result |= self.result.take().is_some();
        self.failure = None;
        self.arrangement = Arrangement::default();
        self.cards = false;
        self.message = Message::new(text);
        self.settle();
    }

    fn key(&self, mode: Mode) -> DraftKey {
        let scoped = match mode {
            Mode::JavaScript | Mode::View | Mode::Filter => true,
            Mode::FunQl => self.selected().is_some_and(|item| item.kind == "View"),
            Mode::Sql => false,
        };
        let object = self.index.filter(|_| scoped).and_then(|index| self.items.get(index)).map(ObjectKey::of);
        DraftKey { mode, object }
    }

    fn has_revision(&self) -> bool {
        self.draft_key.as_ref().is_some_and(|key| self.revisions.contains_key(key))
    }

    fn revision(&self) -> Option<&Value> {
        self.revisions.get(self.draft_key.as_ref()?)
    }

    fn change_mode(&mut self, mode: Mode, text: Option<String>, out: &mut Out) {
        if let Some(key) = self.draft_key.take()
            && (!self.text.is_empty() || self.drafts.contains_key(&key))
        {
            self.drafts.insert(key, self.text.clone());
        }
        let key = self.key(mode);
        let text = text.or_else(|| self.drafts.get(&key).cloned()).unwrap_or_else(|| if matches!(mode, Mode::Filter | Mode::View) { "{}" } else { "" }.into());
        self.mode = mode;
        self.draft_key = Some(key);
        self.set_text(text, out);
        self.settle();
    }

    fn open(&mut self, index: usize, view: ObjectView, out: &mut Out) {
        let Some(item) = self.item(index) else { return };
        if self.busy {
            return;
        }
        let code = item.is_code();
        let mode = match self.engine {
            Engine::Ozma if code => Mode::JavaScript,
            Engine::Ozma if item.kind == "View" => Mode::View,
            Engine::Ozma => Mode::FunQl,
            _ => self.mode,
        };
        self.index = Some(index);
        self.view = view;
        self.set_structure(None);
        out.effects.push(Effect::FoldIfNarrow);
        self.clear_results("Choose an object or run a query.", out);
        self.change_mode(mode, None, out);
        if view == ObjectView::Structure {
            return self.show_tab(ObjectView::Structure, out);
        }
        // Loaded before: the draft stays as the person left it.
        if code && self.has_revision() {
            return;
        }
        self.last_query.clear();
        self.explainable = true;
        self.request(if code { "source" } else { "preview" }, json!({ "index": index }), out);
    }

    fn show_tab(&mut self, view: ObjectView, out: &mut Out) {
        self.view = view;
        if view == ObjectView::Structure {
            if self.structure.as_ref().and_then(Structure::columns).is_none() {
                self.set_structure(None);
                out.effects.push(self.post("describe", json!({ "index": self.index })));
            }
        } else if self.result.is_none() && self.failure.is_none() && self.selected().is_some_and(Item::is_queryable) {
            self.last_query.clear();
            self.explainable = true;
            self.request("preview", json!({ "index": self.index }), out);
        }
        self.settle();
    }

    fn replace_source(&mut self, text: String, revision: Option<Value>, out: &mut Out) {
        let Some(key) = self.draft_key.clone() else { return };
        if !self.text.is_empty() && self.text != text {
            self.replaced.insert(key.clone(), (self.text.clone(), self.revisions.get(&key).cloned()));
        }
        match revision.filter(Value::is_string) {
            Some(revision) => self.revisions.insert(key, revision),
            None => self.revisions.remove(&key),
        };
        self.change_mode(self.mode, Some(text), out);
    }

    fn apply_draft(&mut self, draft: &Value, out: &mut Out) {
        if !draft.is_object() {
            return;
        }
        out.effects.push(Effect::FoldToWidth);
        self.index = position(&draft["index"]).filter(|index| *index < self.items.len());
        let mode = draft["mode"].as_str().and_then(Mode::parse).unwrap_or(self.mode);
        self.change_mode(mode, None, out);
        if mode == Mode::FunQl
            && self.selected().is_some_and(|item| item.kind == "View")
            && let Some(arguments) = draft["argumentsText"].as_str()
        {
            let key = self.key(Mode::View);
            if let Some(old) = self.drafts.insert(key.clone(), arguments.to_owned())
                && old != arguments
            {
                self.replaced.insert(key, (old, None));
            }
        }
        self.replace_source(string(&draft["text"]), Some(draft["revision"].clone()), out);
        self.view = ObjectView::Data;
        self.clear_results("Review the editor selection before running it.", out);
        out.effects.push(Effect::FocusEditor);
    }

    fn load_catalog(&mut self, message: &Value, out: &mut Out) {
        if let Some(engine) = message["engine"].as_str().and_then(Engine::parse) {
            self.engine = engine;
        }
        self.crm = message["crm"] == true;
        self.items = Rc::new(message["items"].as_array().cloned().unwrap_or_default());
        self.groups = OnceCell::new();
        self.index = None;
        self.production = message["production"] == true;
        self.set_structure(None);
        self.view = ObjectView::Data;
        self.name = string(&message["name"]);
        self.change_mode(self.mode, None, out);
        self.clear_results(
            if self.items.is_empty() { "This database has no objects yet. Run a query to create one, then refresh the catalog." } else { "Choose an object or run a query." },
            out,
        );
        self.apply_draft(&message["draft"], out);
        if message["busy"] == true {
            self.set_busy(true, out);
        }
    }

    fn show_result(&mut self, message: &Value, out: &mut Out) {
        self.clear_results("", out);
        let result = ResultData::parse(&message["result"], &message["elapsed"], message["preview"] == true);
        self.last_query = string(&message["text"]);
        // A preview shows its statement, but never over what the person typed.
        if result.preview && (self.text.trim().is_empty() || self.last_preview.as_ref() == Some(&self.text)) {
            self.last_preview = Some(self.last_query.clone());
            self.set_text(self.last_query.clone(), out);
        }
        if result.columns == 0 {
            self.message = Message::new("Statement completed.");
        } else if result.rows == 0 {
            self.message = Message::new("The query returned no rows.");
        }
        self.cards = self.engine == Engine::Ozma && result.form && result.rows > 0;
        self.cards_shown = CARD_PAGE;
        self.result = Some(result);
        out.result = true;
        out.effects.push(Effect::Announce(self.stats_line().into_owned()));
    }

    fn receive(&mut self, message: &Value, out: &mut Out) {
        let kind = message["type"].as_str().unwrap_or_default();
        match kind {
            // These leave a pending request alone.
            "copied" => {
                self.note = Some(Note::Copied);
                out.effects.push(Effect::Announce("Copied".into()));
                return;
            }
            "structure" => {
                if position(&message["index"]) == self.index {
                    self.set_structure(Some(Structure::parse(message)));
                    self.settle();
                }
                return;
            }
            "error" | "cancelled" | "catalog" | "published" | "source" | "draft" | "opening" | "result" => {}
            _ => return,
        }
        self.set_busy(false, out);
        out.notice = Some("");
        match kind {
            "error" => {
                self.view = ObjectView::Data;
                self.clear_results("", out);
                self.failure = Some(filled(&message["hint"]).unwrap_or(REQUEST_FAILED).to_owned());
                self.message = Message {
                    text: "The request failed. Check the query and run it again.".into(),
                    detail: filled(&message["error"]).map(str::to_owned),
                    action: Some(MessageAction::Ask),
                };
            }
            "cancelled" => self.clear_results("Cancelled. Nothing was run.", out),
            "catalog" => self.load_catalog(message, out),
            "published" => {
                let Some((name, view)) = self.selected().map(|item| (item.name.to_owned(), item.kind == "View")) else { return };
                if let Some(key) = &self.draft_key {
                    self.revisions.insert(key.clone(), message["revision"].clone());
                }
                if view {
                    self.change_mode(Mode::View, None, out);
                }
                self.clear_results(format!("Published {name}."), out);
            }
            "source" => {
                let Some(index) = position(&message["index"]).filter(|index| *index < self.items.len()) else { return };
                self.index = Some(index);
                let mode = if self.selected().is_some_and(|item| item.kind == "View") { Mode::FunQl } else { Mode::JavaScript };
                self.change_mode(mode, None, out);
                self.replace_source(string(&message["text"]), Some(message["revision"].clone()), out);
                self.clear_results("Source loaded. Changes stay local.", out);
            }
            "draft" => self.apply_draft(&message["draft"], out),
            "opening" => self.set_busy(true, out),
            _ => self.show_result(message, out),
        }
    }

    fn run(&mut self, mode: &'static str, selection: &str, out: &mut Out) {
        let text = if selection.is_empty() { self.text.clone() } else { selection.to_owned() };
        if text.trim().is_empty() {
            out.notice = Some("Enter a query first.");
            return;
        }
        if self.busy {
            return;
        }
        self.view = ObjectView::Data;
        self.clear_results("Working…", out);
        let arguments = self.view_arguments();
        let message = json!({ "index": self.index, "mode": mode, "text": text, "argumentsText": arguments });
        self.last_query = text;
        self.explainable = self.engine != Engine::Ozma || matches!(mode, "funql" | "view");
        self.request("query", message, out);
    }

    /// The arguments typed for the selected view, while the editor holds something else.
    fn view_arguments(&self) -> Option<&str> {
        self.selected().filter(|item| item.kind == "View")?;
        self.drafts.get(&self.key(Mode::View)).map(String::as_str)
    }

    fn send_draft(&self, kind: &str, out: &mut Out) {
        let view = self.mode == Mode::View && self.selected().is_some_and(|item| item.kind == "View");
        let arguments = if view { Some(self.text.as_str()) } else { self.view_arguments() };
        out.effects.push(self.post(kind, json!({
            "index": self.index, "mode": self.mode.key(), "text": self.text, "revision": self.revision(), "argumentsText": arguments,
        })));
    }

    fn ask(&self, kind: AskKind, out: &mut Out) {
        out.effects.push(Effect::Ask { session: Some(self.id.clone()), kind, object: self.object_name(), query: self.last_query.clone(), hint: self.failure.clone() });
    }

    fn ask_slow(&self, out: &mut Out) {
        // The query of a UserView is on the server: what ran here are its arguments.
        let arguments = self.engine == Engine::Ozma && serde_json::from_str::<serde_json::Map<String, Value>>(&self.last_query).is_ok();
        let query = if arguments { String::new() } else { self.last_query.clone() };
        out.effects.push(Effect::Ask { session: Some(self.id.clone()), kind: AskKind::Slow(self.slow()), object: self.object_name(), query, hint: None });
    }

    /// What a restart of the extension host must not lose; `connection` is the session's entry in the roster.
    fn keep(mut self, connection: Option<&Profile>) -> Option<Kept> {
        let key = self.draft_key.take().unwrap_or_else(|| self.key(self.mode));
        if !self.text.is_empty() || self.drafts.contains_key(&key) {
            self.drafts.insert(key, mem::take(&mut self.text));
        }
        let object = self.index.and_then(|index| self.items.get(index)).map(ObjectKey::of);
        let (name, location) = connection.map_or((self.name, self.location), |profile| (profile.name.clone(), profile.location.clone()));
        let kept = Kept {
            engine: self.engine,
            name,
            location,
            mode: self.mode,
            object,
            drafts: self.drafts.into_iter().collect(),
            replaced: self.replaced.into_iter().map(|(key, (text, _))| (key, text)).collect(),
            last_preview: self.last_preview,
        };
        let filled = kept.drafts.iter().chain(&kept.replaced).any(|(key, text)| !is_blank(key.mode, text));
        filled.then_some(kept)
    }

    /// Takes the texts back before the first catalog, whose `items` these are. Answers the object that was selected,
    /// and whether a text lost its object: those wait under Restore Draft of their mode without an object.
    fn resume(&mut self, kept: Kept, items: &[Value]) -> (Option<usize>, bool) {
        self.mode = kept.mode;
        self.last_preview = kept.last_preview;
        let place = |key: &DraftKey| match &key.object {
            None => Some(key.clone()),
            Some(object) => object.find(items).map(|index| DraftKey { mode: key.mode, object: Some(ObjectKey::of(&items[index])) }),
        };
        let mut lost = Vec::new();
        for (key, text) in kept.drafts {
            match place(&key).filter(|key| !self.drafts.contains_key(key)) {
                Some(key) => drop(self.drafts.insert(key, text)),
                None => lost.push((key, text)),
            }
        }
        for (key, text) in kept.replaced {
            match place(&key).filter(|key| !self.replaced.contains_key(key)) {
                Some(key) => drop(self.replaced.insert(key, (text, None))),
                None => lost.push((key, text)),
            }
        }
        lost.retain(|(key, text)| !is_blank(key.mode, text));
        lost.sort_by(|(a, _), (b, _)| {
            let name = |key: &DraftKey| key.object.as_ref().map(|object| (object.schema.clone(), object.name.clone()));
            name(a).cmp(&name(b))
        });
        let any_lost = !lost.is_empty();
        for (key, text) in lost {
            let (waiting, _) = self.replaced.entry(DraftKey { mode: key.mode, object: None }).or_default();
            if !waiting.is_empty() {
                waiting.push_str("\n\n");
            }
            waiting.push_str(&text);
        }
        (kept.object.and_then(|object| object.find(items)), any_lost)
    }

    /// The session leaves the screen: what only the screen had goes.
    fn hide(&mut self) {
        self.note = None;
        self.cards_shown = CARD_PAGE;
    }
}

// The panel.

pub(super) enum Screen<'a> {
    /// Nothing came from the extension yet.
    Starting,
    Home,
    Work(&'a Session),
}

#[derive(Default)]
pub(super) struct Workspace {
    pub(super) roster: Roster,
    pub(super) form: Form,
    /// A request of the home screen is running.
    pub(super) home_busy: bool,
    /// "Connecting to …" beside the switcher.
    pub(super) connecting: Option<String>,
    pub(super) notice: Option<String>,
    /// The agent's chat can be asked about data.
    pub(super) askable: bool,
    home: bool,
    shown: Option<String>,
    sessions: HashMap<String, Session>,
    /// Messages for a session whose catalog did not come yet.
    inbox: HashMap<String, Vec<Value>>,
    /// For the session of the next catalog.
    resumed: Option<Kept>,
}

impl Workspace {
    pub(super) fn screen(&self) -> Screen<'_> {
        match self.session() {
            Some(session) => Screen::Work(session),
            None if self.home => Screen::Home,
            None => Screen::Starting,
        }
    }

    /// The session on screen.
    pub(super) fn session(&self) -> Option<&Session> {
        self.sessions.get(self.shown.as_ref()?)
    }

    fn session_mut(&mut self) -> Option<&mut Session> {
        self.sessions.get_mut(self.shown.as_ref()?)
    }

    pub(super) fn connect_label(&self) -> &'static str {
        match self.form.engine {
            _ if self.home_busy => "Connecting…",
            Some(Engine::Sqlite) => "Choose File…",
            Some(Engine::Files) => "Choose Files…",
            _ => "Connect",
        }
    }

    pub(super) fn switcher_menu(&self) -> Vec<MenuEntry> {
        let Roster { sessions, saved } = &self.roster;
        let mut entries = vec![MenuEntry::Group("Connected")];
        entries.extend(sessions.iter().map(|profile| MenuEntry::profile(profile, MenuAction::Switch(profile.id.clone()), Some(self.shown.as_ref() == Some(&profile.id)))));
        if !saved.is_empty() {
            entries.extend([MenuEntry::Separator, MenuEntry::Group("Saved")]);
            entries.extend(saved.iter().map(|profile| MenuEntry::profile(profile, MenuAction::Connect { id: profile.id.clone(), name: profile.name.clone() }, None)));
        }
        entries.extend([
            MenuEntry::Separator,
            MenuEntry::action("New Connection…", MenuAction::Home { form: true }),
            MenuEntry::action("All Connections", MenuAction::Home { form: false }),
        ]);
        if let Some(id) = &self.shown {
            entries.push(MenuEntry::action("Disconnect", MenuAction::Disconnect(id.clone())));
        }
        entries
    }

    fn set_notice(&mut self, text: Option<&str>, effects: &mut Vec<Effect>) {
        self.notice = text.filter(|text| !text.is_empty()).map(str::to_owned);
        effects.extend(self.notice.clone().map(Effect::Announce));
    }

    /// Carries out what a change of the session on screen asks for.
    fn finish(&mut self, out: Out) -> Vec<Effect> {
        let mut effects = Vec::with_capacity(out.effects.len() + 2);
        if let Some(notice) = out.notice {
            self.set_notice(Some(notice), &mut effects);
        }
        if out.text
            && let Some(session) = self.session()
        {
            effects.push(Effect::SetEditor(session.text.clone()));
        }
        if out.result {
            effects.push(Effect::ShowResult);
        }
        effects.extend(out.effects);
        effects
    }

    fn act(&mut self, text: &str, action: impl FnOnce(&mut Session, &mut Out)) -> Vec<Effect> {
        let mut out = Out::default();
        let Some(session) = self.session_mut() else { return Vec::new() };
        session.sync(text);
        action(session, &mut out);
        self.finish(out)
    }

    /// An action whose control is disabled while a request runs.
    fn act_idle(&mut self, text: &str, action: impl FnOnce(&mut Session, &mut Out)) -> Vec<Effect> {
        self.act(text, |session, out| {
            if !session.busy {
                action(session, out);
            }
        })
    }

    fn hide_session(&mut self, text: &str) {
        if let Some(session) = self.session_mut() {
            session.sync(text);
            session.hide();
        }
        self.shown = None;
    }

    /// Keeps the sessions the host still has. A list the message lacks stays.
    fn set_roster(&mut self, sessions: &Value, saved: &Value, effects: &mut Vec<Effect>) {
        if let Some(sessions) = Profile::list(sessions) {
            self.roster.sessions = sessions;
        }
        if let Some(saved) = Profile::list(saved) {
            self.roster.saved = saved;
        }
        let live: HashSet<&str> = self.roster.sessions.iter().map(|profile| profile.id.as_str()).collect();
        let shown = self.shown.as_deref();
        self.inbox.retain(|id, _| live.contains(id.as_str()));
        self.sessions.retain(|id, _| {
            let kept = live.contains(id.as_str()) || shown == Some(id);
            if !kept {
                effects.push(Effect::Forget(id.clone()));
            }
            kept
        });
    }

    fn show_form(&mut self, open: bool) {
        self.form.open = open;
        self.form.closable = !(self.roster.sessions.is_empty() && self.roster.saved.is_empty());
    }

    fn show_home(&mut self, message: &Value, text: &str) -> Vec<Effect> {
        let mut effects = vec![Effect::Switched];
        // The web page took the reply that leads home for the end of the session's request.
        if let Some(session) = self.session_mut() {
            session.busy = false;
        }
        self.set_notice(message["error"].as_str(), &mut effects);
        self.hide_session(text);
        self.home = true;
        self.form.setup(message);
        self.set_roster(message.get("sessions").unwrap_or(&json!([])), &message["profiles"], &mut effects);
        let asked = message["engine"].as_str();
        self.show_form(self.roster.sessions.is_empty() && self.roster.saved.is_empty() || asked.is_some() || message["form"] == true);
        self.form.reset(asked.and_then(Engine::parse));
        self.home_busy = message["connecting"] == true;
        effects.push(Effect::ResetForm { all: true });
        if message["form"] == true {
            effects.push(Effect::FocusField(Field::Name));
        }
        effects
    }

    /// Another session's catalog takes the screen.
    fn show_catalog(&mut self, id: &str, message: &Value, text: &str) -> Vec<Effect> {
        let Some(engine) = message["engine"].as_str().and_then(Engine::parse) else { return Vec::new() };
        self.hide_session(text);
        self.connecting = None;
        let mut out = Out::default();
        let mut session = Session::new(id, engine);
        let connection = message["sessions"].as_array().and_then(|sessions| sessions.iter().find(|profile| profile["id"] == id));
        session.location = connection.map(|profile| string(&profile["location"])).unwrap_or_default();
        let items = message["items"].as_array().map(Vec::as_slice).unwrap_or_default();
        let resumed = self.resumed.take().map(|kept| session.resume(kept, items));
        session.receive(message, &mut out);
        // A draft that came with the catalog has chosen its own object and mode.
        if let Some((Some(index), _)) = resumed.filter(|_| !message["draft"].is_object()) {
            session.index = Some(index);
            session.change_mode(session.mode, None, &mut out);
        }
        for queued in self.inbox.remove(id).unwrap_or_default() {
            session.receive(&queued, &mut out);
        }
        if resumed.is_some_and(|(_, lost)| lost) {
            out.notice = Some(LOST_OBJECTS);
        }
        self.sessions.insert(id.to_owned(), session);
        self.shown = Some(id.to_owned());
        let mut effects = self.enter_work();
        self.set_roster(&message["sessions"], &message["saved"], &mut effects);
        // `enter_work` gave both.
        out.text = false;
        out.result = false;
        effects.extend(self.finish(out));
        effects
    }

    fn enter_work(&mut self) -> Vec<Effect> {
        let mut effects = vec![Effect::Switched];
        if mem::take(&mut self.home) {
            effects.push(Effect::ClearSecrets);
        }
        if let Some(session) = self.session() {
            effects.push(Effect::SetEditor(session.text.clone()));
        }
        effects.push(Effect::ShowResult);
        effects
    }

    /// `text` is that of the query editor.
    pub(super) fn receive(&mut self, message: &Value, text: &str) -> Vec<Effect> {
        let mut effects = Vec::new();
        let id = message["session"].as_str();
        match message["type"].as_str().unwrap_or_default() {
            "setup" => {
                if self.form.setup(message) {
                    effects.push(Effect::ResetForm { all: false });
                }
            }
            "askable" => self.askable = true,
            "sessions" => {
                self.connecting = None;
                self.set_roster(&message["sessions"], &message["saved"], &mut effects);
                if let Some(notice) = filled(&message["notice"]) {
                    self.set_notice(Some(notice), &mut effects);
                }
            }
            "connectError" => {
                self.connecting = None;
                self.set_notice(message["error"].as_str(), &mut effects);
                if self.shown.is_none() {
                    self.home_busy = false;
                }
            }
            "show" => return id.map(|id| self.switch_to(id, text)).unwrap_or_default(),
            "home" => {
                effects = self.show_home(message, text);
            }
            "catalog" if message["show"] == true => return id.map(|id| self.show_catalog(id, message, text)).unwrap_or_default(),
            kind => {
                if kind == "catalog" {
                    self.set_roster(&message["sessions"], &message["saved"], &mut effects);
                }
                if let Some(id) = id.filter(|id| self.shown.as_deref() != Some(id)) {
                    // Not on screen: its own state moves on, and the screen does not.
                    match self.sessions.get_mut(id) {
                        Some(session) => session.receive(message, &mut Out::default()),
                        None => self.inbox.entry(id.to_owned()).or_default().push(message.clone()),
                    }
                } else if self.shown.is_some() {
                    effects.extend(self.act(text, |session, out| session.receive(message, out)));
                } else if matches!(kind, "error" | "cancelled" | "opening") {
                    self.home_busy = kind == "opening";
                    self.set_notice(message["error"].as_str(), &mut effects);
                }
            }
        }
        effects
    }

    /// Takes the texts of the sessions out as their extension host stops, in the order of the roster. `text` is that of
    /// the query editor.
    pub(super) fn keep(&mut self, text: &str) -> Vec<Kept> {
        self.hide_session(text);
        let mut kept = Vec::new();
        for profile in &self.roster.sessions {
            kept.extend(self.sessions.remove(&profile.id).and_then(|session| session.keep(Some(profile))));
        }
        let mut ended: Vec<Session> = mem::take(&mut self.sessions).into_values().collect();
        ended.sort_by(|a, b| a.id.cmp(&b.id));
        kept.extend(ended.into_iter().filter_map(|session| session.keep(None)));
        kept
    }

    /// The session of the catalog that comes next continues with these texts.
    pub(super) fn resume(&mut self, kept: Kept) {
        self.resumed = Some(kept);
    }

    // The home screen's actions.

    pub(super) fn choose(&mut self, engine: Engine) -> Vec<Effect> {
        if self.home_busy || !self.form.engines.contains(&engine) {
            return Vec::new();
        }
        self.form.choose(engine);
        vec![Effect::ResetForm { all: false }]
    }

    /// New Connection.
    pub(super) fn toggle_form(&mut self) -> Vec<Effect> {
        if self.home_busy {
            return Vec::new();
        }
        self.show_form(!self.form.open);
        if self.form.open { vec![Effect::FocusField(Field::Name)] } else { Vec::new() }
    }

    pub(super) fn cancel_form(&mut self) -> Vec<Effect> {
        if self.home_busy {
            return Vec::new();
        }
        self.show_form(false);
        vec![Effect::FocusNewConnection]
    }

    fn home_request(&mut self, message: Value) -> Vec<Effect> {
        if self.home_busy {
            return Vec::new();
        }
        self.notice = None;
        self.home_busy = true;
        vec![Effect::Post(message)]
    }

    /// The form's button.
    pub(super) fn connect(&mut self, values: &FormValues) -> Vec<Effect> {
        if self.home_busy {
            return Vec::new();
        }
        if let Some((field, text)) = self.form.problem(values) {
            let mut effects = vec![Effect::FocusField(field)];
            self.set_notice(Some(text), &mut effects);
            return effects;
        }
        self.form.connect_message(values).map(|message| self.home_request(message)).unwrap_or_default()
    }

    /// The row of a saved connection.
    pub(super) fn connect_saved(&mut self, id: &str) -> Vec<Effect> {
        self.home_request(message("connect", None, json!({ "id": id })))
    }

    pub(super) fn pick(&mut self, action: MenuAction, text: &str) -> Vec<Effect> {
        match action {
            MenuAction::Mode(mode) => self.change_mode(mode, text),
            MenuAction::Switch(id) => self.switch_to(&id, text),
            MenuAction::Connect { id, name } => {
                self.notice = None;
                let connecting = format!("Connecting to {name}…");
                self.connecting = Some(connecting.clone());
                vec![Effect::Announce(connecting), Effect::Post(message("connect", None, json!({ "id": id })))]
            }
            MenuAction::Home { form } => vec![Effect::Post(message("home", None, json!({ "form": form.then_some(true) })))],
            MenuAction::Disconnect(id) => vec![Effect::Post(message("disconnect", Some(&id), Value::Null))],
            MenuAction::Edit { kind, id } => self.home_request(message(kind, None, json!({ "id": id }))),
        }
    }

    // The workspace's actions. `text` is that of the query editor.

    pub(super) fn switch_to(&mut self, id: &str, text: &str) -> Vec<Effect> {
        if self.shown.as_deref() == Some(id) {
            return Vec::new();
        }
        self.connecting = None;
        self.notice = None;
        if !self.sessions.contains_key(id) {
            // The catalog that answers this takes the screen.
            return vec![Effect::Post(message("switch", Some(id), Value::Null))];
        }
        self.hide_session(text);
        self.shown = Some(id.to_owned());
        let mut effects = self.enter_work();
        effects.push(Effect::Post(message("switch", Some(id), json!({ "cached": true }))));
        effects
    }

    /// Works while a request runs, and stops it.
    pub(super) fn disconnect(&self) -> Vec<Effect> {
        self.shown.iter().map(|id| Effect::Post(message("disconnect", Some(id), Value::Null))).collect()
    }

    /// Refresh Catalog.
    pub(super) fn refresh(&mut self, text: &str) -> Vec<Effect> {
        self.act(text, |session, out| session.request("catalog", Value::Null, out))
    }

    pub(super) fn filter_objects(&mut self, search: &str) {
        if let Some(session) = self.session_mut()
            && session.search != search
        {
            search.clone_into(&mut session.search);
            session.groups = OnceCell::new();
        }
    }

    pub(super) fn set_folded(&mut self, folded: bool) {
        if let Some(session) = self.session_mut() {
            session.folded = folded;
        }
    }

    pub(super) fn open_object(&mut self, index: usize, text: &str) -> Vec<Effect> {
        self.act(text, |session, out| session.open(index, ObjectView::Data, out))
    }

    /// The object a column's reference points at, one of `Session::reference_targets`.
    pub(super) fn open_reference(&mut self, index: usize, text: &str) -> Vec<Effect> {
        self.act(text, |session, out| session.open(index, ObjectView::Structure, out))
    }

    pub(super) fn change_mode(&mut self, mode: Mode, text: &str) -> Vec<Effect> {
        self.act_idle(text, |session, out| {
            if session.engine.modes().contains(&mode) {
                session.change_mode(mode, None, out);
            }
        })
    }

    /// Runs `selection`, or the whole text when it is empty.
    pub(super) fn run(&mut self, text: &str, selection: &str) -> Vec<Effect> {
        self.act(text, |session, out| session.run(session.mode.key(), selection, out))
    }

    pub(super) fn validate(&mut self, text: &str, selection: &str) -> Vec<Effect> {
        self.act_idle(text, |session, out| session.run("validate", selection, out))
    }

    /// Edit Source and Reload Source.
    pub(super) fn source(&mut self, text: &str) -> Vec<Effect> {
        self.act_idle(text, |session, out| {
            let Some(item) = session.selected() else { return };
            if item.kind == "View" && session.mode != Mode::FunQl {
                session.change_mode(Mode::FunQl, None, out);
                if session.has_revision() {
                    return;
                }
            }
            session.request("source", json!({ "index": session.index }), out);
        })
    }

    pub(super) fn publish(&mut self, text: &str) -> Vec<Effect> {
        self.act(text, |session, out| {
            let message = json!({ "index": session.index, "text": session.text, "revision": session.revision() });
            session.request("publish", message, out);
        })
    }

    /// Open UserView.
    pub(super) fn open_crm(&mut self, text: &str) -> Vec<Effect> {
        self.act_idle(text, |session, out| session.send_draft("crm", out))
    }

    pub(super) fn open_in_editor(&mut self, text: &str) -> Vec<Effect> {
        self.act_idle(text, |session, out| session.send_draft("editor", out))
    }

    pub(super) fn restore_draft(&mut self, text: &str) -> Vec<Effect> {
        self.act_idle(text, |session, out| {
            let Some(key) = session.draft_key.clone() else { return };
            let Some((previous, revision)) = session.replaced.remove(&key) else { return };
            session.replace_source(previous, revision, out);
            session.replaced.remove(&key);
        })
    }

    pub(super) fn show_tab(&mut self, view: ObjectView, text: &str) -> Vec<Effect> {
        self.act_idle(text, |session, out| session.show_tab(view, out))
    }

    /// The grid filtered or sorted its rows and shows `shown` of them.
    pub(super) fn arranged(&mut self, filter: &str, sort: Option<(usize, bool)>, shown: usize) {
        let Some(session) = self.session_mut() else { return };
        session.arrangement.set(filter, sort, shown);
        session.message = Message::new(if shown == 0 { NO_MATCHING_ROW } else { "" });
        session.cards_shown = CARD_PAGE;
        session.note = None;
    }

    pub(super) fn set_inspecting(&mut self, inspecting: bool) {
        if let Some(session) = self.session_mut() {
            session.inspecting = inspecting;
        }
    }

    /// Form and Table.
    pub(super) fn toggle_cards(&mut self) {
        if let Some(session) = self.session_mut().filter(|session| !session.busy && session.has_rows()) {
            session.cards = !session.cards;
            session.cards_shown = CARD_PAGE;
            session.settle();
        }
    }

    /// Show More under the records.
    pub(super) fn show_more_cards(&mut self) {
        if let Some(session) = self.session_mut() {
            session.cards_shown += CARD_PAGE;
        }
    }

    pub(super) fn copy(&self, text: &str) -> Vec<Effect> {
        self.session().map(|session| session.post("copy", json!({ "text": text }))).into_iter().collect()
    }

    /// The inspector's Copy. `None` is NULL.
    pub(super) fn copy_value(&self, value: Option<&str>) -> Vec<Effect> {
        self.copy(value.unwrap_or("NULL"))
    }

    /// Ask Agent above the results.
    pub(super) fn ask(&mut self, text: &str) -> Vec<Effect> {
        self.act_idle(text, |session, out| session.ask(if session.view == ObjectView::Structure { AskKind::Structure } else { AskKind::Results }, out))
    }

    /// Analyze with Agent beside a slow result.
    pub(super) fn ask_slow(&mut self, text: &str) -> Vec<Effect> {
        self.act_idle(text, |session, out| session.ask_slow(out))
    }

    /// Ask Agent under a failure. Shown only while `askable`.
    pub(super) fn ask_error(&mut self, text: &str) -> Vec<Effect> {
        self.act_idle(text, |session, out| session.ask(AskKind::Error, out))
    }
}

// An object or result tab.

pub(super) struct ObjectTab {
    pub(super) title: String,
    /// The object of the tab. A tab of a query file has none.
    pub(super) object: Option<String>,
    pub(super) has_structure: bool,
    pub(super) askable: bool,
    /// New Query is offered.
    pub(super) has_query: bool,
    pub(super) production: bool,
    pub(super) busy: bool,
    pub(super) result: Option<ResultData>,
    pub(super) arrangement: Arrangement,
    pub(super) structure: Option<Structure>,
    pub(super) view: ObjectView,
    pub(super) inspecting: bool,
    pub(super) message: Message,
    /// The statement of the last result.
    text: String,
    failure: Option<String>,
}

impl Default for ObjectTab {
    fn default() -> Self {
        Self {
            title: String::new(),
            object: None,
            has_structure: false,
            askable: false,
            has_query: false,
            production: false,
            // The extension loads a tab as soon as it is ready.
            busy: true,
            result: None,
            arrangement: Arrangement::default(),
            structure: None,
            view: ObjectView::Data,
            inspecting: false,
            message: Message::default(),
            text: String::new(),
            failure: None,
        }
    }
}

impl ObjectTab {
    pub(super) fn heading(&self) -> &str {
        self.object.as_deref().unwrap_or(&self.title)
    }

    pub(super) fn refresh_label(&self) -> &'static str {
        if self.object.is_some() { "Refresh" } else { "Run Again" }
    }

    /// Filter, Inspector and Copy are offered.
    pub(super) fn has_rows(&self) -> bool {
        self.view == ObjectView::Data && self.result.as_ref().is_some_and(|result| result.rows > 0)
    }

    pub(super) fn shows_inspector(&self) -> bool {
        self.inspecting && self.has_rows()
    }

    pub(super) fn shows_ask(&self) -> bool {
        self.askable
            && match self.view {
                ObjectView::Data => self.result.is_some() || self.failure.is_some(),
                ObjectView::Structure => self.structure.as_ref().is_some_and(|structure| structure.columns().is_some()),
            }
    }

    pub(super) fn stats_line(&self) -> Cow<'static, str> {
        if self.busy {
            return "Working…".into();
        }
        let Some(result) = &self.result else { return "".into() };
        let unit = match (result.columns, result.rows) {
            (0, _) => "",
            (_, 1) => " row",
            _ => " rows",
        };
        let parts = [
            self.arrangement.row_count(result).map(|count| count + unit),
            result.clipped.then(|| "First rows only".to_owned()),
            self.arrangement.sort.map(|_| "Sorted locally".to_owned()),
            Some(format!("{} ms", result.elapsed)),
        ];
        parts.into_iter().flatten().collect::<Vec<_>>().join(" · ").into()
    }

    pub(super) fn stats_tooltip(&self) -> Option<&'static str> {
        self.arrangement.is_changed().then_some(LOADED_ROWS_ONLY)
    }

    /// The text of a structure pane that has no table.
    pub(super) fn structure_text(&self) -> Option<Cow<'static, str>> {
        match &self.structure {
            None => Some("Loading structure…".into()),
            Some(Structure::Failed(error)) => Some(format!("{error} Choose Refresh to try again.").into()),
            Some(Structure::Columns(_)) => None,
        }
    }

    fn clear(&mut self, effects: &mut Vec<Effect>) {
        if self.result.take().is_some() {
            effects.push(Effect::ShowResult);
        }
        self.failure = None;
        self.arrangement = Arrangement::default();
    }

    pub(super) fn receive(&mut self, message: &Value) -> Vec<Effect> {
        let mut effects = Vec::new();
        match message["type"].as_str().unwrap_or_default() {
            "open" => {
                self.title = string(&message["title"]);
                self.object = message["object"].as_str().map(str::to_owned);
                self.has_structure = message["structure"] == true;
                self.askable = message["askable"] == true;
                self.has_query = message["query"] == true;
            }
            "structure" => self.structure = Some(Structure::parse(message)),
            // The old rows stay until the new ones come.
            "loading" => self.busy = true,
            "cancelled" => {
                self.busy = false;
                self.clear(&mut effects);
                self.message = Message::new("Nothing was run.");
            }
            "offline" => {
                self.busy = false;
                if self.result.is_none() {
                    self.message = Message { action: Some(MessageAction::Connect), ..Message::new("The database is not connected.") };
                }
            }
            "error" => {
                self.busy = false;
                self.clear(&mut effects);
                self.failure = Some(filled(&message["hint"]).unwrap_or(REQUEST_FAILED).to_owned());
                self.message = Message { detail: filled(&message["error"]).map(str::to_owned), ..Message::new(REQUEST_FAILED) };
            }
            "result" => {
                self.busy = false;
                self.clear(&mut Vec::new());
                let result = ResultData::parse(&message["result"], &message["result"]["elapsed"], false);
                self.text = string(&message["text"]);
                self.production = message["production"] == true;
                self.message = Message::new(match (result.columns, result.rows) {
                    (0, _) => "Statement completed.",
                    (_, 0) => "There are no rows.",
                    _ => "",
                });
                self.result = Some(result);
                effects.extend([Effect::ShowResult, Effect::Announce(self.stats_line().into_owned())]);
            }
            _ => {}
        }
        effects
    }

    fn post(kind: &str, extra: Value) -> Vec<Effect> {
        vec![Effect::Post(message(kind, None, extra))]
    }

    /// Reads the rows again; also the Connect button of an offline tab.
    pub(super) fn run(&self) -> Vec<Effect> {
        Self::post("run", Value::Null)
    }

    pub(super) fn refresh(&mut self) -> Vec<Effect> {
        if self.busy {
            return Vec::new();
        }
        if self.view == ObjectView::Data {
            return self.run();
        }
        self.structure = None;
        self.show_tab(ObjectView::Structure)
    }

    pub(super) fn show_tab(&mut self, view: ObjectView) -> Vec<Effect> {
        self.view = view;
        if view == ObjectView::Data || self.structure.as_ref().and_then(Structure::columns).is_some() {
            return Vec::new();
        }
        self.structure = None;
        Self::post("describe", Value::Null)
    }

    /// The grid filtered or sorted its rows and shows `shown` of them.
    pub(super) fn arranged(&mut self, filter: &str, sort: Option<(usize, bool)>, shown: usize) {
        self.arrangement.set(filter, sort, shown);
        self.message = Message::new(if shown == 0 { NO_MATCHING_ROW } else { "" });
    }

    pub(super) fn copy(&self, text: &str) -> Vec<Effect> {
        Self::post("copy", json!({ "text": text }))
    }

    /// The inspector's Copy. `None` is NULL.
    pub(super) fn copy_value(&self, value: Option<&str>) -> Vec<Effect> {
        self.copy(value.unwrap_or_default())
    }

    pub(super) fn ask(&self) -> Vec<Effect> {
        let kind = match self.view {
            ObjectView::Structure => AskKind::Structure,
            ObjectView::Data if self.failure.is_some() => AskKind::Error,
            ObjectView::Data => AskKind::Results,
        };
        vec![Effect::Ask { session: None, kind, object: self.object.clone().unwrap_or_default(), query: self.text.clone(), hint: self.failure.clone() }]
    }

    /// Analyze with Agent is offered.
    pub(super) fn slow(&self) -> Option<u64> {
        self.result.as_ref().filter(|_| self.askable && self.view == ObjectView::Data).and_then(ResultData::slow)
    }

    pub(super) fn ask_slow(&self) -> Vec<Effect> {
        vec![Effect::Ask { session: None, kind: AskKind::Slow(self.slow()), object: self.object.clone().unwrap_or_default(), query: self.text.clone(), hint: None }]
    }

    /// New Query.
    pub(super) fn query(&self) -> Vec<Effect> {
        Self::post("query", Value::Null)
    }

    /// Opens the object of a `schema.table.column` reference.
    pub(super) fn reference(&self, reference: &str) -> Vec<Effect> {
        let name = reference.rsplit_once('.').map_or(reference, |(object, _)| object);
        Self::post("reference", json!({ "name": name }))
    }
}
