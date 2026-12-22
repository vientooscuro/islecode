use std::path::PathBuf;
use std::sync::Arc;

use super::*;
use crate::TransportError;
use crate::test_support::{Script, body, olympus, other_team, session};

const IRIS: &str = "https://appstoreconnect.apple.com/iris/v1";
const STORE: &str = "https://northamerica-1.object-storage.apple.com/itms-assets/part";

type Step = (&'static str, String, Response);

struct Build {
    folder: PathBuf,
    file: PathBuf,
    app: App,
}

impl Build {
    fn new(content: &[u8]) -> Self {
        let folder = std::env::temp_dir().join(format!("apple-id-upload-{:016x}", getrandom::u64().unwrap()));
        std::fs::create_dir(&folder).unwrap();
        let file = folder.join("App.ipa");
        std::fs::write(&file, content).unwrap();
        Build { folder, file, app: App { id: "1234".to_owned(), name: "App".to_owned(), bundle_id: "com.example.app".to_owned(), team_id: TEAM } }
    }

    fn new_build(&self) -> NewBuild<'_> {
        NewBuild { app: &self.app, platform: BuildPlatform::Ios, version: "1.2.3", build: "45", file: &self.file }
    }
}

impl Drop for Build {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.folder);
    }
}

const TEAM: i64 = 4321;

fn reserve() -> Step {
    ("POST", format!("{IRIS}/buildUploads"), body(201, json!({ "data": { "type": "buildUploads", "id": "U1", "attributes": {} } })))
}

fn operation(url: &str, offset: u64, length: u64) -> Value {
    let headers = json!([{ "name": "Content-Type", "value": "application/octet-stream" }]);
    json!({ "method": "PUT", "url": url, "offset": offset, "length": length, "requestHeaders": headers, "partNumber": 1, "entityTag": null })
}

fn reserve_file(operations: Value) -> Step {
    let answer = json!({ "data": { "type": "buildUploadFiles", "id": "F1", "attributes": { "uploadOperations": operations } } });
    ("POST", format!("{IRIS}/buildUploadFiles"), body(201, answer))
}

/// Out of order, as nothing promises an order.
fn two_parts() -> Step {
    reserve_file(json!([operation(&format!("{STORE}2?sig=x"), 6, 5), operation(&format!("{STORE}1?sig=x"), 0, 6)]))
}

fn part(number: u32, status: u16) -> Step {
    ("PUT", format!("{STORE}{number}?sig=x"), body(status, json!({})))
}

fn commit(status: u16) -> Step {
    ("PATCH", format!("{IRIS}/buildUploadFiles/F1"), body(status, json!({ "data": {} })))
}

/// The three steps in one.
fn upload_build(script: &Arc<Script>, session: &mut Session, new: &NewBuild, cancel: &AtomicBool, progress: &mut dyn FnMut(u64, u64)) -> Result<String> {
    let sent = session.reserve_upload(new, cancel)?.send(&**script, cancel, progress)?;
    session.commit_upload(sent, cancel).map_err(|failed| failed.error)
}

fn upload(steps: Vec<Step>) -> (Arc<Script>, Result<String>, Vec<(u64, u64)>) {
    let build = Build::new(b"hello world");
    let (script, mut session) = session();
    script.push(olympus());
    steps.into_iter().for_each(|step| script.push(step));
    let mut seen = Vec::new();
    let result = upload_build(&script, &mut session, &build.new_build(), &AtomicBool::new(false), &mut |sent, all| seen.push((sent, all)));
    (script, result, seen)
}

fn error(detail: &str, code: &str) -> Value {
    json!({ "errors": [{ "status": "403", "code": code, "title": "T", "detail": detail }] })
}

#[test]
fn reserves_sends_the_parts_and_commits_with_the_checksum() {
    let (script, result, seen) = upload(vec![reserve(), two_parts(), part(1, 200), part(2, 200), olympus(), commit(200)]);
    assert_eq!(result.unwrap(), "U1");
    assert_eq!(seen, [(0, 11), (6, 11), (11, 11)]);
    let requests = &script.finish()[1..];
    let attributes = json!({ "cfBundleShortVersionString": "1.2.3", "cfBundleVersion": "45", "platform": "IOS" });
    let app = json!({ "app": { "data": { "type": "apps", "id": "1234" } } });
    assert_eq!(requests[0].json(), json!({ "data": { "type": "buildUploads", "attributes": attributes, "relationships": app } }));
    let attributes = json!({ "assetType": "ASSET", "fileName": "App.ipa", "fileSize": 11, "uti": "com.apple.ipa" });
    assert_eq!(requests[1].json()["data"]["attributes"], attributes);
    assert_eq!((requests[2].text(), requests[3].text()), ("hello ", "world"));
    // printf 'hello world' | md5
    let checksums = json!({ "file": { "hash": "5EB63BBBE01EEED093CB22BB8F5ACDC3", "algorithm": "MD5" } });
    assert_eq!(requests[5].json(), json!({ "data": { "type": "buildUploadFiles", "id": "F1", "attributes": { "uploaded": true, "sourceFileChecksums": checksums } } }));
}

#[test]
fn a_part_carries_only_the_headers_of_its_operation() {
    let (script, _, _) = upload(vec![reserve(), two_parts(), part(1, 200), part(2, 200), olympus(), commit(200)]);
    let requests = &script.finish()[1..];
    assert!(requests[1].header("Cookie").is_some());
    for part in &requests[2..4] {
        assert_eq!(part.headers(), [("Content-Type".to_owned(), "application/octet-stream".to_owned())]);
    }
}

#[test]
fn refuses_a_plan_that_leaves_apple_or_the_file() {
    for operations in [
        json!([operation("https://example.com/part", 0, 11)]),
        json!([operation("https://object-storage.apple.com.example.com/part", 0, 11)]),
        json!([operation("https://evilapple.com/part", 0, 11)]),
        json!([operation("http://object-storage.apple.com/part", 0, 11)]),
        json!([operation("https://apple.com@example.com/part", 0, 11)]),
        json!([operation(STORE, 0, 10)]),
        json!([operation(STORE, 0, 12)]),
        json!([operation(STORE, 0, 6), operation(STORE, 5, 6)]),
        json!([]),
    ] {
        let (script, result, _) = upload(vec![reserve(), reserve_file(operations)]);
        assert_eq!(result.unwrap_err(), Error::ProtocolChanged { step: PART, status: None });
        assert_eq!(script.finish().len(), 3);
    }
}

#[test]
fn repeats_one_part_and_not_forever() {
    let build = Build::new(b"hello world");
    let run = |script: &Arc<Script>, session: &mut Session| {
        let result = upload_build(script, session, &build.new_build(), &AtomicBool::new(false), &mut |_, _| {});
        (script.finish(), result)
    };
    let (script, mut first) = session();
    script.push(olympus());
    script.push(reserve());
    script.push(two_parts());
    script.push(part(1, 503));
    script.fail(TransportError::Interrupted);
    script.push(part(1, 200));
    script.push(part(2, 200));
    script.push(olympus());
    script.push(commit(200));
    let (requests, result) = run(&script, &mut first);
    result.unwrap();
    assert_eq!(requests[7].json()["data"]["attributes"]["sourceFileChecksums"]["file"]["hash"], "5EB63BBBE01EEED093CB22BB8F5ACDC3");

    let (script, mut second) = session();
    script.push(olympus());
    script.push(reserve());
    script.push(two_parts());
    (0..PART_ATTEMPTS).for_each(|_| script.push(part(1, 500)));
    assert_eq!(run(&script, &mut second).1.unwrap_err(), Error::ServiceUnavailable { step: PART, status: 500 });

    let (_, result, _) = upload(vec![reserve(), two_parts(), part(1, 403)]);
    assert_eq!(result.unwrap_err(), Error::ProtocolChanged { step: PART, status: Some(403) });
}

#[test]
fn an_unconfirmed_step_is_not_repeated() {
    let (script, result, _) = upload(vec![("POST", format!("{IRIS}/buildUploads"), body(502, json!({})))]);
    assert_eq!(result.unwrap_err(), Error::UploadUnconfirmed { upload_id: None });
    script.finish();
    let (script, result, _) = upload(vec![reserve(), two_parts(), part(1, 200), part(2, 200), olympus(), commit(504)]);
    assert_eq!(result.unwrap_err(), Error::UploadUnconfirmed { upload_id: Some("U1".to_owned()) });
    script.finish();
}

#[test]
fn a_refused_method_is_not_a_missing_role() {
    let closed = "The resource 'buildUploads' does not allow 'CREATE'. Allowed operation is: GET_INSTANCE";
    for (answer, expected) in [
        (body(403, error(closed, "FORBIDDEN_ERROR")), Error::UploadNotAvailable),
        (body(404, error("The URL path is not valid", "PATH_ERROR")), Error::UploadNotAvailable),
        (body(404, json!({})), Error::UploadNotAvailable),
        (body(405, json!({})), Error::UploadNotAvailable),
        (body(403, error("The API key in use does not allow this request", "FORBIDDEN_ERROR")), Error::CannotUpload),
        (body(403, json!({})), Error::CannotUpload),
        (body(403, error("x", "FORBIDDEN.REQUIRED_AGREEMENTS_MISSING_OR_EXPIRED")), Error::TermsToAccept),
        (body(401, json!({})), Error::SessionExpired),
        (body(429, json!({})), Error::RateLimited),
        (body(409, error("The build <b>45</b> exists.", "ENTITY_ERROR")), Error::UploadRefused { message: "The build 45 exists.".to_owned() }),
        (body(404, error("There is no resource of type 'apps' with id '1234'", "NOT_FOUND")), Error::UploadRefused { message: "There is no resource of type 'apps' with id '1234'".to_owned() }),
    ] {
        let (script, result, _) = upload(vec![("POST", format!("{IRIS}/buildUploads"), answer)]);
        assert_eq!(result.unwrap_err(), expected);
        script.finish();
    }
}

/// An upload whose progress callback does something to the build or to the cancel flag.
fn upload_with(steps: Vec<Step>, act: impl Fn(&Build, &AtomicBool, u64)) -> (Arc<Script>, Error) {
    let build = Build::new(b"hello world");
    let (script, mut session) = session();
    script.push(olympus());
    steps.into_iter().for_each(|step| script.push(step));
    let cancel = AtomicBool::new(false);
    let result = upload_build(&script, &mut session, &build.new_build(), &cancel, &mut |sent, _| act(&build, &cancel, sent));
    (script, result.unwrap_err())
}

#[test]
fn a_cancel_stops_before_the_commit() {
    for (stop, steps) in [(6, vec![reserve(), two_parts(), part(1, 200)]), (11, vec![reserve(), two_parts(), part(1, 200), part(2, 200), olympus()])] {
        let (script, error) = upload_with(steps, |_, cancel, sent| cancel.store(sent == stop, Ordering::Relaxed));
        assert_eq!(error, Error::Cancelled);
        script.finish();
    }
}

#[test]
fn a_file_that_changed_during_the_upload_is_not_committed() {
    let later = || SystemTime::now() + Duration::from_secs(10);
    let steps = || vec![reserve(), two_parts(), part(1, 200), part(2, 200), olympus()];
    // The first part was sent before its bytes changed, so every byte of the checksum was sent.
    let rewrite = |build: &Build, _: &AtomicBool, sent: u64| {
        if sent == 6 {
            std::fs::write(&build.file, b"HELLO world").unwrap();
            File::options().write(true).open(&build.file).unwrap().set_modified(later()).unwrap();
        }
    };
    let replace = |build: &Build, _: &AtomicBool, sent: u64| {
        if sent == 6 {
            let modified = std::fs::metadata(&build.file).unwrap().modified().unwrap();
            let other = build.folder.join("other");
            std::fs::write(&other, b"HELLO world").unwrap();
            File::options().write(true).open(&other).unwrap().set_modified(modified).unwrap();
            std::fs::rename(&other, &build.file).unwrap();
        }
    };
    // In place, with the old time set back.
    let restore = |build: &Build, _: &AtomicBool, sent: u64| {
        if sent == 6 {
            let modified = std::fs::metadata(&build.file).unwrap().modified().unwrap();
            std::thread::sleep(Duration::from_millis(5));
            std::fs::write(&build.file, b"HELLO world").unwrap();
            File::options().write(true).open(&build.file).unwrap().set_modified(modified).unwrap();
        }
    };
    let (script, error) = upload_with(steps(), rewrite);
    assert_eq!(error, Error::UnreadableBuild);
    script.finish();
    if cfg!(unix) {
        let (script, error) = upload_with(steps(), replace);
        assert_eq!(error, Error::UnreadableBuild);
        script.finish();
        let (script, error) = upload_with(steps(), restore);
        assert_eq!(error, Error::UnreadableBuild);
        script.finish();
    }
}

#[test]
fn a_build_goes_to_no_other_team_than_the_confirmed_one() {
    let build = Build::new(b"hello world");
    let (script, mut session) = session();
    (0..3).for_each(|_| script.push(other_team()));
    let result = upload_build(&script, &mut session, &build.new_build(), &AtomicBool::new(false), &mut |_, _| {});
    assert_eq!(result.unwrap_err(), Error::UnknownTeam);
    assert_eq!(session.build_uploads(&build.app, "1.2.3", "45").unwrap_err(), Error::UnknownTeam);
    assert_eq!(session.find_app(TEAM, "com.example.app").unwrap_err(), Error::UnknownTeam);
    assert_eq!(script.finish().len(), 3);
}

/// A reserved build, its session, and the script of the session.
fn reserved(build: &Build) -> (Arc<Script>, Session, PendingUpload) {
    let (script, mut session) = session();
    [olympus(), reserve(), two_parts()].into_iter().for_each(|step| script.push(step));
    let pending = session.reserve_upload(&build.new_build(), &AtomicBool::new(false)).unwrap();
    script.finish();
    (script, session, pending)
}

fn send(pending: PendingUpload) -> SentUpload {
    let store = Script::new(vec![part(1, 200), part(2, 200)]);
    let sent = pending.send(&*store, &AtomicBool::new(false), &mut |_, _| {}).unwrap();
    assert!(store.finish().iter().all(|part| part.header("Cookie").is_none()));
    sent
}

#[test]
fn the_file_goes_without_a_session() {
    let build = Build::new(b"hello world");
    let (script, session, pending) = reserved(&build);
    let saved = session.save();
    drop(session);
    // As the app does it, on a thread of its own.
    let sent = std::thread::spawn(move || send(pending)).join().unwrap();

    let mut later = Session::restore(script.clone(), &saved).unwrap();
    script.push(olympus());
    script.push(commit(200));
    assert_eq!(later.commit_upload(sent, &AtomicBool::new(false)).unwrap(), "U1");
    script.finish();
}

#[test]
fn a_sign_out_or_another_team_before_the_commit_ends_the_upload() {
    let signed_out = ("GET", "https://appstoreconnect.apple.com/olympus/v1/session".to_owned(), body(401, json!({})));
    for (answer, expected) in [(signed_out, Error::SessionExpired), (other_team(), Error::UnknownTeam)] {
        let build = Build::new(b"hello world");
        let (script, mut session, pending) = reserved(&build);
        let sent = send(pending);
        script.push(answer);
        assert_eq!(session.commit_upload(sent, &AtomicBool::new(false)).unwrap_err().error, expected);
        assert_eq!(script.finish().len(), 1);
    }
}

fn session_read(answer: Response) -> Step {
    ("GET", "https://appstoreconnect.apple.com/olympus/v1/session".to_owned(), answer)
}

fn other_account() -> Step {
    let user = json!({ "fullName": "Dev Example", "emailAddress": "second@example.com" });
    session_read(body(200, json!({ "user": user, "provider": { "providerId": TEAM, "name": "Example" } })))
}

#[test]
fn a_commit_that_never_left_gives_the_build_back() {
    let build = Build::new(b"hello world");
    let (script, mut session, pending) = reserved(&build);
    let mut sent = send(pending);
    let go = AtomicBool::new(false);
    for (answer, expected) in [
        (Err(TransportError::Unreachable), Error::Offline),
        (Err(TransportError::Interrupted), Error::Interrupted),
        (Ok(session_read(body(401, json!({})))), Error::SessionExpired),
        (Ok(other_team()), Error::UnknownTeam),
        (Ok(other_account()), Error::OtherAccount),
    ] {
        match answer {
            Ok(step) => script.push(step),
            Err(error) => script.fail(error),
        }
        let failed = session.commit_upload(sent, &go).unwrap_err();
        assert_eq!(failed.error, expected);
        sent = failed.upload.expect("the build for another try");
        assert!(script.finish().len() <= 1);
    }
    script.push(olympus());
    let failed = session.commit_upload(sent, &AtomicBool::new(true)).unwrap_err();
    assert_eq!(failed.error, Error::Cancelled);
    assert_eq!(script.finish().len(), 1);

    script.push(olympus());
    script.push(commit(200));
    assert_eq!(session.commit_upload(failed.upload.unwrap(), &go).unwrap(), "U1");
    script.finish();
}

#[test]
fn a_commit_that_may_have_left_gives_nothing_back() {
    let build = Build::new(b"hello world");
    let unconfirmed = || Error::UploadUnconfirmed { upload_id: Some("U1".to_owned()) };
    for (answer, expected) in [
        (Ok(commit(504)), unconfirmed()),
        (Err(TransportError::Interrupted), unconfirmed()),
        (Err(TransportError::Unreachable), Error::Offline),
        (Ok(commit(401)), Error::SessionExpired),
        (Ok(commit(403)), Error::CannotUpload),
    ] {
        let (script, mut session, pending) = reserved(&build);
        let sent = send(pending);
        script.push(olympus());
        match answer {
            Ok(step) => script.push(step),
            Err(error) => script.fail(error),
        }
        let failed = session.commit_upload(sent, &AtomicBool::new(false)).unwrap_err();
        assert_eq!(failed.error, expected);
        assert!(failed.upload.is_none());
        script.finish();
    }
}

#[test]
fn a_changed_file_gives_nothing_back() {
    let build = Build::new(b"hello world");
    let (script, mut session, pending) = reserved(&build);
    let sent = send(pending);
    std::fs::write(&build.file, b"hello world, again").unwrap();
    script.push(olympus());
    let failed = session.commit_upload(sent, &AtomicBool::new(false)).unwrap_err();
    assert_eq!(failed.error, Error::UnreadableBuild);
    assert!(failed.upload.is_none());
    script.finish();
}

#[test]
fn an_upload_prints_no_address() {
    let build = Build::new(b"hello world");
    let (_, _, pending) = reserved(&build);
    assert!(pending.operations[0].url.contains("sig=x"));
    let pending_text = format!("{pending:?}");
    let sent_text = format!("{:?}", send(pending));
    assert_eq!((pending_text.as_str(), sent_text.as_str()), ("PendingUpload(..)", "SentUpload(..)"));
}

#[test]
fn refuses_a_header_name_that_is_no_token() {
    for name in ["@/etc/hosts", "", "A B", "A:B", "A;", "Ä"] {
        let mut operation = operation(STORE, 0, 11);
        operation["requestHeaders"][0]["name"] = name.into();
        let (script, result, _) = upload(vec![reserve(), reserve_file(json!([operation]))]);
        assert_eq!(result.unwrap_err(), Error::ProtocolChanged { step: PART, status: None }, "{name}");
        script.finish();
    }
}

/// Opening a pipe waits for its writer, which never comes.
#[cfg(unix)]
#[test]
fn a_pipe_is_no_build() {
    let mut build = Build::new(b"x");
    build.file = build.folder.join("Pipe.ipa");
    assert!(std::process::Command::new("mkfifo").arg(&build.file).status().unwrap().success());
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let (script, mut session) = session();
        let result = upload_build(&script, &mut session, &build.new_build(), &AtomicBool::new(false), &mut |_, _| {});
        let _ = sender.send(result);
    });
    let result = receiver.recv_timeout(Duration::from_secs(5)).expect("the open waits for the pipe");
    assert_eq!(result.unwrap_err(), Error::UnreadableBuild);
}

#[test]
fn refuses_a_file_that_is_no_build() {
    let build = Build::new(b"");
    let (script, mut session) = session();
    let mut run = |file: &Path| upload_build(&script, &mut session, &NewBuild { file, ..build.new_build() }, &AtomicBool::new(false), &mut |_, _| {}).unwrap_err();
    for file in [build.file.clone(), build.folder.join("missing.pkg"), build.folder.join("App.zip")] {
        assert_eq!(run(&file), Error::UnreadableBuild);
    }
    assert!(script.finish().is_empty());
}

#[test]
fn finds_the_app_and_reads_the_state_of_a_build() {
    let (script, mut session) = session();
    let app = |id: &str, bundle_id: &str| json!({ "type": "apps", "id": id, "attributes": { "name": "App", "bundleId": bundle_id } });
    let apps = json!({ "data": [app("9", "com.example.app.beta"), app("1234", "com.example.app")] });
    script.push(olympus());
    script.push(("GET", format!("{IRIS}/apps?filter%5BbundleId%5D=com.example.app"), body(200, apps)));
    let app = session.find_app(TEAM, "com.example.app").unwrap().unwrap();
    assert_eq!(app.id, "1234");
    script.push(olympus());
    script.push(("GET", format!("{IRIS}/apps?filter%5BbundleId%5D=com.example"), body(200, json!({ "data": [] }))));
    assert_eq!(session.find_app(TEAM, "com.example").unwrap(), None);

    // The shape of spaceship/spec/connect_api/fixtures/testflight/build_uploads.json.
    let upload = |state: &str| {
        let state = json!({ "errors": [{ "code": "90022", "description": "Missing required icon file." }], "warnings": [], "infos": [], "state": state });
        json!({ "type": "buildUploads", "id": "U1", "attributes": { "cfBundleShortVersionString": "1.2.3", "cfBundleVersion": "45", "state": state, "platform": "IOS" } })
    };
    let list = format!("{IRIS}/apps/1234/buildUploads?filter%5BcfBundleShortVersionString%5D=1.2.3&filter%5BcfBundleVersion%5D=45");
    script.push(olympus());
    script.push(("GET", list, body(200, json!({ "data": [upload("COMPLETE")] }))));
    assert_eq!(session.build_uploads(&app, "1.2.3", "45").unwrap()[0].state, BuildState::Complete);
    for (state, expected) in [("FAILED", BuildState::Failed), ("PROCESSING", BuildState::Processing), ("AWAITING_UPLOAD", BuildState::AwaitingUpload), ("NEW", BuildState::Unknown)] {
        script.push(("GET", format!("{IRIS}/buildUploads/U1"), body(200, json!({ "data": upload(state) }))));
        let read = session.build_upload("U1").unwrap();
        assert_eq!((read.state, read.build.as_str()), (expected, "45"));
        assert_eq!(read.errors, [BuildIssue { code: "90022".to_owned(), description: "Missing required icon file.".to_owned() }]);
    }
    script.finish();
}
