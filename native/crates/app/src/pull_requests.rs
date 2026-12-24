//! The pull requests of a repository's GitHub remote: which remote, whose token, the query of the view's filters and
//! the pages it answers, the files a pull request changes and its checkout. Everything here that takes a `Connection`
//! blocks and runs on the background. The view is `workbench/pull_requests_view.rs`.
//!
//! With a token one GraphQL query lists the pull requests with their review and check state. Without one the REST
//! search lists a public repository's, which has neither.

use std::collections::{BTreeSet, HashSet};
use std::fmt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use exthost::request::{Request, request};
use serde_json::{Value, json};

use crate::git_command::{OUTPUT_LIMIT, prepare, run_to_end};

#[cfg(test)]
pub(crate) mod tests;

const GITHUB: &str = "github.com";
const API_VERSION: &str = "2022-11-28";
const PAGE_SIZE: u64 = 30;
/// GitHub's search answers no result past the first 1000.
const SEARCH_LIMIT: u64 = 1000;
const TOKEN_TIMEOUT: Duration = Duration::from_secs(10);
/// Only for commands that change nothing: one that writes, stopped, leaves lock files and a half-switched tree.
const READ: Option<Duration> = Some(Duration::from_secs(60));
const READ_REMOTE: Option<Duration> = Some(Duration::from_secs(300));
const WRITE: Option<Duration> = None;
/// Fetches commits without naming them. A server that sends nothing for a minute ends it, as no timeout does.
const FETCH: [&str; 11] = ["-c", "http.lowSpeedLimit=1", "-c", "http.lowSpeedTime=60", "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--no-auto-maintenance", "--"];
/// For every git call: git 2.47 and later tell each credential helper not to ask.
const GIT_CONFIG: [&str; 2] = ["-c", "credential.interactive=never"];

const LIST_QUERY: &str = "query($query: String!, $first: Int!, $after: String, $owner: String!, $name: String!, $meta: Boolean!) {
  viewer @include(if: $meta) { login }
  repository(owner: $owner, name: $name) @include(if: $meta) {
    labels(first: 100, orderBy: { field: NAME, direction: ASC }) { nodes { name } }
    assignableUsers(first: 100) { nodes { login } }
  }
  search(type: ISSUE, query: $query, first: $first, after: $after) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest {
      number title state isDraft createdAt reviewDecision baseRefName baseRefOid
      author { __typename login }
      labels(first: 20) { nodes { name } }
      assignees(first: 10) { nodes { login } }
      commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
    } }
  }
}";

/// A GitHub repository a git remote names.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Repository {
    /// The git remote's name.
    pub remote: String,
    pub host: String,
    pub owner: String,
    pub name: String,
}

impl Repository {
    pub fn web_url(&self, number: u64) -> String {
        format!("https://{}/{}/{}/pull/{number}", self.host, self.owner, self.name)
    }

    pub fn is_github(&self) -> bool {
        self.host == GITHUB
    }

    /// The API of the remote's own host: the only place a token goes.
    fn rest(&self) -> String {
        if self.host == GITHUB { "https://api.github.com".to_owned() } else { format!("https://{}/api/v3", self.host) }
    }

    fn graphql(&self) -> String {
        if self.host == GITHUB { "https://api.github.com/graphql".to_owned() } else { format!("https://{}/api/graphql", self.host) }
    }
}

/// `host`, `owner` and `name` of a remote's URL: `https://`, `ssh://`, `git://` or `user@host:path`.
fn parse_remote_url(url: &str) -> Option<(String, String, String)> {
    let (authority, path) = match url.split_once("://") {
        Some((scheme, rest)) => {
            let (authority, path) = rest.split_once('/')?;
            let host = authority.rsplit_once('@').map_or(authority, |(_, host)| host);
            let host = match (scheme, host.split_once(':')) {
                (_, None) => host,
                // An ssh port says nothing about the host's web server.
                ("ssh" | "git+ssh", Some((host, _))) | ("https", Some((host, "443"))) => host,
                _ => return None,
            };
            if !matches!(scheme, "https" | "http" | "ssh" | "git+ssh" | "git") {
                return None;
            }
            (host, path)
        }
        None => {
            let (authority, path) = url.split_once(':')?;
            (authority.rsplit_once('@').map_or(authority, |(_, host)| host), path)
        }
    };
    let host = authority.to_ascii_lowercase();
    let ssh = !url.contains("://") || url.starts_with("ssh://") || url.starts_with("git+ssh://");
    let host = match host.as_str() {
        "ssh.github.com" if ssh => GITHUB.to_owned(),
        "www.github.com" if !ssh => GITHUB.to_owned(),
        // gh gives github.com's token for any name below it, and a tenant's for any name below the tenant's.
        _ if host.ends_with(".github.com") => return None,
        _ if host.strip_suffix(".ghe.com").is_some_and(|tenant| tenant.is_empty() || tenant.contains('.')) => return None,
        _ => host,
    };
    let path = path.trim_matches('/');
    let (owner, name) = path.strip_suffix(".git").unwrap_or(path).split_once('/')?;
    let host_like = host.contains('.') && !host.starts_with(['-', '.']) && !host.ends_with('.') && host.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-.".contains(&byte));
    let segment = |text: &str| !text.is_empty() && text != "." && text != ".." && text.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-._".contains(&byte));
    (host_like && segment(owner) && segment(name)).then(|| (host, owner.to_owned(), name.to_owned()))
}

/// The remotes of `git remote -v` that could be on GitHub: `upstream` first, then `origin`, then the others in order.
pub fn remotes(output: &str) -> Vec<Repository> {
    let mut remotes: Vec<Repository> = output
        .lines()
        .filter_map(|line| {
            let (remote, rest) = line.split_once('\t')?;
            let url = rest.split(" (fetch)").next().filter(|url| url.len() < rest.len())?;
            let (host, owner, name) = parse_remote_url(url)?;
            is_ref_name(remote).then(|| Repository { remote: remote.to_owned(), host, owner, name })
        })
        .collect();
    remotes.sort_by_key(|repository| match repository.remote.as_str() {
        "upstream" => 0,
        "origin" => 1,
        _ => 2,
    });
    remotes
}

/// A name that stays one ref, and never an option, on a git command line (git check-ref-format).
pub fn is_ref_name(name: &str) -> bool {
    let refused = |c: char| c.is_whitespace() || c.is_control() || "~^:?*[\\".contains(c);
    !name.is_empty() && !name.starts_with(['-', '/', '.']) && !name.ends_with(['/', '.']) && !name.ends_with(".lock") && !name.contains("..") && !name.contains("@{") && !name.contains("//") && !name.contains(refused)
}

fn is_object_id(id: &str) -> bool {
    matches!(id.len(), 40 | 64) && id.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// A GitHub token, in memory only. It has no way out but `authorization`, and its `Debug` names nothing.
#[derive(Clone, PartialEq, Eq)]
pub struct Token(String);

impl Token {
    fn new(text: &str) -> Option<Token> {
        let text = text.trim();
        (!text.is_empty() && text.bytes().all(|byte| byte.is_ascii_graphic())).then(|| Token(text.to_owned()))
    }

    fn authorization(&self) -> String {
        format!("Bearer {}", self.0)
    }
}

impl fmt::Debug for Token {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("Token(..)")
    }
}

/// The git program and the root of the repository it runs in.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Git {
    pub program: String,
    pub root: PathBuf,
}

/// A program to run to its end.
pub struct Tool<'a> {
    pub program: &'a str,
    pub args: &'a [&'a str],
    pub directory: Option<&'a Path>,
    /// Added to the environment.
    pub env: &'a [(String, String)],
    pub input: &'a str,
    /// None for a command that writes.
    pub timeout: Option<Duration>,
}

/// A request to a repository's API; a body makes it a POST.
pub struct Call<'a> {
    pub url: &'a str,
    pub body: Option<&'a [u8]>,
    pub token: Option<&'a Token>,
}

/// The programs and the network, which the tests answer themselves.
pub trait Connection: Send + Sync {
    /// The program's output, or what it printed when it failed.
    fn run(&self, tool: &Tool) -> Result<Vec<u8>, String>;
    fn request(&self, call: &Call) -> Result<(u16, Vec<u8>), String>;
}

pub struct System;

impl Connection for System {
    fn run(&self, tool: &Tool) -> Result<Vec<u8>, String> {
        let mut command = Command::new(tool.program);
        command.args(tool.args);
        if let Some(directory) = tool.directory {
            command.current_dir(directory);
        }
        prepare(&mut command);
        command.envs([("GH_PROMPT_DISABLED", "1"), ("GH_NO_UPDATE_NOTIFIER", "1"), ("GIT_OPTIONAL_LOCKS", "0")]);
        command.envs(tool.env.iter().map(|(name, value)| (name, value)));
        if tool.program == "gh" && !tool.args.contains(&GITHUB) {
            // gh gives these to any host it is asked about, signed in or not.
            for name in ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"] {
                command.env_remove(name);
            }
        }
        run_to_end(command, tool.program, tool.input.into(), tool.timeout, OUTPUT_LIMIT).map(|(output, _)| output).map_err(|error| error.message)
    }

    fn request(&self, call: &Call) -> Result<(u16, Vec<u8>), String> {
        let authorization = call.token.map(Token::authorization);
        let mut headers = vec![("Accept", "application/vnd.github+json"), ("X-GitHub-Api-Version", API_VERSION), ("User-Agent", crate::product::name_short())];
        headers.extend(authorization.as_deref().map(|authorization| ("Authorization", authorization)));
        if call.body.is_some() {
            headers.push(("Content-Type", "application/json"));
        }
        let method = if call.body.is_some() { "POST" } else { "GET" };
        let response = request(&Request { url: call.url, method, headers: &headers, body: call.body, timeout: Duration::from_secs(30), follow_redirects: false }).map_err(|error| error.to_string())?;
        Ok((response.status, response.body))
    }
}

/// Why there is no answer, as the view says it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Problem {
    /// No remote is on GitHub or on a GitHub Enterprise host gh is signed in to.
    NoRemote,
    /// The repository does not exist, or only someone signed in may see it.
    NotFound { signed_in: bool },
    /// GitHub refused the token.
    SignIn,
    RateLimited { signed_in: bool },
    /// A tracked file has changes.
    DirtyTree,
    /// Files git does not track, ignored ones too, are in the way.
    Overwrites(Vec<String>),
    Other(String),
}

impl Problem {
    /// Signing in with gh may help.
    pub fn asks_sign_in(&self) -> bool {
        matches!(self, Problem::NotFound { signed_in: false } | Problem::SignIn | Problem::RateLimited { signed_in: false })
    }
}

impl fmt::Display for Problem {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Problem::NoRemote => "This repository has no GitHub remote.",
            Problem::NotFound { signed_in: false } => "The repository is private or does not exist.",
            Problem::NotFound { signed_in: true } => "The repository does not exist, or your account has no access to it.",
            Problem::SignIn => "GitHub did not accept the saved credentials.",
            Problem::RateLimited { .. } => "GitHub's request limit is reached. Try again later.",
            Problem::DirtyTree => "Commit or stash your changes before you check out a pull request.",
            Problem::Overwrites(files) => {
                let more = if files.len() > 5 { ", ..." } else { "" };
                return write!(formatter, "The check out would overwrite files that git does not track: {}{more}. Move or delete them, then try again.", files[..files.len().min(5)].join(", "));
            }
            Problem::Other(message) => message,
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StateFilter {
    Open,
    Closed,
    Merged,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReviewFilter {
    None,
    Required,
    Approved,
    ChangesRequested,
    /// These two need a signed-in user.
    RequestedFromMe,
    ReviewedByMe,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Sort {
    Newest,
    Oldest,
    MostCommented,
    RecentlyUpdated,
    LeastRecentlyUpdated,
}

impl StateFilter {
    pub const ALL: [StateFilter; 3] = [StateFilter::Open, StateFilter::Closed, StateFilter::Merged];

    pub fn label(self) -> &'static str {
        match self {
            StateFilter::Open => "Open",
            StateFilter::Closed => "Closed",
            StateFilter::Merged => "Merged",
        }
    }
}

impl ReviewFilter {
    pub const ALL: [ReviewFilter; 6] = [ReviewFilter::None, ReviewFilter::Required, ReviewFilter::Approved, ReviewFilter::ChangesRequested, ReviewFilter::RequestedFromMe, ReviewFilter::ReviewedByMe];

    pub fn label(self) -> &'static str {
        match self {
            ReviewFilter::None => "No Reviews",
            ReviewFilter::Required => "Review Required",
            ReviewFilter::Approved => "Approved",
            ReviewFilter::ChangesRequested => "Changes Requested",
            ReviewFilter::RequestedFromMe => "Awaiting Review from You",
            ReviewFilter::ReviewedByMe => "Reviewed by You",
        }
    }

    pub fn needs_sign_in(self) -> bool {
        matches!(self, ReviewFilter::RequestedFromMe | ReviewFilter::ReviewedByMe)
    }

    fn term(self) -> &'static str {
        match self {
            ReviewFilter::None => "review:none",
            ReviewFilter::Required => "review:required",
            ReviewFilter::Approved => "review:approved",
            ReviewFilter::ChangesRequested => "review:changes_requested",
            ReviewFilter::RequestedFromMe => "review-requested:@me",
            ReviewFilter::ReviewedByMe => "reviewed-by:@me",
        }
    }
}

impl Sort {
    pub const ALL: [Sort; 5] = [Sort::Newest, Sort::Oldest, Sort::MostCommented, Sort::RecentlyUpdated, Sort::LeastRecentlyUpdated];

    pub fn label(self) -> &'static str {
        match self {
            Sort::Newest => "Newest",
            Sort::Oldest => "Oldest",
            Sort::MostCommented => "Most Commented",
            Sort::RecentlyUpdated => "Recently Updated",
            Sort::LeastRecentlyUpdated => "Least Recently Updated",
        }
    }

    fn field_and_order(self) -> (&'static str, &'static str) {
        match self {
            Sort::Newest => ("created", "desc"),
            Sort::Oldest => ("created", "asc"),
            Sort::MostCommented => ("comments", "desc"),
            Sort::RecentlyUpdated => ("updated", "desc"),
            Sort::LeastRecentlyUpdated => ("updated", "asc"),
        }
    }
}

/// The signed-in user in an author or assignee filter.
pub const ME: &str = "@me";

/// What the view's search field and chips ask for.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Filters {
    pub text: String,
    pub state: Option<StateFilter>,
    /// A login as GitHub's search takes it: `name`, `app/name` for a bot or `ME`.
    pub author: Option<String>,
    pub label: Option<String>,
    pub assignee: Option<String>,
    pub review: Option<ReviewFilter>,
    pub sort: Option<Sort>,
}

impl Filters {
    /// What the view starts with.
    pub fn open() -> Filters {
        Filters { state: Some(StateFilter::Open), ..Filters::default() }
    }

    /// Whether something keeps pull requests out of the list; an order does not.
    pub fn narrows(&self) -> bool {
        *self != Filters { sort: self.sort, ..Filters::default() }
    }

    /// GitHub's search query, without the order.
    fn query(&self, repository: &Repository) -> String {
        let mut terms = vec![format!("repo:{}/{}", repository.owner, repository.name), "is:pr".to_owned()];
        terms.extend(self.state.map(|state| match state {
            StateFilter::Open => "is:open".to_owned(),
            StateFilter::Closed => "is:closed is:unmerged".to_owned(),
            StateFilter::Merged => "is:merged".to_owned(),
        }));
        for (qualifier, value) in [("author", &self.author), ("label", &self.label), ("assignee", &self.assignee)] {
            terms.extend(value.as_deref().map(|value| if value == ME { format!("{qualifier}:{ME}") } else { format!("{qualifier}:{}", quoted(value)) }));
        }
        terms.extend(self.review.map(|review| review.term().to_owned()));
        // Quoted, a typed word is text: `repo:` or `is:` in it cannot widen the search.
        terms.extend(self.text.split_whitespace().map(quoted).filter(|word| word.len() > 2));
        terms.join(" ")
    }
}

fn quoted(value: &str) -> String {
    format!("\"{}\"", value.replace(|c: char| c == '"' || c == '\\' || c.is_control(), ""))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State {
    Open,
    Draft,
    Merged,
    Closed,
}

impl State {
    pub fn label(self) -> &'static str {
        match self {
            State::Open => "Open",
            State::Draft => "Draft",
            State::Merged => "Merged",
            State::Closed => "Closed",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Review {
    Required,
    Approved,
    ChangesRequested,
}

impl Review {
    pub fn label(self) -> &'static str {
        match self {
            Review::Required => "Review Required",
            Review::Approved => "Approved",
            Review::ChangesRequested => "Changes Requested",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Checks {
    Passed,
    Failed,
    Pending,
}

impl Checks {
    pub fn label(self) -> &'static str {
        match self {
            Checks::Passed => "Checks Passed",
            Checks::Failed => "Checks Failed",
            Checks::Pending => "Checks Pending",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PullRequest {
    pub number: u64,
    pub title: String,
    pub author: String,
    /// The author is an app, which the search names `app/<login>`.
    pub bot: bool,
    /// Milliseconds since the epoch.
    pub created: i64,
    pub state: State,
    pub labels: Vec<String>,
    pub assignees: Vec<String>,
    /// None without a token or when the repository asks for none.
    pub review: Option<Review>,
    pub checks: Option<Checks>,
    /// The base branch and its commit; the REST search has neither.
    base: Option<Base>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Base {
    branch: String,
    commit: String,
}

impl PullRequest {
    /// The author as `Filters::author` takes it.
    pub fn author_filter(&self) -> String {
        if self.bot { format!("app/{}", self.author) } else { self.author.clone() }
    }

    fn from_graphql(node: &Value) -> Option<PullRequest> {
        let state = match node["state"].as_str()? {
            "MERGED" => State::Merged,
            "CLOSED" => State::Closed,
            _ if node["isDraft"] == true => State::Draft,
            _ => State::Open,
        };
        Some(PullRequest {
            number: node["number"].as_u64()?,
            title: node["title"].as_str()?.to_owned(),
            author: node["author"]["login"].as_str().unwrap_or("ghost").to_owned(),
            bot: node["author"]["__typename"] == "Bot",
            created: timestamp(&node["createdAt"]),
            state,
            labels: strings(&node["labels"]["nodes"], "name"),
            assignees: strings(&node["assignees"]["nodes"], "login"),
            review: match node["reviewDecision"].as_str() {
                Some("APPROVED") => Some(Review::Approved),
                Some("CHANGES_REQUESTED") => Some(Review::ChangesRequested),
                Some("REVIEW_REQUIRED") => Some(Review::Required),
                _ => None,
            },
            checks: match node["commits"]["nodes"][0]["commit"]["statusCheckRollup"]["state"].as_str() {
                Some("SUCCESS") => Some(Checks::Passed),
                Some("FAILURE" | "ERROR") => Some(Checks::Failed),
                Some(_) => Some(Checks::Pending),
                None => None,
            },
            base: Base::new(&node["baseRefName"], &node["baseRefOid"]),
        })
    }

    fn from_search(item: &Value) -> Option<PullRequest> {
        let state = match () {
            _ if item["pull_request"]["merged_at"].is_string() => State::Merged,
            _ if item["state"] == "closed" => State::Closed,
            _ if item["draft"] == true => State::Draft,
            _ => State::Open,
        };
        let login = item["user"]["login"].as_str().unwrap_or("ghost");
        Some(PullRequest {
            number: item["number"].as_u64()?,
            title: item["title"].as_str()?.to_owned(),
            author: login.strip_suffix("[bot]").unwrap_or(login).to_owned(),
            bot: login.ends_with("[bot]"),
            created: timestamp(&item["created_at"]),
            state,
            labels: strings(&item["labels"], "name"),
            assignees: strings(&item["assignees"], "login"),
            review: None,
            checks: None,
            base: None,
        })
    }
}

impl Base {
    /// None for a name or a commit that must not reach a git command line.
    fn new(branch: &Value, commit: &Value) -> Option<Base> {
        let (branch, commit) = (branch.as_str()?, commit.as_str()?);
        (is_ref_name(branch) && is_object_id(commit)).then(|| Base { branch: branch.to_owned(), commit: commit.to_owned() })
    }
}

fn timestamp(value: &Value) -> i64 {
    value.as_str().and_then(|text| chrono::DateTime::parse_from_rfc3339(text).ok()).map_or(0, |date| date.timestamp_millis())
}

fn strings(values: &Value, key: &str) -> Vec<String> {
    values.as_array().into_iter().flatten().filter_map(|value| value[key].as_str()).map(str::to_owned).collect()
}

/// Where the next page starts.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Cursor {
    After(String),
    Page(u64),
}

/// What the filters can offer besides what the list shows.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Meta {
    pub labels: Vec<String>,
    pub people: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Page {
    pub items: Vec<PullRequest>,
    pub total: u64,
    pub next: Option<Cursor>,
    /// With a token, on the first page.
    pub meta: Option<Meta>,
}

/// The repository asked and the token it is asked with.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Session {
    pub repository: Repository,
    pub token: Option<Token>,
}

impl Session {
    pub fn signed_in(&self) -> bool {
        self.token.is_some()
    }
}

fn run_git(connection: &dyn Connection, git: &Git, args: &[&str], timeout: Option<Duration>) -> Result<String, Problem> {
    run_git_with(connection, git, args, &[], timeout)
}

fn run_git_with(connection: &dyn Connection, git: &Git, args: &[&str], env: &[(String, String)], timeout: Option<Duration>) -> Result<String, Problem> {
    let args = [&GIT_CONFIG, args].concat();
    let output = connection.run(&Tool { program: &git.program, args: &args, directory: Some(&git.root), env, input: "", timeout }).map_err(Problem::Other)?;
    Ok(String::from_utf8_lossy(&output).into_owned())
}

/// The empty folder the git commands of one check out or fetch look for hooks in, removed with it. A hook in the tree
/// would be the pull request's own code. git's `/dev/null` is no such place on Windows: there it can name a folder on
/// the current drive, which another user may make.
struct NoHooks(PathBuf);

impl NoHooks {
    fn new(git: &Git) -> Result<NoHooks, Problem> {
        #[cfg(windows)]
        // The profile's own folder: %TEMP% can be one that others write to.
        let parent = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
        #[cfg(not(windows))]
        let parent = Some(std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from).filter(|folder| folder.is_dir()).unwrap_or_else(std::env::temp_dir));
        NoHooks::in_folder(parent.as_deref().ok_or_else(|| NoHooks::failed("there is no folder of the user's own"))?, git)
    }

    fn in_folder(parent: &Path, git: &Git) -> Result<NoHooks, Problem> {
        let failed = NoHooks::failed::<std::io::Error>;
        // Links resolved, to tell where it is. The path git gets is not the `\\?\` one this gives on Windows.
        let resolved = parent.canonicalize().map_err(failed)?;
        // A root git cannot have is an error of the git calls to come.
        if git.root.canonicalize().is_ok_and(|root| resolved.starts_with(root)) {
            return Err(NoHooks::failed("the folder for temporary files is in the repository"));
        }
        let parent = if cfg!(windows) { std::path::absolute(parent).map_err(failed)? } else { resolved };
        let folder = parent.join(format!("rscode-no-hooks-{:016x}{:016x}", NoHooks::random()?, NoHooks::random()?));
        if folder.to_str().is_none() {
            return Err(NoHooks::failed("the path of the folder for temporary files is not Unicode"));
        }
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        // Fails when something has the name already.
        builder.create(&folder).map_err(failed)?;
        Ok(NoHooks(folder))
    }

    fn random() -> Result<u64, Problem> {
        getrandom::u64().map_err(NoHooks::failed)
    }

    fn failed<T: fmt::Display>(reason: T) -> Problem {
        Problem::Other(format!("Could not turn off Git hooks, so nothing was changed: {reason}."))
    }

    /// Runs a command that writes, without a hook: no script, and none of the config (`hook.<name>.command`, git 2.54).
    fn run(&self, connection: &dyn Connection, git: &Git, args: &[&str]) -> Result<(), Problem> {
        let config = run_git(connection, git, &["config", "--null", "--name-only", "--list"], READ)?;
        let hooks: BTreeSet<&str> = config.split('\0').filter_map(|key| Some(key.strip_prefix("hook.")?.rsplit_once('.')?.0)).collect();
        // Through the environment: `-c` ends a name at its first `=`.
        let mut env = vec![("GIT_CONFIG_COUNT".to_owned(), hooks.len().to_string())];
        for (index, hook) in hooks.into_iter().enumerate() {
            env.push((format!("GIT_CONFIG_KEY_{index}"), format!("hook.{hook}.enabled")));
            env.push((format!("GIT_CONFIG_VALUE_{index}"), "false".to_owned()));
        }
        let folder = format!("core.hooksPath={}", self.0.to_str().expect("checked when it was made"));
        run_git_with(connection, git, &[&["-c", folder.as_str()], args].concat(), &env, WRITE).map(drop).map_err(|problem| match problem {
            Problem::Other(message) => match overwritten_files(&message) {
                files if files.is_empty() => Problem::Other(message),
                files => Problem::Overwrites(files),
            },
            problem => problem,
        })
    }
}

impl Drop for NoHooks {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir(&self.0);
    }
}

/// The files git names when it refuses to overwrite what it does not track.
fn overwritten_files(message: &str) -> Vec<String> {
    let refused = |line: &&str| line.contains("untracked working tree files would be overwritten") || line.contains("would lose untracked files in them");
    message.lines().skip_while(|line| !refused(line)).skip(1).take_while(|line| line.starts_with('\t')).map(|line| line.trim().to_owned()).collect()
}

/// The first remote on github.com, or on an Enterprise host gh has a token for.
pub fn connect(connection: &dyn Connection, git: &Git) -> Result<Session, Problem> {
    for repository in remotes(&run_git(connection, git, &["remote", "-v"], READ)?) {
        let token = token(connection, git, &repository.host);
        if token.is_some() || repository.host == GITHUB {
            return Ok(Session { repository, token });
        }
    }
    Err(Problem::NoRemote)
}

/// gh's token for the host, else for github.com what git's credential helper keeps. Another host's password is not
/// asked for: nothing says that the host is GitHub's. What the programs print on a failure is dropped.
fn token(connection: &dyn Connection, git: &Git, host: &str) -> Option<Token> {
    let gh = connection.run(&Tool { program: "gh", args: &["auth", "token", "--hostname", host], directory: None, env: &[], input: "", timeout: Some(TOKEN_TIMEOUT) });
    if let Some(token) = gh.ok().and_then(|output| Token::new(std::str::from_utf8(&output).ok()?)) {
        return Some(token);
    }
    if host != GITHUB {
        return None;
    }
    let input = format!("protocol=https\nhost={host}\n\n");
    let output = connection.run(&Tool { program: &git.program, args: &[&GIT_CONFIG[..], &["credential", "fill"]].concat(), directory: Some(&git.root), env: &[], input: &input, timeout: Some(TOKEN_TIMEOUT) }).ok()?;
    std::str::from_utf8(&output).ok()?.lines().find_map(|line| line.strip_prefix("password=")).and_then(Token::new)
}

/// The id of the github.com account behind the commits of `email`: from a no-reply address, else GitHub is asked about a
/// commit its remote already has, so no address and no unpublished commit leaves (extensions/github/src/
/// historyItemDetailsProvider.ts `getUserIdFromNoReplyEmail`, `_getCommitAuthor`). None when no account has the address.
pub fn account(connection: &dyn Connection, session: &Session, git: &Git, email: &str) -> Result<Option<u64>, Problem> {
    let no_reply = email.strip_suffix("@users.noreply.github.com").and_then(|name| name.split_once('+')).and_then(|(id, _)| id.parse().ok());
    if no_reply.is_some() {
        return Ok(no_reply);
    }
    let repository = &session.repository;
    let output = run_git(connection, git, &["rev-list", "--max-count=1", "--fixed-strings", &format!("--author=<{email}>"), &format!("--remotes={}", repository.remote)], READ)?;
    let commit = output.trim();
    if !is_object_id(commit) {
        return Err(Problem::Other("The author has no published commit.".to_owned()));
    }
    // The list leaves out the patches that the commit's own address answers with.
    let url = format!("{}/repos/{}/{}/commits?sha={commit}&per_page=1", repository.rest(), repository.owner, repository.name);
    let answer = call(connection, session, &url, None)?;
    if answer[0]["sha"] != commit {
        return Err(unexpected());
    }
    Ok(answer[0]["author"]["id"].as_u64())
}

/// The first page and the ones after it until `count` pull requests came: a list as long as before.
pub fn reload(connection: &dyn Connection, session: &Session, filters: &Filters, count: usize) -> Result<Page, Problem> {
    let mut page = load(connection, session, filters, None)?;
    while page.items.len() < count
        && let Some(cursor) = &page.next
    {
        let next = load(connection, session, filters, Some(cursor))?;
        page.items.extend(next.items);
        page.next = next.next;
    }
    Ok(page)
}

/// One page of the pull requests `filters` let through.
pub fn load(connection: &dyn Connection, session: &Session, filters: &Filters, cursor: Option<&Cursor>) -> Result<Page, Problem> {
    let repository = &session.repository;
    let query = filters.query(repository);
    let (field, order) = filters.sort.unwrap_or(Sort::Newest).field_and_order();
    if session.signed_in() {
        let after = match cursor {
            Some(Cursor::After(after)) => Some(after),
            _ => None,
        };
        let variables = json!({ "query": format!("{query} sort:{field}-{order}"), "first": PAGE_SIZE, "after": after, "owner": repository.owner, "name": repository.name, "meta": cursor.is_none() });
        let body = json!({ "query": LIST_QUERY, "variables": variables }).to_string();
        let answer = call(connection, session, &repository.graphql(), Some(body.as_bytes()))?;
        return graphql_page(&answer);
    }
    let page = match cursor {
        Some(Cursor::Page(page)) => *page,
        _ => 1,
    };
    let url = format!("{}/search/issues?q={}&sort={field}&order={order}&per_page={PAGE_SIZE}&page={page}", repository.rest(), percent_encode(&query));
    let answer = call(connection, session, &url, None)?;
    let items: Vec<PullRequest> = answer["items"].as_array().ok_or_else(unexpected)?.iter().filter_map(PullRequest::from_search).collect();
    let total = answer["total_count"].as_u64().unwrap_or_default();
    let next = (!items.is_empty() && page * PAGE_SIZE < total.min(SEARCH_LIMIT)).then_some(Cursor::Page(page + 1));
    Ok(Page { items, total, next, meta: None })
}

fn graphql_page(answer: &Value) -> Result<Page, Problem> {
    let data = &answer["data"];
    // A null repository comes beside a search without results, not in place of it.
    if let Some(error) = answer["errors"].as_array().and_then(|errors| errors.first()).filter(|_| data["search"].is_null() || data.get("repository").is_some_and(Value::is_null)) {
        return Err(match error["type"].as_str() {
            Some("RATE_LIMITED") => Problem::RateLimited { signed_in: true },
            Some("NOT_FOUND") => Problem::NotFound { signed_in: true },
            _ => Problem::Other(github_message(&error["message"])),
        });
    }
    let search = &data["search"];
    let nodes = search["nodes"].as_array().ok_or_else(unexpected)?;
    let next = search["pageInfo"]["endCursor"].as_str().filter(|_| search["pageInfo"]["hasNextPage"] == true).map(|cursor| Cursor::After(cursor.to_owned()));
    let meta = data["repository"].is_object().then(|| Meta { labels: strings(&data["repository"]["labels"]["nodes"], "name"), people: strings(&data["repository"]["assignableUsers"]["nodes"], "login") });
    Ok(Page { items: nodes.iter().filter_map(PullRequest::from_graphql).collect(), total: search["issueCount"].as_u64().unwrap_or_default(), next, meta })
}

fn call(connection: &dyn Connection, session: &Session, url: &str, body: Option<&[u8]>) -> Result<Value, Problem> {
    let (status, body) = connection.request(&Call { url, body, token: session.token.as_ref() }).map_err(|error| Problem::Other(format!("Could not reach {}: {error}", session.repository.host)))?;
    let answer: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let signed_in = session.signed_in();
    let message = answer["message"].as_str().unwrap_or_default();
    match status {
        200..300 if !answer.is_null() => Ok(answer),
        200..300 => Err(unexpected()),
        300..=399 => Err(Problem::Other("GitHub answered with a redirect: the repository may have moved. Update the remote's URL.".to_owned())),
        401 => Err(Problem::SignIn),
        429 => Err(Problem::RateLimited { signed_in }),
        403 if message.to_ascii_lowercase().contains("rate limit") => Err(Problem::RateLimited { signed_in }),
        404 => Err(Problem::NotFound { signed_in }),
        // The search's answer for a repository it does not show.
        422 if answer["errors"][0]["message"].as_str().is_some_and(|message| message.contains("cannot be searched")) => Err(Problem::NotFound { signed_in }),
        _ if message.is_empty() => Err(Problem::Other(format!("GitHub answered with status {status}."))),
        _ => Err(Problem::Other(github_message(&answer["message"]))),
    }
}

fn unexpected() -> Problem {
    Problem::Other("GitHub's answer could not be read.".to_owned())
}

fn github_message(message: &Value) -> String {
    format!("GitHub: {}", message.as_str().unwrap_or("unknown error").chars().take(200).collect::<String>())
}

fn percent_encode(text: &str) -> String {
    let mut encoded = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-._~".contains(&byte) {
            encoded.push(byte as char);
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

/// A file a pull request changes, its paths relative to the repository's root.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChangedFile {
    pub original: Option<String>,
    pub modified: Option<String>,
}

/// What a pull request changes: the files between `base`, where its branch left the base branch, and `head`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Changes {
    pub base: String,
    pub head: String,
    pub files: Vec<ChangedFile>,
}

/// Fetches the pull request's commits, which no local ref then names, and lists the files it changes.
pub fn changes(connection: &dyn Connection, session: &Session, git: &Git, pull_request: &PullRequest) -> Result<Changes, Problem> {
    let repository = &session.repository;
    let number = pull_request.number;
    let no_hooks = NoHooks::new(git)?;
    let base = match pull_request.base.clone() {
        Some(base) => base,
        None => {
            let detail = call(connection, session, &format!("{}/repos/{}/{}/pulls/{number}", repository.rest(), repository.owner, repository.name), None)?;
            Base::new(&detail["base"]["ref"], &detail["base"]["sha"]).ok_or_else(unexpected)?
        }
    };
    let head_ref = format!("refs/pull/{number}/head");
    let base_ref = format!("refs/heads/{}", base.branch);
    let listed = run_git(connection, git, &["ls-remote", "--", &repository.remote, &head_ref, &base_ref], READ_REMOTE)?;
    let head = listed_commit(&listed, &head_ref).ok_or_else(|| Problem::Other(format!("The commits of pull request #{number} are gone.")))?;
    // An open pull request is compared with its base branch as it is now, a finished one with the base it had.
    let open = matches!(pull_request.state, State::Open | State::Draft);
    let base = listed_commit(&listed, &base_ref).filter(|_| open).unwrap_or(&base.commit);
    no_hooks.run(connection, git, &[&FETCH[..], &[&repository.remote, base, head]].concat())?;
    let fork_point = run_git(connection, git, &["merge-base", base, head], READ)?;
    let fork_point = Some(fork_point.trim()).filter(|id| is_object_id(id)).ok_or_else(|| Problem::Other("The pull request shares no commit with its base branch.".to_owned()))?;
    let files = run_git(connection, git, &["diff", "--name-status", "-z", "--find-renames", "--no-ext-diff", fork_point, head, "--"], READ)?;
    Ok(Changes { base: fork_point.to_owned(), head: head.to_owned(), files: changed_files(&files) })
}

/// The commit `git ls-remote` printed for `name`.
fn listed_commit<'a>(output: &'a str, name: &str) -> Option<&'a str> {
    output.lines().filter_map(|line| line.split_once('\t')).find(|(id, listed)| *listed == name && is_object_id(id)).map(|(id, _)| id)
}

/// `git diff --name-status -z`: a status, then one path, or two for a rename and a copy.
fn changed_files(output: &str) -> Vec<ChangedFile> {
    let mut fields = output.split('\0');
    let mut files = Vec::new();
    while let (Some(status), Some(path)) = (fields.next(), fields.next()) {
        let path = Some(path.to_owned());
        files.push(match status.chars().next() {
            Some('A') => ChangedFile { original: None, modified: path },
            Some('D') => ChangedFile { original: path, modified: None },
            Some('C') => ChangedFile { original: None, modified: fields.next().map(str::to_owned) },
            Some('R') => ChangedFile { original: path, modified: fields.next().map(str::to_owned) },
            _ => ChangedFile { original: path.clone(), modified: path },
        });
    }
    files
}

/// Switches to the local branch `pr/<number>` with the pull request's commits and answers its name. It never forces:
/// a changed tracked file refuses, and so do a file git does not track where the pull request has one, and a local
/// branch with commits of its own. No hook runs.
pub fn check_out(connection: &dyn Connection, session: &Session, git: &Git, number: u64) -> Result<String, Problem> {
    if !run_git(connection, git, &["status", "--porcelain", "--untracked-files=no"], READ)?.trim().is_empty() {
        return Err(Problem::DirtyTree);
    }
    let no_hooks = NoHooks::new(git)?;
    let remote = &session.repository.remote;
    let head_ref = format!("refs/pull/{number}/head");
    let listed = run_git(connection, git, &["ls-remote", "--", remote, &head_ref], READ_REMOTE)?;
    let head = listed_commit(&listed, &head_ref).ok_or_else(|| Problem::Other(format!("The commits of pull request #{number} are gone.")))?;
    no_hooks.run(connection, git, &[&FETCH[..], &[remote, head]].concat())?;
    let branch = format!("pr/{number}");
    let local_ref = format!("refs/heads/{branch}");
    if run_git(connection, git, &["show-ref", "--verify", "--quiet", &local_ref], READ).is_ok() {
        if run_git(connection, git, &["merge-base", "--is-ancestor", &local_ref, head], READ).is_err() {
            return Err(Problem::Other(format!("The local branch {branch} has commits the pull request does not have. Rename or delete it first.")));
        }
        no_hooks.run(connection, git, &["switch", "--no-overwrite-ignore", "--no-guess", &branch])?;
        no_hooks.run(connection, git, &["merge", "--no-overwrite-ignore", "--ff-only", "--quiet", head])?;
    } else {
        no_hooks.run(connection, git, &["switch", "--no-overwrite-ignore", "--no-track", "--create", &branch, head])?;
        // As `gh pr checkout` does, so `git pull` takes the pull request's new commits.
        run_git(connection, git, &["config", &format!("branch.{branch}.remote"), remote], WRITE)?;
        run_git(connection, git, &["config", &format!("branch.{branch}.merge"), &head_ref], WRITE)?;
    }
    Ok(branch)
}

/// What a request loads.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Load {
    /// The first page, in place of the rows.
    First,
    /// The rows there are, again. They stay when it fails.
    Again,
    /// The page after the rows.
    Next,
}

/// The pull requests loaded so far and the one request whose answer still counts.
#[derive(Debug, Default)]
pub struct List {
    pub items: Vec<Arc<PullRequest>>,
    pub total: u64,
    pub meta: Meta,
    pub loading: bool,
    /// Why the last request failed, and what it was.
    pub problem: Option<Problem>,
    pub failed: Option<Load>,
    /// Whether an answer, or a failure, came since the last `clear`.
    pub answered: bool,
    next: Option<Cursor>,
    request: u64,
}

impl List {
    /// Forgets everything, the request on its way included.
    pub fn clear(&mut self) {
        *self = List { request: self.request + 1, ..List::default() };
    }

    /// Starts a request: its id and where it starts.
    pub fn begin(&mut self, load: Load) -> (u64, Option<Cursor>) {
        self.request += 1;
        self.loading = true;
        self.problem = None;
        self.failed = None;
        (self.request, self.next.clone().filter(|_| load == Load::Next))
    }

    /// Whether scrolling on loads more; after a failure only a retry does.
    pub fn has_more(&self) -> bool {
        self.next.is_some() && !self.loading && self.problem.is_none()
    }

    /// Takes the answer to request `id`, or drops it when a newer request started.
    pub fn apply(&mut self, id: u64, load: Load, answer: Result<Page, Problem>) -> bool {
        if id != self.request {
            return false;
        }
        self.loading = false;
        self.answered = true;
        if load == Load::First || load == Load::Again && answer.is_ok() {
            self.items.clear();
            self.next = None;
            self.total = 0;
        }
        match answer {
            Ok(page) => {
                // A pull request opened meanwhile pushes the last row of a page onto the next one.
                let mut seen: HashSet<u64> = self.items.iter().map(|item| item.number).collect();
                self.items.extend(page.items.into_iter().filter(|item| seen.insert(item.number)).map(Arc::new));
                self.total = page.total;
                self.next = page.next;
                if let Some(meta) = page.meta {
                    self.meta = meta;
                }
            }
            Err(problem) => {
                self.problem = Some(problem);
                self.failed = Some(load);
            }
        }
        true
    }

    /// The labels, the authors or the assignees a filter offers, sorted: the repository's and those of the rows.
    pub fn labels(&self) -> BTreeSet<String> {
        self.meta.labels.iter().chain(self.items.iter().flat_map(|item| &item.labels)).cloned().collect()
    }

    pub fn authors(&self) -> BTreeSet<String> {
        self.meta.people.iter().cloned().chain(self.items.iter().map(|item| item.author_filter())).collect()
    }

    pub fn assignees(&self) -> BTreeSet<String> {
        self.meta.people.iter().chain(self.items.iter().flat_map(|item| &item.assignees)).cloned().collect()
    }
}
