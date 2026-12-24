use std::sync::Mutex;
use std::time::Instant;

use super::*;
use crate::git_command::without_credentials;

type Run = dyn Fn(&str, &[&str], &str) -> Result<String, String> + Send + Sync;
type Answer = dyn Fn(&str, Option<Value>) -> (u16, Value) + Send + Sync;

/// A connection that answers from closures and keeps what it was asked.
pub(crate) struct Fake {
    pub run: Box<Run>,
    pub answer: Box<Answer>,
    /// Each program's command line.
    pub commands: Mutex<Vec<String>>,
    /// Each request's URL, body and `Authorization`.
    pub requests: Mutex<Vec<(String, Option<Value>, Option<String>)>>,
}

impl Fake {
    pub fn new(run: impl Fn(&str, &[&str], &str) -> Result<String, String> + Send + Sync + 'static, answer: impl Fn(&str, Option<Value>) -> (u16, Value) + Send + Sync + 'static) -> Fake {
        Fake { run: Box::new(run), answer: Box::new(answer), commands: Mutex::default(), requests: Mutex::default() }
    }
}

impl Connection for Fake {
    fn run(&self, tool: &Tool) -> Result<Vec<u8>, String> {
        let args = tool.args.strip_prefix(&GIT_CONFIG).unwrap_or(tool.args);
        self.commands.lock().unwrap().push(format!("{} {}", tool.program, args.join(" ")));
        (self.run)(tool.program, args, tool.input).map(String::into_bytes)
    }

    fn request(&self, call: &Call) -> Result<(u16, Vec<u8>), String> {
        let body: Option<Value> = call.body.map(|body| serde_json::from_slice(body).unwrap());
        self.requests.lock().unwrap().push((call.url.to_owned(), body.clone(), call.token.map(Token::authorization)));
        let (status, answer) = (self.answer)(call.url, body);
        Ok((status, answer.to_string().into_bytes()))
    }
}

pub(crate) const SECRET: &str = "gho_secretsecret";

fn git() -> Git {
    Git { program: "git".into(), root: "/w".into() }
}

fn repository() -> Repository {
    Repository { remote: "origin".into(), host: GITHUB.into(), owner: "acme".into(), name: "app".into() }
}

fn session(token: Option<&str>) -> Session {
    Session { repository: repository(), token: token.and_then(Token::new) }
}

/// A row of the GraphQL answer, in the shape of GitHub's public schema.
pub(crate) fn node(number: u64, title: &str) -> Value {
    json!({
        "number": number, "title": title, "state": "OPEN", "isDraft": false, "createdAt": "2026-12-18T12:13:46Z", "reviewDecision": "APPROVED",
        "baseRefName": "main", "baseRefOid": "a".repeat(40), "author": { "__typename": "User", "login": "octocat" },
        "labels": { "nodes": [{ "name": "bug" }] }, "assignees": { "nodes": [{ "login": "hubot" }] },
        "commits": { "nodes": [{ "commit": { "statusCheckRollup": { "state": "FAILURE" } } }] },
    })
}

pub(crate) fn graphql(nodes: Vec<Value>, total: u64, next: Option<&str>) -> Value {
    json!({ "data": {
        "viewer": { "login": "octocat" },
        "repository": { "labels": { "nodes": [{ "name": "docs" }] }, "assignableUsers": { "nodes": [{ "login": "octocat" }] } },
        "search": { "issueCount": total, "pageInfo": { "hasNextPage": next.is_some(), "endCursor": next }, "nodes": nodes },
    } })
}

/// Recorded from `GET /search/issues` of a public repository, people and links replaced.
pub(crate) fn search_answer(total: u64) -> Value {
    json!({ "total_count": total, "incomplete_results": false, "items": [
        { "number": 1205, "title": "Wrap long lines", "state": "closed", "draft": false, "created_at": "2026-12-18T12:13:46Z", "user": { "login": "octocat", "type": "User" },
          "pull_request": { "merged_at": "2026-12-19T14:19:41Z" }, "labels": [{ "name": "feat", "color": "1f25df" }], "assignees": [{ "login": "hubot" }] },
        { "number": 1040, "title": "Bump a crate", "state": "open", "draft": true, "created_at": "2026-12-17T08:44:50Z", "user": { "login": "dependabot[bot]", "type": "Bot" },
          "pull_request": { "merged_at": null }, "labels": [], "assignees": [] },
    ] })
}

#[test]
fn remote_urls_name_the_host_owner_and_repository() {
    let parsed = |url: &str| parse_remote_url(url).map(|(host, owner, name)| format!("{host} {owner} {name}"));
    for url in [
        "git@github.com:acme/app.git",
        "github.com:acme/app",
        "ssh://git@github.com/acme/app.git",
        "ssh://git@ssh.github.com:443/acme/app.git",
        "https://github.com/acme/app.git",
        "https://www.GitHub.com/acme/app/",
        "https://someone:password@github.com:443/acme/app",
        "git://github.com/acme/app.git",
    ] {
        assert_eq!(parsed(url).as_deref(), Some("github.com acme app"), "{url}");
    }
    assert_eq!(parsed("git@tenant.ghe.com:acme/app").as_deref(), Some("tenant.ghe.com acme app"));
    assert_eq!(parsed("git@ghe.corp.example:team/tools.js.git").as_deref(), Some("ghe.corp.example team tools.js"));
    for url in ["../app.git", "/srv/git/app.git", "file:///srv/app.git", "https://github.com/acme", "https://github.com/acme/app/tree", "https://github.com/acme/..", "https://host.example:8443/acme/app", "git@-oProxyCommand=x.y:acme/app", "https://github.com/acme/app?x=1", "C:\\work\\app", "git@evil.github.com:acme/app", "https://ssh.github.com/acme/app", "https://github.com./acme/app", "https://a.tenant.ghe.com/acme/app", "https://.ghe.com/acme/app"] {
        assert_eq!(parsed(url), None, "{url}");
    }
}

#[test]
fn upstream_comes_before_origin_before_the_others() {
    let output = "fork\thttps://github.com/me/app (fetch)\nfork\thttps://github.com/me/app (push)\norigin\tgit@github.com:me/app.git (fetch)\norigin\tno_push (push)\nupstream\thttps://github.com/acme/app (fetch) [blob:none]\nlocal\t../app (fetch)\n--upload-pack=x\thttps://github.com/evil/app (fetch)\n";
    let found: Vec<String> = remotes(output).into_iter().map(|repository| format!("{} {}", repository.remote, repository.owner)).collect();
    assert_eq!(found, ["upstream acme", "origin me", "fork me"]);
}

#[test]
fn the_token_is_ghs_then_the_credential_helpers() {
    let remote = |args: &[&str]| args[0] == "remote";
    let gh = Fake::new(move |program, args, _| if program == "gh" { Ok(format!("{SECRET}\n")) } else if remote(args) { Ok("origin\thttps://github.com/acme/app (fetch)\n".into()) } else { Err(String::new()) }, |_, _| unreachable!());
    assert_eq!(connect(&gh, &git()).unwrap(), session(Some(SECRET)));
    assert_eq!(*gh.commands.lock().unwrap(), ["git remote -v", "gh auth token --hostname github.com"]);

    let helper = Fake::new(
        move |program, args, input| match () {
            _ if program == "gh" => Err("not logged in".into()),
            _ if remote(args) => Ok("origin\thttps://github.com/acme/app (fetch)\n".into()),
            _ => {
                assert_eq!((args, input), (&["credential", "fill"][..], "protocol=https\nhost=github.com\n\n"));
                Ok(format!("protocol=https\nhost=github.com\nusername=x\npassword={SECRET}\n"))
            }
        },
        |_, _| unreachable!(),
    );
    assert_eq!(connect(&helper, &git()).unwrap(), session(Some(SECRET)));

    let nothing = Fake::new(move |_, args, _| if remote(args) { Ok("origin\thttps://github.com/acme/app (fetch)\n".into()) } else { Err(String::new()) }, |_, _| unreachable!());
    assert_eq!(connect(&nothing, &git()).unwrap(), session(None));
}

/// Only a host gh has a token for counts as GitHub Enterprise, and no other program is asked about it.
#[test]
fn an_enterprise_host_needs_gh_to_know_it() {
    let remotes = "upstream\tgit@gitlab.example:acme/app.git (fetch)\norigin\tgit@ghe.example:acme/app.git (fetch)\n";
    let fake = Fake::new(move |program, args, _| match (program, args) {
        ("gh", [.., "ghe.example"]) => Ok(SECRET.into()),
        ("git", ["remote", "-v"]) => Ok(remotes.into()),
        _ => Err(String::new()),
    }, |_, _| (200, graphql(vec![], 0, None)));
    let session = connect(&fake, &git()).unwrap();
    assert_eq!(session.repository.host, "ghe.example");
    assert_eq!(*fake.commands.lock().unwrap(), ["git remote -v", "gh auth token --hostname gitlab.example", "gh auth token --hostname ghe.example"]);
    load(&fake, &session, &Filters::open(), None).unwrap();
    assert_eq!(fake.requests.lock().unwrap()[0].0, "https://ghe.example/api/graphql");
    assert_eq!(session.repository.rest(), "https://ghe.example/api/v3");

    let unknown = Fake::new(move |program, _, _| if program == "gh" { Err(String::new()) } else { Ok(remotes.into()) }, |_, _| unreachable!());
    assert_eq!(connect(&unknown, &git()), Err(Problem::NoRemote));
}

#[test]
fn the_query_holds_every_filter_and_keeps_typed_text_as_text() {
    assert_eq!(Filters::default().query(&repository()), "repo:acme/app is:pr");
    let filters = Filters {
        text: "fix  repo:other/app \"is:issue\" \"".into(),
        state: Some(StateFilter::Closed),
        author: Some("app/dependabot".into()),
        label: Some("good \"first\" issue".into()),
        assignee: Some(ME.into()),
        review: Some(ReviewFilter::ChangesRequested),
        sort: Some(Sort::RecentlyUpdated),
    };
    assert_eq!(
        filters.query(&repository()),
        "repo:acme/app is:pr is:closed is:unmerged author:\"app/dependabot\" label:\"good first issue\" assignee:@me review:changes_requested \"fix\" \"repo:other/app\" \"is:issue\""
    );
    assert!(Filters::open().narrows() && !Filters { sort: Some(Sort::Oldest), ..Filters::default() }.narrows());
}

#[test]
fn a_signed_in_list_is_one_graphql_request_a_page() {
    let fake = Fake::new(|_, _, _| unreachable!(), |_, body| if body.unwrap()["variables"]["after"].is_null() { (200, graphql(vec![node(7, "Seven")], 2, Some("cursor"))) } else { (200, graphql(vec![node(6, "Six")], 2, None)) });
    let session = session(Some(SECRET));
    let first = load(&fake, &session, &Filters::open(), None).unwrap();
    assert_eq!((first.total, first.next.clone()), (2, Some(Cursor::After("cursor".into()))));
    assert_eq!(first.meta, Some(Meta { labels: vec!["docs".into()], people: vec!["octocat".into()] }));
    let item = &first.items[0];
    assert_eq!((item.number, item.author.as_str(), item.state, item.review, item.checks), (7, "octocat", State::Open, Some(Review::Approved), Some(Checks::Failed)));
    assert_eq!(item.created, 1_797_596_026_000);
    let second = load(&fake, &session, &Filters::open(), first.next.as_ref()).unwrap();
    assert_eq!((second.items[0].number, second.next), (6, None));

    let requests = fake.requests.lock().unwrap();
    let (url, body, authorization) = &requests[0];
    let variables = &body.as_ref().unwrap()["variables"];
    assert_eq!((url.as_str(), authorization.as_deref()), ("https://api.github.com/graphql", Some("Bearer gho_secretsecret")));
    assert_eq!((variables["query"].as_str(), &variables["meta"]), (Some("repo:acme/app is:pr is:open sort:created-desc"), &json!(true)));
    assert_eq!((&requests[1].1.as_ref().unwrap()["variables"]["after"], &requests[1].1.as_ref().unwrap()["variables"]["meta"]), (&json!("cursor"), &json!(false)));
}

#[test]
fn an_anonymous_list_is_the_rest_search() {
    let fake = Fake::new(|_, _, _| unreachable!(), |_, _| (200, search_answer(40)));
    let page = load(&fake, &session(None), &Filters { sort: Some(Sort::Oldest), ..Filters::open() }, None).unwrap();
    let rows: Vec<_> = page.items.iter().map(|item| (item.number, item.state, item.author_filter())).collect();
    assert_eq!(rows, [(1205, State::Merged, "octocat".to_owned()), (1040, State::Draft, "app/dependabot".to_owned())]);
    assert_eq!((page.items[0].review, page.items[0].checks, page.next.clone()), (None, None, Some(Cursor::Page(2))));
    assert_eq!(load(&fake, &session(None), &Filters::open(), page.next.as_ref()).unwrap().next, None);
    let requests = fake.requests.lock().unwrap();
    assert_eq!(requests[0], ("https://api.github.com/search/issues?q=repo%3Aacme%2Fapp%20is%3Apr%20is%3Aopen&sort=created&order=asc&per_page=30&page=1".to_owned(), None, None));
    assert!(requests[1].0.ends_with("&page=2"));
}

#[test]
fn error_answers_say_what_to_do() {
    let problem = |token: Option<&str>, status: u16, answer: Value| {
        let fake = Fake::new(|_, _, _| unreachable!(), move |_, _| (status, answer.clone()));
        load(&fake, &session(token), &Filters::open(), None).unwrap_err()
    };
    assert_eq!(problem(None, 403, json!({ "message": "API rate limit exceeded for 203.0.113.1." })), Problem::RateLimited { signed_in: false });
    assert_eq!(problem(Some(SECRET), 429, json!({})), Problem::RateLimited { signed_in: true });
    assert_eq!(problem(Some(SECRET), 200, json!({ "errors": [{ "type": "RATE_LIMITED", "message": "x" }] })), Problem::RateLimited { signed_in: true });
    assert_eq!(problem(None, 422, json!({ "message": "Validation Failed", "errors": [{ "message": "The listed users and repositories cannot be searched either because the resources do not exist or you do not have permission to view them." }] })), Problem::NotFound { signed_in: false });
    let mut missing = graphql(vec![], 0, None);
    missing["data"]["repository"] = Value::Null;
    missing["errors"] = json!([{ "type": "NOT_FOUND", "message": "Could not resolve to a Repository" }]);
    assert_eq!(problem(Some(SECRET), 200, missing), Problem::NotFound { signed_in: true });
    assert_eq!(problem(Some(SECRET), 401, json!({ "message": "Bad credentials" })), Problem::SignIn);
    assert_eq!(problem(None, 500, Value::Null).to_string(), "GitHub answered with status 500.");
    assert!(problem(Some(SECRET), 301, json!({ "message": "Moved Permanently" })).to_string().contains("redirect"));
    assert_eq!(problem(None, 200, json!("text")).to_string(), "GitHub's answer could not be read.");
    assert!(Problem::SignIn.asks_sign_in() && Problem::RateLimited { signed_in: false }.asks_sign_in() && !Problem::NotFound { signed_in: true }.asks_sign_in());
}

#[test]
fn the_token_shows_in_no_debug_output_error_or_url() {
    let fake = Fake::new(|_, _, _| unreachable!(), |_, _| (401, json!({ "message": "Bad credentials" })));
    let session = session(Some(SECRET));
    let problem = load(&fake, &session, &Filters::open(), None).unwrap_err();
    for text in [format!("{session:?}"), format!("{problem:?}"), problem.to_string(), fake.requests.lock().unwrap()[0].0.clone()] {
        assert!(!text.contains("secret"), "{text}");
    }
    assert_eq!(Token::new("two\nlines"), None);
    assert_eq!(without_credentials("fatal: unable to access 'https://me:gho_secret@github.com/a/b/': x, https://t@h"), "fatal: unable to access 'https://github.com/a/b/': x, https://h");
    assert_eq!(without_credentials("see https://github.com/a and a@b"), "see https://github.com/a and a@b");
}

#[test]
fn a_list_appends_pages_and_drops_stale_answers() {
    let item = |number: u64| PullRequest::from_graphql(&node(number, "x")).unwrap();
    let page = |numbers: &[u64], next: Option<&str>| Page { items: numbers.iter().map(|number| item(*number)).collect(), total: 4, next: next.map(|next| Cursor::After(next.into())), meta: None };
    let numbers = |list: &List| list.items.iter().map(|item| item.number).collect::<Vec<_>>();
    let mut list = List::default();
    let (stale, _) = list.begin(Load::First);
    let (first, _) = list.begin(Load::First);
    assert!(!list.apply(stale, Load::First, Ok(page(&[9], None))) && list.loading && !list.answered);
    assert!(list.apply(first, Load::First, Ok(page(&[4, 3], Some("a")))) && list.has_more());
    let (second, cursor) = list.begin(Load::Next);
    assert_eq!((cursor, list.has_more()), (Some(Cursor::After("a".into())), false));
    list.apply(second, Load::Next, Err(Problem::SignIn));
    assert_eq!((numbers(&list), list.has_more()), (vec![4, 3], false), "a failed page keeps the rows and waits for a retry");
    let (retry, cursor) = list.begin(Load::Next);
    assert_eq!(cursor, Some(Cursor::After("a".into())));
    list.apply(retry, Load::Next, Ok(page(&[3, 2], None)));
    assert_eq!((numbers(&list), list.has_more()), (vec![4, 3, 2], false));
    let (again, cursor) = list.begin(Load::Again);
    assert_eq!(cursor, None);
    list.apply(again, Load::Again, Err(Problem::SignIn));
    assert_eq!((numbers(&list), list.failed), (vec![4, 3, 2], Some(Load::Again)), "a failed refresh keeps the rows");
    let (again, _) = list.begin(Load::Again);
    list.apply(again, Load::Again, Ok(page(&[5, 4, 4], None)));
    assert_eq!((numbers(&list), &list.problem), (vec![5, 4], &None));
    let (late, _) = list.begin(Load::First);
    list.clear();
    assert!(!list.apply(late, Load::First, Ok(page(&[1], None))) && list.items.is_empty());
}

#[test]
fn changed_files_have_the_sides_git_lists() {
    let side = |original: Option<&str>, modified: Option<&str>| ChangedFile { original: original.map(Into::into), modified: modified.map(Into::into) };
    assert_eq!(
        changed_files("M\0a b.txt\0A\0new\0D\0old\0R087\0from\0to\0C100\0from\0copy\0"),
        [side(Some("a b.txt"), Some("a b.txt")), side(None, Some("new")), side(Some("old"), None), side(Some("from"), Some("to")), side(None, Some("copy"))]
    );
    assert_eq!(changed_files(""), []);
}

#[test]
fn refs_from_an_answer_cannot_become_options() {
    for name in ["main", "release/1.0", "feature-x"] {
        assert!(is_ref_name(name), "{name}");
    }
    for name in ["", "-x", "--upload-pack=x", "a..b", "a b", "a:b", "+a*", "/a", "a\n", "a.lock", "@{-1}"] {
        assert!(!is_ref_name(name), "{name}");
    }
    let mut hostile = node(1, "x");
    hostile["baseRefName"] = json!("--upload-pack=touch x");
    assert_eq!(PullRequest::from_graphql(&hostile).unwrap().base, None);
    assert!(!is_object_id("HEAD") && !is_object_id(&"-".repeat(40)));
}

/// A repository with `main` and the pull request 5 in a bare remote on this disk.
struct Fixture {
    folder: PathBuf,
    git: Git,
    head: String,
}

impl Fixture {
    fn new(name: &str) -> Fixture {
        let folder = std::env::temp_dir().join(format!("rscode-pull-requests-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&folder);
        let work = folder.join("work");
        std::fs::create_dir_all(&work).unwrap();
        let mut fixture = Fixture { folder, git: Git { program: "git".into(), root: work }, head: String::new() };
        fixture.git(&["init", "--quiet", "--initial-branch=main"]);
        for (key, value) in [("user.name", "Test"), ("user.email", "test@example.com"), ("commit.gpgsign", "false")] {
            fixture.git(&["config", key, value]);
        }
        fixture.git(&["init", "--quiet", "--bare", "../remote.git"]);
        fixture.git(&["remote", "add", "origin", "../remote.git"]);
        fixture.commit("a.txt", "one\n");
        fixture.git(&["switch", "--quiet", "--create", "topic"]);
        fixture.commit("b.txt", "two\n");
        fixture.head = fixture.git(&["rev-parse", "HEAD"]);
        fixture.git(&["switch", "--quiet", "main"]);
        fixture.commit("c.txt", "only on main\n");
        fixture.git(&["push", "--quiet", "origin", "main", "topic:refs/pull/5/head"]);
        fixture.git(&["branch", "--quiet", "-D", "topic"]);
        fixture
    }

    fn git(&self, args: &[&str]) -> String {
        run_git(&System, &self.git, args, None).unwrap_or_else(|error| panic!("{args:?}: {error}")).trim().to_owned()
    }

    fn commit(&self, file: &str, text: &str) {
        std::fs::write(self.git.root.join(file), text).unwrap();
        self.git(&["add", file]);
        self.git(&["commit", "--quiet", "-m", file]);
    }

    /// Adds a commit with `files`, forced past the ignore rules, to the pull request.
    fn push_to_pull_request(&self, files: &[(&str, &str)]) {
        self.git(&["fetch", "--quiet", "origin", "refs/pull/5/head"]);
        self.git(&["switch", "--quiet", "--detach", "FETCH_HEAD"]);
        for (file, text) in files {
            let path = self.git.root.join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, text).unwrap();
            #[cfg(unix)]
            std::fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
            self.git(&["add", "--force", file]);
        }
        self.git(&["commit", "--quiet", "-m", "more"]);
        self.git(&["push", "--quiet", "origin", "HEAD:refs/pull/5/head"]);
        self.git(&["switch", "--quiet", "main"]);
    }

    /// `.env` is ignored and has the user's text.
    fn write_ignored_env(&self) {
        std::fs::write(self.git.root.join(".git/info/exclude"), ".env\n").unwrap();
        std::fs::write(self.git.root.join(".env"), "mine\n").unwrap();
    }

    /// The check out refuses and names `.env`, which still has the user's text.
    fn assert_env_is_kept(&self) {
        let problem = self.check_out();
        assert_eq!(std::fs::read_to_string(self.git.root.join(".env")).unwrap(), "mine\n");
        assert_eq!(problem, Err(Problem::Overwrites(vec![".env".into()])));
        assert_eq!(problem.unwrap_err().to_string(), "The check out would overwrite files that git does not track: .env. Move or delete them, then try again.");
    }

    fn check_out(&self) -> Result<String, Problem> {
        check_out(&System, &session(None), &self.git, 5)
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.folder);
    }
}

#[test]
fn the_changes_are_those_since_the_branch_left_its_base() {
    let fixture = Fixture::new("changes");
    let pull_request = PullRequest::from_graphql(&node(5, "x")).unwrap();
    let refs = fixture.git(&["for-each-ref"]);
    let changes = changes(&System, &session(None), &fixture.git, &pull_request).unwrap();
    assert_eq!((changes.head.as_str(), changes.base), (fixture.head.as_str(), fixture.git(&["rev-parse", "main~1"])));
    assert_eq!(changes.files, [ChangedFile { original: None, modified: Some("b.txt".into()) }]);
    assert_eq!(fixture.git(&["for-each-ref"]), refs, "no ref is left behind");
    assert!(!fixture.git.root.join(".git/FETCH_HEAD").exists());
}

/// The REST search names no base branch, so the pull request itself is asked.
#[test]
fn an_anonymous_pull_request_is_asked_for_its_base() {
    let commit = |c: &str| c.repeat(40);
    let fake = Fake::new(
        move |_, args, _| Ok(match args[0] {
            "ls-remote" => format!("{}\trefs/pull/1205/head\n{}\trefs/heads/main\n", commit("b"), commit("c")),
            "merge-base" => commit("a"),
            _ => String::new(),
        }),
        move |_, _| (200, json!({ "base": { "ref": "main", "sha": "d".repeat(40) } })),
    );
    let merged = PullRequest::from_search(&search_answer(1)["items"][0]).unwrap();
    changes(&fake, &session(None), &git(), &merged).unwrap();
    assert_eq!(fake.requests.lock().unwrap()[0].0, "https://api.github.com/repos/acme/app/pulls/1205");
    let commands = fake.commands.lock().unwrap();
    assert_eq!(commands[0], "git ls-remote -- origin refs/pull/1205/head refs/heads/main");
    assert!(commands.iter().any(|command| command.ends_with(&format!(" {} origin {} {}", FETCH.join(" "), commit("d"), commit("b")))), "a merged one keeps the base it had: {commands:?}");
}

#[test]
fn check_out_makes_a_branch_and_updates_it() {
    let fixture = Fixture::new("check-out");
    assert_eq!(fixture.check_out().as_deref(), Ok("pr/5"));
    assert_eq!((fixture.git(&["branch", "--show-current"]), fixture.git(&["rev-parse", "HEAD"])), ("pr/5".into(), fixture.head.clone()));
    assert_eq!((fixture.git(&["config", "branch.pr/5.remote"]), fixture.git(&["config", "branch.pr/5.merge"])), ("origin".into(), "refs/pull/5/head".into()));
    fixture.commit("d.txt", "more\n");
    let newer = fixture.git(&["rev-parse", "HEAD"]);
    fixture.git(&["push", "--quiet", "origin", "HEAD:refs/pull/5/head"]);
    fixture.git(&["reset", "--quiet", "--hard", "HEAD~1"]);
    fixture.git(&["switch", "--quiet", "main"]);
    assert_eq!(fixture.check_out().as_deref(), Ok("pr/5"));
    assert_eq!(fixture.git(&["rev-parse", "HEAD"]), newer);
}

#[test]
fn check_out_refuses_a_dirty_tree_and_a_diverged_branch() {
    let fixture = Fixture::new("refuse");
    std::fs::write(fixture.git.root.join("a.txt"), "edited\n").unwrap();
    assert_eq!(fixture.check_out(), Err(Problem::DirtyTree));
    assert_eq!(fixture.git(&["branch", "--show-current"]), "main");
    assert_eq!(std::fs::read_to_string(fixture.git.root.join("a.txt")).unwrap(), "edited\n");
    fixture.git(&["checkout", "--quiet", "a.txt"]);

    // An untracked file the pull request would overwrite: git itself refuses.
    std::fs::write(fixture.git.root.join("b.txt"), "mine\n").unwrap();
    assert_eq!(fixture.check_out(), Err(Problem::Overwrites(vec!["b.txt".into()])));
    assert_eq!(std::fs::read_to_string(fixture.git.root.join("b.txt")).unwrap(), "mine\n");
    std::fs::remove_file(fixture.git.root.join("b.txt")).unwrap();

    fixture.git(&["branch", "--quiet", "pr/5", "main"]);
    assert!(fixture.check_out().unwrap_err().to_string().contains("pr/5 has commits"));
    assert_eq!(fixture.git(&["branch", "--show-current"]), "main");
}

#[test]
fn creating_the_branch_keeps_an_ignored_file() {
    let fixture = Fixture::new("ignored-create");
    fixture.push_to_pull_request(&[(".env", "theirs\n")]);
    fixture.write_ignored_env();
    fixture.assert_env_is_kept();
    assert_eq!((fixture.git(&["branch", "--show-current"]), fixture.git(&["branch", "--list", "pr/*"])), ("main".into(), "".into()));
}

#[test]
fn switching_to_the_branch_keeps_an_ignored_file() {
    let fixture = Fixture::new("ignored-switch");
    fixture.push_to_pull_request(&[(".env", "theirs\n")]);
    fixture.check_out().unwrap();
    fixture.git(&["switch", "--quiet", "main"]);
    fixture.write_ignored_env();
    fixture.assert_env_is_kept();
    assert_eq!(fixture.git(&["branch", "--show-current"]), "main");
}

#[test]
fn updating_the_branch_keeps_an_ignored_file() {
    let fixture = Fixture::new("ignored-update");
    fixture.check_out().unwrap();
    fixture.git(&["switch", "--quiet", "main"]);
    fixture.push_to_pull_request(&[(".env", "theirs\n")]);
    fixture.write_ignored_env();
    fixture.assert_env_is_kept();
    assert_eq!(fixture.git(&["rev-parse", "pr/5"]), fixture.head);
}

/// Checks the pull request, with hooks in its tree, out three times: creating the branch, switching to it and updating
/// it. `config` is the repository's only then. What the hooks that ran wrote.
#[cfg(unix)]
fn hooks_that_ran(name: &str, config: &str) -> String {
    let fixture = Fixture::new(name);
    let ran = fixture.folder.join("ran");
    let script = format!("#!/bin/sh\necho \"$0 $1\" >> '{}'\n", ran.display());
    let hooks = ["post-checkout", "post-merge", "reference-transaction", "post-index-change"].map(|hook| format!("hooks/{hook}"));
    let files: Vec<(&str, &str)> = hooks.iter().map(|file| (file.as_str(), script.as_str())).collect();
    fixture.push_to_pull_request(&files);
    let included = fixture.git.root.join(".git/hooks.config");
    fixture.git(&["config", "include.path", "hooks.config"]);
    let check_out = || {
        std::fs::write(&included, config).unwrap();
        fixture.check_out().unwrap();
        std::fs::remove_file(&included).unwrap();
    };
    check_out();
    fixture.git(&["switch", "--quiet", "main"]);
    check_out();
    let newer = fixture.git(&["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "newer"]);
    fixture.git(&["push", "--quiet", "origin", &format!("{newer}:refs/pull/5/head")]);
    check_out();
    assert_eq!(fixture.git(&["rev-parse", "HEAD"]), newer);
    std::fs::read_to_string(ran).unwrap_or_default()
}

#[cfg(unix)]
#[test]
fn check_out_runs_no_hook_of_the_pull_request() {
    assert_eq!(hooks_that_ran("hooks-path", "[core]\nhooksPath = hooks\n"), "");
}

/// Each command that can run a hook looks for it in one folder of the operation's own, gone with it.
#[test]
fn git_looks_for_hooks_in_an_empty_folder_of_the_user_s_own() {
    let work = std::env::temp_dir().join(format!("rscode-pull-requests-no-hooks-{}", std::process::id()));
    std::fs::create_dir_all(&work).unwrap();
    let git = Git { root: work.clone(), ..git() };
    let mut folders = Vec::new();
    // Without and with a local branch, then the changes alone.
    for (has_branch, operation, expected) in [(false, "check out", vec!["fetch", "switch"]), (true, "check out", vec!["fetch", "switch", "merge"]), (true, "changes", vec!["fetch"])] {
        let seen: Arc<Mutex<Vec<(PathBuf, String)>>> = Arc::default();
        let (record, root) = (seen.clone(), work.clone());
        let fake = Fake::new(
            move |_, args, _| {
                let Some(folder) = args.get(1).and_then(|value| value.strip_prefix("core.hooksPath=")) else {
                    return match args[0] {
                        "ls-remote" => Ok(format!("{}\trefs/pull/5/head\n", "b".repeat(40))),
                        "show-ref" if !has_branch => Err(String::new()),
                        "merge-base" => Ok("a".repeat(40)),
                        _ => Ok(String::new()),
                    };
                };
                let folder = PathBuf::from(folder);
                assert!(folder.is_absolute() && folder.is_dir(), "{folder:?}");
                assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 0);
                assert!(!folder.canonicalize().unwrap().starts_with(root.canonicalize().unwrap()), "{folder:?}");
                #[cfg(unix)]
                assert_eq!(std::os::unix::fs::PermissionsExt::mode(&std::fs::metadata(&folder).unwrap().permissions()) & 0o777, 0o700);
                #[cfg(windows)]
                {
                    use std::path::{Component, Prefix};
                    // On a named drive, not the current one's, and not the verbatim form git does not take.
                    assert!(matches!(folder.components().next(), Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::Disk(_) | Prefix::UNC(..))), "{folder:?}");
                    assert!(folder.starts_with(std::env::var_os("LOCALAPPDATA").unwrap()), "{folder:?}");
                }
                let command = ["fetch", "switch", "merge"].into_iter().find(|command| args.contains(command)).unwrap();
                record.lock().unwrap().push((folder, command.to_owned()));
                Ok(String::new())
            },
            |_, _| unreachable!(),
        );
        match operation {
            "changes" => drop(changes(&fake, &session(None), &git, &PullRequest::from_graphql(&node(5, "x")).unwrap()).unwrap()),
            _ => drop(check_out(&fake, &session(None), &git, 5).unwrap()),
        }
        let seen = seen.lock().unwrap();
        assert_eq!(seen.iter().map(|(_, command)| command.as_str()).collect::<Vec<_>>(), expected);
        assert!(seen.iter().all(|(folder, _)| *folder == seen[0].0 && !folder.exists()), "{seen:?}");
        for command in fake.commands.lock().unwrap().iter() {
            let writes = ["fetch", "switch", "merge"].iter().any(|name| command.split(' ').any(|word| word == *name));
            assert_eq!(writes, command.contains("core.hooksPath="), "{command}");
        }
        folders.push(seen[0].0.clone());
    }
    std::fs::remove_dir_all(work).unwrap();
    folders.dedup();
    assert_eq!(folders.len(), 3, "a new folder each time");
}

#[test]
fn without_a_folder_for_no_hooks_nothing_runs() {
    let work = std::env::temp_dir().join(format!("rscode-pull-requests-no-folder-{}", std::process::id()));
    std::fs::create_dir_all(work.join("temporary")).unwrap();
    let git = Git { root: work.clone(), ..git() };
    for parent in [work.join("missing"), work.join("temporary"), work.clone()] {
        let problem = NoHooks::in_folder(&parent, &git).err().expect("refused").to_string();
        assert!(problem.starts_with("Could not turn off Git hooks, so nothing was changed: "), "{problem}");
    }
    assert_eq!(std::fs::read_dir(work.join("temporary")).unwrap().count(), 0);
    std::fs::remove_dir_all(work).unwrap();
}

/// On a pull request's branch its hooks are in the tree, and fetching another one's changes is a ref transaction.
#[cfg(unix)]
#[test]
fn opening_changes_runs_no_hook_of_the_tree() {
    let fixture = Fixture::new("hooks-changes");
    let ran = fixture.folder.join("ran");
    let hook = fixture.git.root.join("hooks/reference-transaction");
    std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
    std::fs::write(&hook, format!("#!/bin/sh\necho ran >> '{}'\n", ran.display())).unwrap();
    std::fs::set_permissions(&hook, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    fixture.git(&["config", "core.hooksPath", "hooks"]);
    changes(&System, &session(None), &fixture.git, &PullRequest::from_graphql(&node(5, "x")).unwrap()).unwrap();
    assert!(!ran.exists());
}

/// git 2.54's hooks of the config; an older git knows none and passes.
#[cfg(unix)]
#[test]
fn check_out_runs_no_hook_of_the_config() {
    let hook = |name: &str| format!("[hook \"{name}\"]\ncommand = ./hooks/post-checkout\nevent = post-checkout\nevent = post-merge\n");
    assert_eq!(hooks_that_ran("hooks-config", &(hook("tree") + &hook("a=b.c"))), "");
}

#[cfg(unix)]
#[test]
fn a_program_that_hangs_is_stopped() {
    let started = Instant::now();
    let answer = System.run(&Tool { program: "sleep", args: &["30"], directory: None, env: &[], input: "", timeout: Some(Duration::from_millis(50)) });
    assert_eq!(answer, Err("sleep took too long.".into()));
    assert!(started.elapsed() < Duration::from_secs(10));
}

#[test]
fn the_account_of_an_author_comes_from_a_published_commit() {
    let commit = "c".repeat(40);
    let listed = commit.clone();
    let fake = Fake::new(
        move |_, args, _| Ok(if args.contains(&"--author=<ann@example.com>") { format!("{commit}\n") } else { String::new() }),
        move |_, _| (200, json!([{ "sha": listed, "author": { "id": 583231, "login": "octocat" } }])),
    );
    let ask = |email: &str| account(&fake, &session(Some(SECRET)), &git(), email);
    assert_eq!(ask("ann@example.com"), Ok(Some(583231)));
    assert!(ask("local@example.com").is_err(), "an author without a published commit is not asked about");
    assert_eq!(ask("42+bob@users.noreply.github.com"), Ok(Some(42)));
    let requests = fake.requests.lock().unwrap();
    assert_eq!(requests.iter().map(|request| request.0.as_str()).collect::<Vec<_>>(), [format!("https://api.github.com/repos/acme/app/commits?sha={}&per_page=1", "c".repeat(40))]);
    assert_eq!(fake.commands.lock().unwrap()[0], "git rev-list --max-count=1 --fixed-strings --author=<ann@example.com> --remotes=origin");
}
