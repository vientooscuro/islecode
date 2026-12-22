use std::io::{Read, Write};
use std::time::{Duration, Instant};

use exthost::extension_management::{UserExtensions, WindowExtensions};
use exthost::frame::{Frame, FrameReader, FrameType, encode_frame};
use exthost::proposed_api::ProposedApi;
use exthost::rpc::{self, Arg, Message, Reply};
use exthost::session::Session;
use exthost::{ExtensionHost, Inbox, proxy_id};
use serde_json::json;

use super::WorkbenchMainThread;

/// mainThreadLanguageFeatures.ts `$resolvePasteFileData`: the bytes of the data transfer's file, read on the session
/// thread once the workbench named the file.
#[test]
fn resolve_paste_file_data_answers_the_files_bytes() {
    let file = std::env::temp_dir().join(format!("resolve-paste-file-data-{}", std::process::id()));
    std::fs::write(&file, b"pasted bytes").unwrap();
    let (host, mut peer) = ExtensionHost::silent(Inbox::default());
    let mut session = Session::new(host);
    let (forward, mut forwarded) = futures::channel::mpsc::unbounded();
    session.forward(crate::main_thread_commands::path, move |request| drop(forward.unbounded_send(request.method)), std::sync::mpsc::channel().1);
    let (requests, mut asked) = futures::channel::mpsc::unbounded();
    let extensions = WindowExtensions { builtins: Vec::new(), user: UserExtensions::new(std::env::temp_dir(), "1.148.0"), running: Vec::new(), proposed_api: ProposedApi::unbuilt() };
    session.main_thread = Some(Box::new(WorkbenchMainThread { events: futures::channel::mpsc::unbounded().0, requests, messages: std::sync::mpsc::channel().1, waiting: Vec::new(), writes: Vec::new(), content_providers: Default::default(), extensions }));

    let args = vec![Arg::Json(json!(7)), Arg::Json(json!(1)), Arg::Json(json!("file-id"))];
    let request = Message::Request { req: 1, rpc_id: proxy_id("MainThreadLanguageFeatures"), method: "$resolvePasteFileData".into(), args, cancellable: false };
    let mut bytes = Vec::new();
    encode_frame(&Frame { kind: FrameType::Regular, id: 1, ack: 0, data: rpc::encode(&request) }, &mut bytes);
    peer.write_all(&bytes).unwrap();
    std::thread::spawn(move || drop(session.pump(Duration::from_secs(5))));

    let deadline = Instant::now() + Duration::from_secs(5);
    let asked = loop {
        if let Ok(request) = asked.try_recv() {
            break request;
        }
        assert!(Instant::now() < deadline, "the session thread never asked the workbench; forwarded: {:?}", forwarded.try_recv());
        std::thread::sleep(Duration::from_millis(10));
    };
    assert_eq!(asked.method, "$resolvePasteFileData");
    asked.reply.send(Ok(json!(file.to_str().unwrap()))).unwrap();

    peer.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let mut reader = FrameReader::default();
    let mut chunk = vec![0; 64 * 1024];
    let reply = loop {
        if let Some(frame) = reader.next_frame().unwrap() {
            match rpc::decode(&frame.data) {
                Ok(Message::ReplyOk { value, .. }) if frame.kind == FrameType::Regular => break Ok(value),
                Ok(Message::ReplyErr { error, .. }) if frame.kind == FrameType::Regular => break Err(error),
                _ => continue,
            }
        }
        let read = peer.read(&mut chunk).expect("the session answers");
        reader.push(&chunk[..read]);
    };
    std::fs::remove_file(&file).unwrap();
    assert_eq!(reply, Ok(Reply::Buffer(b"pasted bytes".to_vec())));
}

/// mainThreadWorkspace.ts `_onDidChangeWorkspace`: a folder change reaches the session's search folders.
#[test]
fn workspace_folders_sent_by_the_workbench_become_the_sessions_search_folders() {
    let root = std::env::temp_dir();
    let settings = std::sync::Arc::new(std::sync::Mutex::new(config::service::Settings::load(config::registry::Registry::with_extensions(&[]), root.join("User"), None)));
    let inbox = Inbox::default();
    let waker = inbox.waker();
    let (host, _peer) = ExtensionHost::silent(inbox);
    let mut session = Session::new(host);
    session.workspace = Some(exthost::main_thread_workspace::MainThreadWorkspace::new(Vec::new(), settings, std::path::Path::new("/app"), waker));
    let (sender, messages) = std::sync::mpsc::channel();
    let extensions = WindowExtensions { builtins: Vec::new(), user: UserExtensions::new(root.clone(), "1.148.0"), running: Vec::new(), proposed_api: ProposedApi::unbuilt() };
    let mut main_thread = WorkbenchMainThread { events: futures::channel::mpsc::unbounded().0, requests: futures::channel::mpsc::unbounded().0, messages, waiting: Vec::new(), writes: Vec::new(), content_providers: Default::default(), extensions };

    crate::host_sync::HostSync::new(sender).send_workspace_data(&config::workspace::Workspace::folder(root.clone()));
    exthost::main_thread::MainThread::flush(&mut main_thread, &mut session);
    assert_eq!(session.workspace.as_ref().unwrap().file_folders(), [root]);
}

/// textModelResolverService.ts `doCreateReferencedObject`: a file system provider of the scheme comes before its content
/// providers, so such a document keeps the provider's writability.
#[test]
fn a_file_system_provider_comes_before_a_content_provider_of_its_scheme() {
    let file = std::env::temp_dir().join(format!("provider-order-{}", std::process::id()));
    std::fs::write(&file, b"from the file system").unwrap();
    let (host, peer) = ExtensionHost::silent(Inbox::default());
    // No host answers: asking the content provider fails at once.
    drop(peer);
    let mut session = Session::new(host);
    let settings = std::sync::Arc::new(std::sync::Mutex::new(config::service::Settings::load(config::registry::Registry::with_extensions(&[]), std::env::temp_dir().join("User"), None)));
    session.files = Some(exthost::main_thread_files::MainThreadFiles::new(&Default::default(), &[], settings, Inbox::default().waker(), std::sync::Arc::new(|_| {})));
    let (sender, messages) = std::sync::mpsc::channel();
    let extensions = WindowExtensions { builtins: Vec::new(), user: UserExtensions::new(std::env::temp_dir(), "1.148.0"), running: Vec::new(), proposed_api: ProposedApi::unbuilt() };
    let mut main_thread = WorkbenchMainThread { events: futures::channel::mpsc::unbounded().0, requests: futures::channel::mpsc::unbounded().0, messages, waiting: Vec::new(), writes: Vec::new(), content_providers: Default::default(), extensions };
    main_thread.content_providers.register(json!(1), files::user_data::SCHEME.into());
    let mut content = crate::host_sync::HostSync::new(sender).call("workbench", "resolveTextContent", vec![crate::editor::uri_value(files::user_data::SCHEME, &file)]);
    exthost::main_thread::MainThread::flush(&mut main_thread, &mut session);
    std::fs::remove_file(&file).unwrap();
    assert_eq!(content.try_recv().unwrap(), Some(Ok(json!(b"from the file system".to_vec()))));
}

/// The workbench's resolveTextContent keeps the file service's error code across the session boundary.
#[test]
fn directory_placeholder_receives_a_typed_provider_error() {
    let (host, _peer) = ExtensionHost::silent(Inbox::default());
    let mut session = Session::new(host);
    let root = std::env::temp_dir();
    let settings = std::sync::Arc::new(std::sync::Mutex::new(config::service::Settings::load(config::registry::Registry::with_extensions(&[]), root.join("User"), None)));
    session.files = Some(exthost::main_thread_files::MainThreadFiles::new(&Default::default(), &[], settings, Inbox::default().waker(), std::sync::Arc::new(|_| {})));
    let extensions = WindowExtensions { builtins: Vec::new(), user: UserExtensions::new(root.clone(), "1.148.0"), running: Vec::new(), proposed_api: ProposedApi::unbuilt() };
    let main_thread = WorkbenchMainThread { events: futures::channel::mpsc::unbounded().0, requests: futures::channel::mpsc::unbounded().0, messages: std::sync::mpsc::channel().1, waiting: Vec::new(), writes: Vec::new(), content_providers: Default::default(), extensions };
    let uri = crate::editor::uri_value(files::user_data::SCHEME, &root);
    let error = main_thread.resolve_text_content(&mut session, &uri).unwrap_err();
    assert_eq!(error["name"], files::FILE_IS_A_DIRECTORY);
}

/// The peer of a session as a host with one file system provider for `test-fs`, and what it reads and answers.
struct Host<S> {
    peer: S,
    reader: FrameReader,
    frames: u32,
}

impl<S: Read + Write> Host<S> {
    fn send(&mut self, message: &Message) {
        self.frames += 1;
        let mut bytes = Vec::new();
        encode_frame(&Frame { kind: FrameType::Regular, id: self.frames, ack: 0, data: rpc::encode(message) }, &mut bytes);
        self.peer.write_all(&bytes).unwrap();
    }

    fn call(&mut self, req: u32, proxy: &str, method: &str, args: Vec<serde_json::Value>) {
        self.send(&Message::Request { req, rpc_id: proxy_id(proxy), method: method.into(), args: args.into_iter().map(Arg::Json).collect(), cancellable: false });
    }

    /// The next message `wanted` takes something from; the others are dropped.
    fn next<T>(&mut self, wanted: impl Fn(&Message) -> Option<T>) -> T {
        let mut chunk = vec![0; 64 * 1024];
        loop {
            while let Some(frame) = self.reader.next_frame().unwrap() {
                if frame.kind == FrameType::Regular && let Some(found) = rpc::decode(&frame.data).ok().as_ref().and_then(&wanted) {
                    return found;
                }
            }
            let read = self.peer.read(&mut chunk).expect("the session goes on");
            self.reader.push(&chunk[..read]);
        }
    }

    fn requested(&mut self, name: &str) -> u32 {
        self.next(|message| match message {
            Message::Request { req, method, .. } if method == name => Some(*req),
            _ => None,
        })
    }

    fn answered(&mut self, wanted: u32) {
        self.next(|message| matches!(message, Message::ReplyOk { req, .. } if *req == wanted).then_some(()));
    }

    fn reply(&mut self, req: u32, value: Reply) {
        self.send(&Message::ReplyOk { req, value });
    }
}

/// A provider that asks the person before it writes gets the answer: neither the workbench's own save nor
/// `$trySaveDocument` holds the session while the provider works.
#[test]
fn a_provider_can_ask_the_person_while_it_writes() {
    let (host, peer) = ExtensionHost::silent(Inbox::default());
    peer.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    let mut host_side = Host { peer, reader: FrameReader::default(), frames: 0 };
    let mut session = Session::new(host);
    let root = std::env::temp_dir();
    let settings = std::sync::Arc::new(std::sync::Mutex::new(config::service::Settings::load(config::registry::Registry::with_extensions(&[]), root.join("User"), None)));
    session.files = Some(exthost::main_thread_files::MainThreadFiles::new(&Default::default(), &[], settings, Inbox::default().waker(), std::sync::Arc::new(|_| {})));
    let (answers, replies) = std::sync::mpsc::channel();
    // The workbench: a message is answered at once.
    let forward = move |request: exthost::session::ForwardedRequest| {
        if matches!(request.method.as_str(), "$showMessage" | "fileSystemProviderChanged") {
            answers.send((request.req, Ok(json!(0)))).unwrap();
        }
    };
    session.forward(crate::main_thread_commands::path, forward, replies);
    let (requests, mut asked) = futures::channel::mpsc::unbounded::<super::HostRequest>();
    std::thread::spawn(move || {
        while let Some(request) = futures::executor::block_on(futures::StreamExt::next(&mut asked)) {
            let answer = match request.method.as_str() {
                "providerSaveText" => json!(b"text".to_vec()),
                _ => json!(true),
            };
            let _ = request.reply.send(Ok(answer));
        }
    });
    let (sender, messages) = std::sync::mpsc::channel();
    let extensions = WindowExtensions { builtins: Vec::new(), user: UserExtensions::new(root, "1.148.0"), running: Vec::new(), proposed_api: ProposedApi::unbuilt() };
    session.main_thread = Some(Box::new(WorkbenchMainThread { events: futures::channel::mpsc::unbounded().0, requests, messages, waiting: Vec::new(), writes: Vec::new(), content_providers: Default::default(), extensions }));
    std::thread::spawn(move || {
        while session.pump(Duration::from_millis(20)).unwrap_or(false) {
            session.flush_main_thread();
        }
    });

    // FileReadWrite and PathCaseSensitive.
    host_side.call(1, "MainThreadFileSystem", "$registerFileSystemProvider", vec![json!(7), json!("test-fs"), json!(2 | 1024), json!(null)]);
    host_side.answered(1);
    let write = |host_side: &mut Host<_>, message: u32| {
        let stat = host_side.requested("$stat");
        host_side.reply(stat, Reply::Json(json!({ "type": 1, "ctime": 0, "mtime": 0, "size": 1 })));
        let write = host_side.requested("$writeFile");
        host_side.call(message, "MainThreadMessageService", "$showMessage", vec![json!(2), json!("Publish?"), json!({ "modal": true }), json!([])]);
        host_side.answered(message);
        write
    };

    let resource = files::Resource { scheme: "test-fs".into(), authority: String::new(), path: "/a.js".into(), query: String::new() };
    let sync = crate::host_sync::HostSync::new(sender);
    let saved = sync.run_files(crate::host_sync::FileJob::Write(resource.clone(), b"text".to_vec()));
    let second = sync.run_files(crate::host_sync::FileJob::Write(resource, b"later".to_vec()));
    let first = write(&mut host_side, 2);
    host_side.reply(first, Reply::Empty);
    assert!(futures::executor::block_on(saved).unwrap().is_ok());
    // The second write of the resource waited for the first; its refusal is the save's error.
    let refused = write(&mut host_side, 3);
    host_side.send(&Message::ReplyErr { req: refused, error: Some(json!({ "$isError": true, "name": "Error", "message": "Not published" })) });
    let error = futures::executor::block_on(second).unwrap().err().unwrap().to_string();
    assert!(error.contains("Not published"), "{error}");

    host_side.call(4, "MainThreadDocuments", "$trySaveDocument", vec![json!({ "$mid": 1, "scheme": "test-fs", "path": "/a.js" })]);
    let participants = host_side.requested("$participateInSave");
    host_side.reply(participants, Reply::Json(json!([])));
    let saving = write(&mut host_side, 5);
    host_side.reply(saving, Reply::Empty);
    host_side.answered(4);
}

/// mainThreadCommands.ts registers the handler before commandService.ts looks it up
/// after activation. Hold the window queue until both wire messages have arrived.
#[test]
fn command_activation_waits_for_the_forwarded_registration() {
    use super::HostEvent;
    use crate::host_sync::HostSync;
    use futures::channel::mpsc::unbounded;

    let (host, mut peer) = ExtensionHost::silent(Inbox::default());
    let mut session = Session::new(host);
    let (events, mut queue) = unbounded();
    let forward = events.clone();
    session.forward(crate::main_thread_commands::path, move |request| drop(forward.unbounded_send(HostEvent::Request(request))), std::sync::mpsc::channel().1);
    let (sender, messages) = std::sync::mpsc::channel();
    let extensions = WindowExtensions { builtins: Vec::new(), user: UserExtensions::new(std::env::temp_dir(), "1.151.0"), running: Vec::new(), proposed_api: ProposedApi::unbuilt() };
    session.main_thread = Some(Box::new(WorkbenchMainThread { events, requests: unbounded().0, messages, waiting: Vec::new(), writes: Vec::new(), content_providers: Default::default(), extensions }));
    let mut activation = HostSync::new(sender).call("ExtHostExtensionService", "$activateByEvent", vec![json!("onCommand:example.typescript.answer"), json!(0)]);
    session.flush_main_thread();
    let registration = Message::Request {
        req: 2,
        rpc_id: proxy_id("MainThreadCommands"),
        method: "$registerCommand".into(),
        args: vec![Arg::Json(json!("example.typescript.answer"))],
        cancellable: false,
    };
    let mut bytes = Vec::new();
    for (id, message) in [(1, registration), (2, Message::ReplyOk { req: 1, value: Reply::Empty })] {
        encode_frame(&Frame { kind: FrameType::Regular, id, ack: 0, data: rpc::encode(&message) }, &mut bytes);
    }
    peer.write_all(&bytes).unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut received = Vec::new();
    while received.len() < 2 {
        assert!(Instant::now() < deadline);
        session.pump(Duration::from_millis(50)).unwrap();
        session.flush_main_thread();
        assert_eq!(activation.try_recv().unwrap(), None, "completion overtook registration");
        while let Ok(event) = queue.try_recv() {
            received.push(event);
        }
    }
    let mut received = received.into_iter();
    let Some(HostEvent::Request(request)) = received.next() else { panic!("expected registration first") };
    assert_eq!(request.method, "$registerCommand");
    let Some(HostEvent::CommandActivated(reply, result)) = received.next() else { panic!("expected activation") };
    reply.send(result).unwrap();
    assert_eq!(activation.try_recv().unwrap(), Some(Ok(json!(null))));
}
