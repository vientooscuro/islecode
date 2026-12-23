use std::io::{BufRead, BufReader, Cursor, Write};
use std::sync::{Arc, Mutex};

use super::bridge::serve;
use super::*;

struct Folder(PathBuf);

impl Folder {
    fn new(name: &str) -> Folder {
        let folder = std::env::temp_dir().join(format!("isle-mcp-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&folder);
        std::fs::create_dir_all(&folder).unwrap();
        Folder(folder)
    }

    fn sub(&self, name: &str) -> PathBuf {
        let folder = self.0.join(name);
        std::fs::create_dir_all(&folder).unwrap();
        folder
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// What a bridge without a project shows, or one with these grants.
fn tools(access: Access) -> Value {
    json!(access.definitions())
}

const READ: Access = Access { read: true, inspect: false, data: false, act: false };

/// The lines a client gets for its lines, sorted by id, as calls answer in any order. Notifications come last.
fn talk(lines: &[&str], app: impl Fn(&Value) -> Option<Value> + Send + Sync + 'static) -> Vec<Value> {
    #[derive(Clone, Default)]
    struct Output(Arc<Mutex<Vec<u8>>>);
    impl Write for Output {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().write(bytes)
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let output = Output::default();
    serve(Cursor::new(lines.join("\n")), output.clone(), PathBuf::from("/work"), app).unwrap();
    let mut answers: Vec<Value> = output.0.lock().unwrap().lines().map(|line| serde_json::from_str(&line.unwrap()).unwrap()).collect();
    answers.sort_by_key(|answer| answer["id"].as_u64().unwrap_or(u64::MAX));
    answers
}

#[test]
fn the_bridge_negotiates_and_answers_without_the_app() {
    let initialize = |id: u64, version: &str| json!({ "jsonrpc": "2.0", "id": id, "method": "initialize", "params": { "protocolVersion": version, "clientInfo": { "name": "test" } } }).to_string();
    let answers = talk(
        &[
            &initialize(1, "2024-11-05"),
            &initialize(2, "2099-01-01"),
            r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
            r#"{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":7}}"#,
            r#"{"jsonrpc":"2.0","id":3,"method":"ping"}"#,
            r#"{"jsonrpc":"2.0","id":4,"method":"tools/list"}"#,
            r#"{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"editor_state","arguments":{}}}"#,
            r#"{"jsonrpc":"2.0","id":6,"method":"resources/list"}"#,
            r#"{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{}}"#,
            r#"{"jsonrpc":"2.0","id":8,"result":{}}"#,
            "",
            "  ",
        ],
        |_| None,
    );
    assert_eq!(answers.len(), 7, "{answers:?}");
    assert_eq!((&answers[0]["result"]["protocolVersion"], &answers[1]["result"]["protocolVersion"]), (&json!("2024-11-05"), &json!("2025-06-18")));
    assert_eq!(answers[0]["result"]["capabilities"], json!({ "tools": { "listChanged": true } }));
    assert_eq!(answers[2]["result"], json!({}));
    assert_eq!(answers[3]["result"]["tools"], tools(Access::default()), "one tool explains what is missing");
    assert_eq!(answers[4]["result"]["isError"], true);
    let text = answers[4]["result"]["content"][0]["text"].as_str().unwrap();
    assert!(text.contains(ENABLED) && text.contains("does not start IsleCode"), "{text}");
    assert_eq!((&answers[5]["error"]["code"], &answers[6]["error"]["code"]), (&json!(-32601), &json!(-32602)));
}

#[test]
fn the_bridge_survives_what_is_no_request() {
    let long = "x".repeat(server::MAX_LINE + 10);
    let answers = talk(
        &["{", "7", "[]", r#"{"id":null,"method":"ping"}"#, r#"{"id":{},"method":"ping"}"#, &long, r#"[{"jsonrpc":"2.0","id":1,"method":"ping"},{"jsonrpc":"2.0","id":2,"method":"ping"}]"#, r#"{"jsonrpc":"2.0","id":3,"method":"ping"}"#],
        |_| None,
    );
    let ids: Vec<_> = answers.iter().map(|answer| (answer["id"].as_u64(), answer["error"]["code"].as_i64())).collect();
    assert_eq!(ids, [(Some(1), None), (Some(2), None), (Some(3), None), (None, Some(-32700)), (None, Some(-32600))]);
}

#[test]
fn a_changed_grant_tells_the_client_once() {
    let calls = Mutex::new(0);
    let call = |id: u64| format!(r#"{{"jsonrpc":"2.0","id":{id},"method":"tools/call","params":{{"name":"editor_state"}}}}"#);
    let (sender, answered) = std::sync::mpsc::channel();
    let app = move |request: &Value| {
        let mut calls = calls.lock().unwrap();
        *calls += 1;
        let access = match *calls {
            1 => Some(Access::default()),
            // A failure outside of any project says nothing about the grants.
            2 => None,
            _ => Some(READ),
        };
        assert_eq!((&request["folder"], &request["protocol"]), (&json!("/work"), &json!(PROTOCOL)));
        sender.send(()).unwrap();
        Some(Reply { text: "done".into(), failed: false, access }.to_json())
    };
    let (input, mut lines) = std::io::pipe().unwrap();
    let (output, sink) = std::io::pipe().unwrap();
    let bridge = std::thread::spawn(move || serve(BufReader::new(input), sink, PathBuf::from("/work"), app).unwrap());
    let mut output = BufReader::new(output).lines();
    let mut next = || serde_json::from_str::<Value>(&output.next().unwrap().unwrap()).unwrap();
    let list = |id: u64| format!(r#"{{"jsonrpc":"2.0","id":{id},"method":"tools/list"}}"#);
    let mut talk = Vec::new();
    for (line, answers) in [(list(1), 1), (call(2), 1), (call(3), 2), (call(4), 1), (list(5), 1)] {
        writeln!(lines, "{line}").unwrap();
        talk.extend((0..answers).map(|_| next()));
    }
    drop(lines);
    bridge.join().unwrap();
    let ids: Vec<_> = talk.iter().map(|answer| answer["id"].as_u64()).collect();
    assert_eq!(ids, [Some(1), Some(2), Some(3), None, Some(4), Some(5)], "the news follows the answer that brought it");
    assert_eq!(talk[3]["method"], "notifications/tools/list_changed");
    assert_eq!((&talk[0]["result"]["tools"], &talk[5]["result"]["tools"]), (&tools(Access::default()), &tools(READ)));
    assert_eq!(answered.try_iter().count(), 5);
}

#[test]
fn a_call_that_waits_for_the_user_does_not_hold_up_a_ping() {
    let (input, mut lines) = std::io::pipe().unwrap();
    let (mut output, sink) = std::io::pipe().unwrap();
    let (release, wait) = std::sync::mpsc::channel::<()>();
    let wait = Mutex::new(wait);
    let app = move |_: &Value| {
        let _ = wait.lock().unwrap().recv();
        Some(Reply::failed("late").to_json())
    };
    let bridge = std::thread::spawn(move || serve(BufReader::new(input), sink, PathBuf::from("/work"), app).unwrap());
    writeln!(lines, r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{{"name":"problems"}}}}"#).unwrap();
    writeln!(lines, r#"{{"jsonrpc":"2.0","id":2,"method":"ping"}}"#).unwrap();
    let mut reader = BufReader::new(&mut output);
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    assert!(line.contains(r#""id":2"#), "{line}");
    release.send(()).unwrap();
    drop(lines);
    line.clear();
    reader.read_line(&mut line).unwrap();
    assert!(line.contains("late"), "the input closed, and the answer on its way still comes: {line}");
    bridge.join().unwrap();
}

#[test]
fn the_innermost_trusted_folder_answers() {
    let base = Folder::new("find");
    let (outer, inner, other) = (base.sub("work"), base.sub("work/app/src"), base.sub("work-2"));
    let place = |id: u64, folder: &Path, trusted| Place { id: EntityId::from(id), folders: vec![(folder.to_owned(), trusted)] };
    let app = base.0.join("work/app");
    let places = [place(1, &outer, true), place(2, &app, true), place(3, &app, true)];
    let found = |places: &[Place], folder: &Path| find(places, folder).map(|(id, root)| (id.as_u64(), root.path));
    assert_eq!(found(&places, &inner), Ok((EntityId::from(2).as_u64(), app.clone())), "of two windows the first");
    assert_eq!(found(&places, &outer), Ok((EntityId::from(1).as_u64(), outer.clone())));
    assert!(found(&places, &other).unwrap_err().contains("No window"), "a name that only starts the same is another folder");
    assert!(found(&places, base.0.parent().unwrap()).unwrap_err().contains("No window"), "a folder around the project");
    assert!(found(&places, &base.0.join("work/missing")).is_err());
    assert!(found(&places, Path::new("work")).is_err() && found(&places, Path::new("")).is_err());
    assert!(found(&places, &app.join("src/../../../work-2")).unwrap_err().contains("No window"));
    // An untrusted window inside of a trusted one does not answer, and alone it says why.
    assert_eq!(found(&[place(1, &outer, true), place(2, &app, false)], &inner), Ok((EntityId::from(1).as_u64(), outer.clone())));
    assert!(found(&[place(2, &app, false)], &inner).unwrap_err().contains("not trusted"));
}

#[cfg(unix)]
#[test]
fn links_are_followed_on_both_sides() {
    use std::os::unix::fs::symlink;
    let base = Folder::new("links");
    let (project, secret) = (base.sub("project"), base.sub("elsewhere"));
    symlink(&project, base.0.join("alias")).unwrap();
    symlink(&secret, project.join("out")).unwrap();
    let opened = |folder: &Path| [Place { id: EntityId::from(1), folders: vec![(folder.to_owned(), true)] }];
    let (_, root) = find(&opened(&project), &base.0.join("alias")).unwrap();
    assert_eq!(root, Root { path: project.clone(), real: project.canonicalize().unwrap() });
    let (_, root) = find(&opened(&base.0.join("alias")), &project).unwrap();
    assert_eq!(root, Root { path: base.0.join("alias"), real: project.canonicalize().unwrap() });
    assert!(find(&opened(&project), &project.join("out")).is_err(), "a link in the project leads to a folder that is not in it");
}

#[test]
fn the_socket_has_a_folder_of_its_own() {
    let user_data = PathBuf::from(format!("/home/{}/.islecode", "a".repeat(120)));
    assert_eq!(unix_socket_path(Path::new("/home/ann/.islecode"), None), PathBuf::from("/home/ann/.islecode/mcp-server/app.sock"));
    let runtime = unix_socket_path(&user_data, Some(Path::new("/run/user/1000")));
    assert!(runtime.starts_with("/run/user/1000") && !crate::launch::handle_too_long(&runtime));
    assert_ne!(runtime.parent(), unix_socket_path(Path::new("/home/ann/.islecode"), Some(Path::new("/run/user/1000"))).parent(), "each user data has its own");
}

#[cfg(unix)]
mod socket {
    use super::super::server::{Limits, Server};
    use super::*;
    use std::io::Read;
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::net::UnixStream;
    use std::time::{Duration, Instant};

    const SHORT: Limits = Limits { clients: 2, idle: Duration::from_millis(400), answer: Duration::from_millis(400) };

    /// A server whose asks `app` answers on a thread.
    fn start(folder: &Folder, limits: Limits, app: impl Fn(Ask) + Send + 'static) -> (Server, PathBuf) {
        let socket = folder.0.join("mcp-server/app.sock");
        let (server, mut asks) = Server::start(socket.clone(), limits, None);
        std::thread::spawn(move || while let Some(ask) = futures::executor::block_on(asks.next()) { app(ask) });
        connect(&socket);
        (server, socket)
    }

    fn connect(socket: &Path) -> UnixStream {
        let until = Instant::now() + Duration::from_secs(20);
        loop {
            match UnixStream::connect(socket) {
                Ok(stream) => return stream,
                Err(error) => assert!(Instant::now() < until, "{error}"),
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    fn done(ask: Ask) {
        let text = match &ask.request {
            Request::Tools => "tools".to_owned(),
            Request::Call { tool, arguments } => format!("{tool} {arguments} for {} in {}", ask.client, ask.folder.display()),
        };
        let _ = ask.reply.send(Reply { text, failed: false, access: Some(READ) });
    }

    fn request(tool: Value) -> Value {
        json!({ "protocol": PROTOCOL, "folder": "/work", "client": "test", "tool": tool, "arguments": { "path": "a" } })
    }

    fn rest(mut stream: UnixStream) -> String {
        // It fails on macOS once the other end has closed, and then nothing waits.
        let _ = stream.set_read_timeout(Some(Duration::from_secs(20)));
        let mut text = String::new();
        let _ = stream.read_to_string(&mut text);
        text
    }

    #[test]
    fn a_request_comes_through_and_only_for_this_user() {
        let folder = Folder::new("through");
        let (server, socket) = start(&folder, server::LIMITS, done);
        let reply = bridge::ask(&socket, &request(json!("problems"))).unwrap();
        assert_eq!((&reply["text"], &reply["failed"]), (&json!(r#"problems {"path":"a"} for test in /work"#), &json!(false)));
        assert_eq!(reply["tools"], tools(READ));
        assert_eq!(bridge::ask(&socket, &request(Value::Null)).unwrap()["text"], "tools");
        let mode = |path: &Path| path.metadata().unwrap().permissions().mode() & 0o777;
        assert_eq!((mode(socket.parent().unwrap()), mode(&socket)), (0o700, 0o600));
        let old = bridge::ask(&socket, &json!({ "protocol": 0, "tool": "problems" })).unwrap();
        assert!(old["failed"] == true && old["tools"].is_null() && old["text"].as_str().unwrap().contains("another version"));
        let mut stream = connect(&socket);
        writeln!(stream, "not json").unwrap();
        assert!(rest(stream).contains("did not understand"));
        server.stop().join().unwrap();
        assert!(!socket.exists() && bridge::ask(&socket, &request(Value::Null)).is_none());
    }

    #[test]
    fn a_listener_of_another_user_is_sent_nothing() {
        let (ours, theirs) = UnixStream::pair().unwrap();
        assert_eq!(bridge::ask_on(&ours, false, &request(json!("query_database"))), None);
        drop(ours);
        assert_eq!(rest(theirs), "", "not a byte");
        let (ours, theirs) = UnixStream::pair().unwrap();
        let app = std::thread::spawn(move || {
            let mut line = String::new();
            BufReader::new(&theirs).read_line(&mut line).unwrap();
            writeln!(&theirs, "{}", Reply::failed("own").to_json()).unwrap();
            line
        });
        assert_eq!(bridge::ask_on(&ours, true, &request(json!("problems"))).unwrap()["text"], "own");
        assert!(app.join().unwrap().contains("/work"));
    }

    #[test]
    fn an_answer_that_comes_before_the_request_is_read() {
        let (ours, theirs) = UnixStream::pair().unwrap();
        writeln!(&theirs, "{}", Reply::failed("busy").to_json()).unwrap();
        drop(theirs);
        assert_eq!(bridge::ask_on(&ours, true, &request(json!("problems"))).unwrap()["text"], "busy");
        let (ours, theirs) = UnixStream::pair().unwrap();
        drop(theirs);
        assert!(bridge::ask_on(&ours, true, &request(json!("problems"))).unwrap()["text"].as_str().unwrap().contains("went away"));
    }

    #[gpui::test]
    fn the_setting_starts_and_stops_the_one_server(cx: &mut gpui::TestAppContext) {
        let folder = Folder::new("service");
        let socket = socket_path(&folder.0);
        for enabled in [true, true, false, true] {
            cx.update(|cx| set_enabled(enabled, &folder.0, cx));
        }
        drop(connect(&socket));
        cx.update(|cx| set_enabled(false, &folder.0, cx));
        let last = cx.update(|cx| cx.default_global::<Service>().last.take()).expect("the thread that ends");
        last.join().unwrap();
        assert!(!socket.exists());
    }

    #[test]
    fn a_silent_and_a_slow_client_are_dropped() {
        let folder = Folder::new("idle");
        let (_server, socket) = start(&folder, SHORT, done);
        let started = Instant::now();
        assert_eq!(rest(connect(&socket)), "");
        assert!(started.elapsed() >= SHORT.idle);
        // A byte now and then does not buy more time.
        let mut slow = connect(&socket);
        let sent = (0..100).take_while(|_| { std::thread::sleep(Duration::from_millis(50)); slow.write_all(b"x").is_ok() }).count();
        assert!(sent < 100);
        assert_eq!(bridge::ask(&socket, &request(Value::Null)).unwrap()["text"], "tools", "the others are served");
    }

    #[test]
    fn a_line_over_the_limit_is_refused() {
        let folder = Folder::new("long");
        let (_server, socket) = start(&folder, server::LIMITS, |_| panic!("no request"));
        let mut stream = connect(&socket);
        let mut writer = stream.try_clone().unwrap();
        // The server stops reading, so the end of this may fail.
        let sender = std::thread::spawn(move || drop(writer.write_all(&vec![b'x'; server::MAX_LINE + 64 * 1024])));
        let mut start = [0; 2048];
        let read = stream.read(&mut start).unwrap();
        assert!(String::from_utf8_lossy(&start[..read]).contains("longer than 1 MiB"));
        drop(stream);
        sender.join().unwrap();
    }

    #[test]
    fn one_client_too_many_is_told_to_wait() {
        let folder = Folder::new("many");
        let held = Arc::new(Mutex::new(Vec::new()));
        let app = { let held = held.clone(); move |ask| held.lock().unwrap().push(ask) };
        let (_server, socket) = start(&folder, Limits { answer: Duration::from_secs(20), ..SHORT }, app);
        // The connection that waited for the server counts until it is dropped.
        std::thread::sleep(SHORT.idle);
        let ask = |socket: &Path| { let socket = socket.to_owned(); std::thread::spawn(move || bridge::ask(&socket, &request(Value::Null)).unwrap()) };
        let (first, second) = (ask(&socket), ask(&socket));
        let until = Instant::now() + Duration::from_secs(20);
        while held.lock().unwrap().len() < 2 {
            assert!(Instant::now() < until);
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(bridge::ask(&socket, &request(Value::Null)).unwrap()["text"].as_str().unwrap().contains("Try again"));
        held.lock().unwrap().drain(..).for_each(done);
        assert_eq!((first.join().unwrap()["text"].clone(), second.join().unwrap()["text"].clone()), (json!("tools"), json!("tools")));
    }

    #[test]
    fn a_silent_app_and_a_closed_project_have_an_answer() {
        let folder = Folder::new("silent");
        let held = Mutex::new(Vec::new());
        let app = move |ask: Ask| if matches!(ask.request, Request::Tools) { held.lock().unwrap().push(ask) };
        let (_server, socket) = start(&folder, SHORT, app);
        assert!(bridge::ask(&socket, &request(Value::Null)).unwrap()["text"].as_str().unwrap().contains("in time"));
        assert_eq!(bridge::ask(&socket, &request(json!("problems"))).unwrap()["text"], CLOSED);
    }

    #[test]
    fn the_next_server_waits_for_the_last_one() {
        let folder = Folder::new("again");
        let (server, socket) = start(&folder, server::LIMITS, done);
        let (next, mut asks) = Server::start(socket.clone(), server::LIMITS, Some(server.stop()));
        std::thread::spawn(move || while let Some(ask) = futures::executor::block_on(asks.next()) { done(ask) });
        let until = Instant::now() + Duration::from_secs(20);
        while bridge::ask(&socket, &request(Value::Null)).is_none_or(|reply| reply["text"] != "tools") {
            assert!(Instant::now() < until);
            std::thread::sleep(Duration::from_millis(5));
        }
        next.stop().join().unwrap();
        assert!(!socket.exists());
    }

    #[test]
    fn a_left_socket_goes_and_a_loose_folder_is_closed() {
        let folder = Folder::new("left");
        let parent = folder.sub("mcp-server");
        std::fs::set_permissions(&parent, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::write(parent.join("app.sock"), "").unwrap();
        let (_server, socket) = start(&folder, server::LIMITS, done);
        assert_eq!(parent.metadata().unwrap().permissions().mode() & 0o777, 0o700);
        // A second instance leaves the socket of the first alone.
        let (second, _asks) = Server::start(socket.clone(), server::LIMITS, None);
        second.stop().join().unwrap();
        assert_eq!(bridge::ask(&socket, &request(Value::Null)).unwrap()["text"], "tools");
    }

    #[test]
    fn a_folder_behind_a_link_is_not_used() {
        let folder = Folder::new("linked");
        std::os::unix::fs::symlink(folder.sub("real"), folder.0.join("mcp-server")).unwrap();
        let (server, _asks) = Server::start(folder.0.join("mcp-server/app.sock"), server::LIMITS, None);
        server.stop().join().unwrap();
        assert!(!folder.0.join("real/app.sock").exists());
    }
}
