use super::*;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::atomic::AtomicBool;

/// A server for `answers.len()` requests, which gives each answer and returns what it was asked.
fn serve(answers: Vec<String>) -> (String, thread::JoinHandle<Vec<(String, String)>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let asked = thread::spawn(move || {
        let mut asked = Vec::new();
        for answer in answers {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let (mut head, mut length) = (String::new(), 0);
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line.trim().is_empty() {
                    break;
                }
                if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    length = value.trim().parse().unwrap();
                }
                head.push_str(&line);
            }
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            asked.push((head, String::from_utf8(body).unwrap()));
            // A stopped request closes its side.
            let _ = (&stream).write_all(answer.as_bytes());
        }
        asked
    });
    (url, asked)
}

fn answer(status: &str, body: &str) -> String {
    format!("HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}", body.len())
}

fn request(url: &str) -> Request {
    let servers = servers(&json!({ "My Server": url }));
    let model = servers[0].model_id("team/coder:7b");
    Request {
        cli: Cli { servers, ..Default::default() },
        images: Vec::new(),
        autonomous: false,
        resume_origin: None,
        provider: Provider::Local,
        prompt: "Say \"hi\"\\ \n\tand 你好".into(),
        resume: None,
        persist: true,
        session_key: exthost::main_thread_storage::generate_uuid().replace('-', ""),
        model: Some(model),
        effort: None,
        shared_root: None,
        worktree: None,
        replay: None,
        sources: Vec::new(),
        project: None,
        tools: Default::default(),
    }
}

fn ask(request: Request) -> (Result<Option<String>, String>, String, String, Usage) {
    let (mut text, mut thought, mut usage) = (String::new(), String::new(), Usage::default());
    let result = run(request, Arc::new(AtomicBool::new(false)), |event| match event {
        Event::Text(part) => text.push_str(&part),
        Event::Thinking { text: part, .. } => thought.push_str(&part),
        Event::Usage(total) => usage = total,
        _ => {}
    });
    (result, text, thought, usage)
}

#[test]
fn addresses_and_names_from_the_settings() {
    let found = servers(&json!({
        "LM Studio": "http://localhost:1234/",
        "Team": { "url": "https://models.example.com/api/v1", "apiKeyVariable": "TEAM_KEY" },
        "File": "file:///etc/passwd",
        "Login": "http://me:word@localhost",
        "Quote": "http://a\"\nurl = b",
        "--": "http://localhost:1",
        "Wrong": 4,
    }));
    let mut shown: Vec<_> = found.iter().map(|server| (server.name.as_str(), server.url.as_str(), server.key.as_deref())).collect();
    shown.sort_unstable();
    assert_eq!(shown, [("LM Studio", "http://localhost:1234/v1", None), ("Team", "https://models.example.com/api/v1", Some("TEAM_KEY"))]);
    assert_eq!(["http://[::1]:80/v1", "http://localhost", "https://a.b:1/c"].map(|url| Server { url: url.into(), ..found[0].clone() }.host().to_owned()), ["[::1]", "localhost", "a.b"]);
    assert!(servers(&Value::Null).is_empty());
}

#[test]
fn a_missing_key_never_sends_the_request_without_it() {
    let server = servers(&json!({ "Team": { "url": "https://models.example.com", "apiKeyVariable": "ISLECODE_TEST_NO_SUCH_KEY" } })).remove(0);
    assert!(server.config("/models", None).unwrap_err().contains("ISLECODE_TEST_NO_SUCH_KEY"));
}

#[test]
fn an_answer_streams_with_its_thoughts_and_tokens() {
    let stream = concat!(
        ": waiting\n\n",
        "data: {\"choices\":[{\"delta\":{\"role\":\"assistant\",\"content\":\"\"}}]}\n\n",
        "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"Hm\"}}]}\n\n",
        "data: {\"choices\":[{\"delta\":{\"content\":\"Hel\"}}]}\n\n",
        "data: {\"choices\":[{\"delta\":{\"content\":\"lo\"},\"finish_reason\":\"stop\"}]}\n\n",
        "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":7,\"completion_tokens\":2}}\n\n",
        "data: [DONE]\n\n"
    );
    let (url, asked) = serve(vec![answer("200 OK", stream)]);
    let (result, text, thought, usage) = ask(request(&url));
    assert_eq!((result, text.as_str(), thought.as_str()), (Ok(None), "Hello", "Hm"));
    assert_eq!((usage.input, usage.output), (7, 2));
    let (head, body) = asked.join().unwrap().remove(0);
    assert!(head.starts_with("POST /v1/chat/completions ") && !head.contains("Authorization"), "{head}");
    let body: Value = serde_json::from_str(&body).unwrap();
    assert_eq!((&body["model"], &body["messages"][0]["content"]), (&json!("team/coder:7b"), &json!("Say \"hi\"\\ \n\tand 你好")));
}

#[test]
fn the_first_listed_model_answers_without_a_choice_also_without_a_stream() {
    let list = json!({ "data": [{ "id": "first" }, { "id": "second" }] }).to_string();
    let whole = json!({ "choices": [{ "message": { "content": "Whole" }, "finish_reason": "stop" }] });
    let (url, asked) = serve(vec![answer("200 OK", &list), answer("200 OK", &serde_json::to_string_pretty(&whole).unwrap())]);
    let request = Request { model: None, ..request(&url) };
    let expected = request.cli.servers[0].model_id("first");
    let mut resolved = Vec::new();
    let mut text = String::new();
    let result = run(request, Arc::new(AtomicBool::new(false)), |event| match event {
        Event::Model(id) => resolved.push(id),
        Event::Text(part) => text.push_str(&part),
        _ => {}
    });
    assert_eq!(resolved, [expected]);
    assert_eq!((result, text.as_str()), (Ok(None), "Whole"));
    let asked = asked.join().unwrap();
    assert!(asked[0].0.starts_with("GET /v1/models ") && asked[1].1.contains("\"model\":\"first\""));
}

#[test]
fn what_went_wrong_names_the_server() {
    let refused = json!({ "error": { "message": "model not found" } }).to_string();
    let broken = "data: {\"choices\":[{\"delta\":{\"content\":\"Half\"}}]}\n\n";
    let (url, asked) = serve(vec![answer("404 Not Found", &refused), answer("404 Not Found", "404 page not found"), answer("200 OK", broken)]);
    let failed = |request| ask(request).0.unwrap_err();
    assert_eq!(failed(request(&url)), "My Server: model not found");
    assert!(failed(request(&url)).starts_with("My Server did not answer as a chat completions API"));
    assert_eq!(failed(request(&url)), "My Server ended the answer early.");
    asked.join().unwrap();
    assert!(failed(request(&url)).starts_with("My Server does not answer at"), "nothing listens any more");
    assert!(failed(Request { model: Some("00000000000000000000000000000000/x".into()), ..request(&url) }).contains("not in Settings"));
}

#[test]
fn a_picture_over_the_line_limit_of_curl_goes_along_and_leaves_no_file() {
    let whole = json!({ "choices": [{ "message": { "content": "Gray" }, "finish_reason": "stop" }] }).to_string();
    let (url, asked) = serve(vec![answer("200 OK", &whole)]);
    let picture = vec![7; 11 * 1024 * 1024];
    let request = Request { images: vec![Arc::new(gpui::Image::from_bytes(gpui::ImageFormat::Webp, picture.clone()))], ..request(&url) };
    let folder = std::env::temp_dir().join(format!("islecode-chat-{}", request.session_key));
    let (result, text, ..) = ask(request);
    assert_eq!((result, text.as_str()), (Ok(None), "Gray"));
    assert!(!folder.exists());
    let body: Value = serde_json::from_str(&asked.join().unwrap()[0].1).unwrap();
    let sent = body["messages"][0]["content"][1]["image_url"]["url"].as_str().unwrap();
    let sent = sent.strip_prefix("data:image/webp;base64,").unwrap();
    assert!(base64::Engine::decode(&base64::engine::general_purpose::STANDARD, sent).unwrap() == picture);
}

#[test]
fn actions_ask_for_the_schema_and_read_the_json_of_the_reply() {
    let reply = json!({ "choices": [{ "message": { "content": "```json\n{\"action\":\"answer\",\"path\":\"\",\"text\":\"Done\",\"replacement\":\"\"}\n```" }, "finish_reason": "stop" }] });
    let (url, asked) = serve(vec![answer("200 OK", &reply.to_string())]);
    let folder = Scratch::new(&exthost::main_thread_storage::generate_uuid().replace('-', "")).unwrap();
    let (result, text, ..) = ask(Request { worktree: Some(folder.0.canonicalize().unwrap()), ..request(&url) });
    assert_eq!((result, text.as_str()), (Ok(None), "Done"));
    let body: Value = serde_json::from_str(&asked.join().unwrap()[0].1).unwrap();
    assert_eq!(body["response_format"]["type"], "json_schema");
    assert!(body["response_format"]["json_schema"]["schema"].is_object());
}

#[test]
fn a_local_model_stays_on_the_same_named_endpoint() {
    let settings = json!({
        "Сервер": "http://localhost:1000",
        "My Server": "http://localhost:2000",
        "My-Server": "http://localhost:3000",
        "abcdefghijklmnopqrstuvwxyz123456-A": "http://localhost:4000",
        "abcdefghijklmnopqrstuvwxyz123456-B": "http://localhost:5000",
    });
    let found = servers(&settings);
    assert_eq!(found.len(), 5);
    for server in &found {
        let id = server.model_id("org/model:7b");
        assert!(valid_model_for(Provider::Local, &server.model_id(&"a".repeat(128))));
        assert_eq!(Server::entered_model(&found, &format!("{}/org/model:7b", server.name)), Some(id.clone()));
        assert_eq!(choose(&found, Some(&id)).unwrap(), (server.clone(), "org/model:7b".into()));
        let changed = servers(&json!({ (server.name.clone()): "http://localhost:9999" }));
        assert!(choose(&changed, Some(&id)).is_err());
    }
}
