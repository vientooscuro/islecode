//! Uploads a build with the web session: `buildUploads` and `buildUploadFiles`, as Apple documents them for the App Store
//! Connect API, over the `iris/v1` that App Store Connect's own pages use. No open source writes these two with a web
//! session, so Apple may refuse it: [`Error::UploadNotAvailable`].
//!
//! An upload has three steps, so that the long one leaves the session free: [`Session::reserve_upload`],
//! [`PendingUpload::send`] and [`Session::commit_upload`]. Each takes what the step before gave and uses it up, so nothing
//! is committed twice or before all of it was sent.

use std::fmt;
use std::fs::{File, Metadata};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime};

use md5::{Digest, Md5};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::client::encode;
use crate::portal::plain;
use crate::session::connect_request;
use crate::transport::split_https_url;
use crate::{Error, Request, Response, Result, Session, Transport};

const APPS: &str = "app list";
const RESERVE: &str = "build upload";
const FILE: &str = "build file";
const PART: &str = "build file part";
const COMMIT: &str = "build file commit";
const STATE: &str = "build state";

/// How often one part is sent. Until the commit a repeated part changes nothing.
const PART_ATTEMPTS: u32 = 4;

/// An app record of App Store Connect.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct App {
    pub id: String,
    pub name: String,
    pub bundle_id: String,
    /// The team of the app, which is checked again before an upload.
    pub team_id: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BuildPlatform {
    Ios,
    MacOs,
    TvOs,
    VisionOs,
}

impl BuildPlatform {
    fn name(self) -> &'static str {
        match self {
            BuildPlatform::Ios => "IOS",
            BuildPlatform::MacOs => "MAC_OS",
            BuildPlatform::TvOs => "TV_OS",
            BuildPlatform::VisionOs => "VISION_OS",
        }
    }
}

pub struct NewBuild<'a> {
    pub app: &'a App,
    pub platform: BuildPlatform,
    /// `CFBundleShortVersionString`
    pub version: &'a str,
    /// `CFBundleVersion`
    pub build: &'a str,
    /// An `.ipa` or a `.pkg`.
    pub file: &'a Path,
}

/// A build that Apple expects. It holds signed addresses and no cookie, and it can wait on any thread.
pub struct PendingUpload {
    reserved: Reserved,
    /// In the order of the file, which they cover without a gap.
    operations: Vec<Operation>,
}

/// A build that Apple has whole, and does not use before [`Session::commit_upload`].
pub struct SentUpload {
    reserved: Reserved,
    /// MD5 in uppercase.
    checksum: String,
}

/// Why a commit failed.
#[derive(Debug)]
pub struct CommitError {
    pub error: Error,
    /// The build for another try, when nothing was asked of Apple yet. None once the request may have left, and for a
    /// file that changed.
    pub upload: Option<SentUpload>,
}

impl fmt::Display for CommitError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.error.fmt(f)
    }
}

impl std::error::Error for CommitError {}

struct Reserved {
    upload_id: String,
    file_id: String,
    team_id: i64,
    /// The account that reserved it.
    email: String,
    path: PathBuf,
    file: File,
    stamp: Stamp,
}

/// The upload of one build and what Apple made of it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BuildUpload {
    pub id: String,
    pub version: String,
    pub build: String,
    pub state: BuildState,
    pub errors: Vec<BuildIssue>,
    pub warnings: Vec<BuildIssue>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BuildState {
    AwaitingUpload,
    Processing,
    Complete,
    Failed,
    /// A state that Apple's documentation did not have.
    Unknown,
}

/// Apple's code and words, as `90022` and "Missing required icon file".
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BuildIssue {
    pub code: String,
    pub description: String,
}

#[derive(Deserialize)]
struct Document<T> {
    data: T,
}

#[derive(Deserialize)]
struct Resource<A> {
    id: String,
    attributes: A,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AppAttributes {
    #[serde(default)]
    name: String,
    bundle_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadAttributes {
    #[serde(default)]
    cf_bundle_short_version_string: Option<String>,
    #[serde(default)]
    cf_bundle_version: Option<String>,
    #[serde(default)]
    state: Option<StateAnswer>,
}

#[derive(Deserialize)]
struct StateAnswer {
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    errors: Option<Vec<IssueAnswer>>,
    #[serde(default)]
    warnings: Option<Vec<IssueAnswer>>,
}

#[derive(Deserialize)]
struct IssueAnswer {
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    description: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileAttributes {
    upload_operations: Vec<Operation>,
}

/// `DeliveryFileUploadOperation`
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Operation {
    method: String,
    url: String,
    offset: u64,
    length: u64,
    #[serde(default)]
    request_headers: Vec<Header>,
}

#[derive(Deserialize)]
struct Header {
    name: String,
    value: String,
}

impl Resource<UploadAttributes> {
    fn read(self) -> BuildUpload {
        let issues = |list: Option<Vec<IssueAnswer>>| {
            let read = |issue: IssueAnswer| BuildIssue { code: issue.code.unwrap_or_default(), description: plain(&issue.description.unwrap_or_default()) };
            list.unwrap_or_default().into_iter().map(read).collect()
        };
        let state = self.attributes.state;
        let (state, errors, warnings) = state.map_or((None, None, None), |state| (state.state, state.errors, state.warnings));
        BuildUpload {
            id: self.id,
            version: self.attributes.cf_bundle_short_version_string.unwrap_or_default(),
            build: self.attributes.cf_bundle_version.unwrap_or_default(),
            state: match state.as_deref() {
                Some("AWAITING_UPLOAD") => BuildState::AwaitingUpload,
                Some("PROCESSING") => BuildState::Processing,
                Some("COMPLETE") => BuildState::Complete,
                Some("FAILED") => BuildState::Failed,
                _ => BuildState::Unknown,
            },
            errors: issues(errors),
            warnings: issues(warnings),
        }
    }
}

impl Session {
    /// The app with this bundle id in the team, which has to be the selected one. None when App Store Connect has no
    /// record of it.
    pub fn find_app(&mut self, team_id: i64, bundle_id: &str) -> Result<Option<App>> {
        self.confirm_team(team_id)?;
        let path = format!("/iris/v1/apps?{}={}", encode("filter[bundleId]"), encode(bundle_id));
        let apps: Vec<Resource<AppAttributes>> = self.upload_request(APPS, connect_request("GET", &path))?;
        // The filter also gives longer bundle ids.
        let app = apps.into_iter().find(|app| app.attributes.bundle_id == bundle_id);
        Ok(app.map(|app| App { id: app.id, name: app.attributes.name, bundle_id: app.attributes.bundle_id, team_id }))
    }

    /// The uploads of one build number, to see that a build is there already.
    pub fn build_uploads(&mut self, app: &App, version: &str, build: &str) -> Result<Vec<BuildUpload>> {
        self.confirm_team(app.team_id)?;
        let filter = |name: &str, value: &str| format!("{}={}", encode(&format!("filter[{name}]")), encode(value));
        let filters = format!("{}&{}", filter("cfBundleShortVersionString", version), filter("cfBundleVersion", build));
        let path = format!("/iris/v1/apps/{}/buildUploads?{filters}", encode(&app.id));
        let uploads: Vec<Resource<UploadAttributes>> = self.upload_request(STATE, connect_request("GET", &path))?;
        Ok(uploads.into_iter().map(Resource::read).collect())
    }

    /// The state of an upload. Apple works on a build for minutes after its upload.
    pub fn build_upload(&mut self, id: &str) -> Result<BuildUpload> {
        let path = format!("/iris/v1/buildUploads/{}", encode(id));
        let upload: Resource<UploadAttributes> = self.upload_request(STATE, connect_request("GET", &path))?;
        Ok(upload.read())
    }

    /// Reserves the build in its team, which has to be the selected one. After a cancel, or without a commit, Apple keeps
    /// the reservation without a build.
    pub fn reserve_upload(&mut self, new: &NewBuild, cancel: &AtomicBool) -> Result<PendingUpload> {
        let kind = match new.file.extension().and_then(|extension| extension.to_str()) {
            Some("ipa") => "com.apple.ipa",
            Some("pkg") => "com.apple.pkg",
            _ => return Err(Error::UnreadableBuild),
        };
        let name = new.file.file_name().and_then(|name| name.to_str()).ok_or(Error::UnreadableBuild)?;
        // Before the open, which would wait for the writer of a pipe.
        Stamp::read(std::fs::metadata(new.file))?;
        let file = File::open(new.file).map_err(|_| Error::UnreadableBuild)?;
        let stamp = Stamp::read(file.metadata())?;
        cancelled(cancel)?;
        let team_id = new.app.team_id;
        self.confirm_team(team_id)?;

        let attributes = json!({ "cfBundleShortVersionString": new.version, "cfBundleVersion": new.build, "platform": new.platform.name() });
        let app = json!({ "app": { "data": { "type": "apps", "id": new.app.id } } });
        let body = json!({ "data": { "type": "buildUploads", "attributes": attributes, "relationships": app } });
        let upload: Resource<Value> =
            self.upload_request(RESERVE, connect_request("POST", "/iris/v1/buildUploads").json(&body)).map_err(|error| unconfirmed(error, None))?;
        cancelled(cancel)?;

        let attributes = json!({ "assetType": "ASSET", "fileName": name, "fileSize": stamp.length, "uti": kind });
        let parent = json!({ "buildUpload": { "data": { "type": "buildUploads", "id": upload.id } } });
        let body = json!({ "data": { "type": "buildUploadFiles", "attributes": attributes, "relationships": parent } });
        let reserved: Resource<FileAttributes> = self.upload_request(FILE, connect_request("POST", "/iris/v1/buildUploadFiles").json(&body))?;
        let operations = checked(reserved.attributes.upload_operations, stamp.length)?;
        Ok(PendingUpload { reserved: Reserved { upload_id: upload.id, file_id: reserved.id, team_id, email: self.account().email.clone(), path: new.file.to_owned(), file, stamp }, operations })
    }

    /// Hands the sent build over, and gives back the id for [`Self::build_upload`]. It stays out of App Store Connect when
    /// the session is on another team or account by now, the file changed since the reservation, or `cancel` is set.
    pub fn commit_upload(&mut self, sent: SentUpload, cancel: &AtomicBool) -> std::result::Result<String, CommitError> {
        match self.may_commit(&sent, cancel) {
            Ok(()) => self.commit(sent).map_err(|error| CommitError { error, upload: None }),
            Err(error) => {
                let upload = (error != Error::UnreadableBuild).then_some(sent);
                Err(CommitError { error, upload })
            }
        }
    }

    fn may_commit(&mut self, sent: &SentUpload, cancel: &AtomicBool) -> Result<()> {
        let reserved = &sent.reserved;
        self.confirm_team(reserved.team_id)?;
        if !self.account().email.eq_ignore_ascii_case(&reserved.email) {
            return Err(Error::OtherAccount);
        }
        // The checksum is of the bytes as they went, so it would also fit a mix of an old and a new file.
        if Stamp::read(reserved.file.metadata())? != reserved.stamp || Stamp::read(std::fs::metadata(&reserved.path))? != reserved.stamp {
            return Err(Error::UnreadableBuild);
        }
        cancelled(cancel)
    }

    fn commit(&mut self, sent: SentUpload) -> Result<String> {
        let SentUpload { reserved, checksum } = sent;
        let checksums = json!({ "file": { "hash": checksum, "algorithm": "MD5" } });
        let attributes = json!({ "uploaded": true, "sourceFileChecksums": checksums });
        let body = json!({ "data": { "type": "buildUploadFiles", "id": reserved.file_id, "attributes": attributes } });
        let path = format!("/iris/v1/buildUploadFiles/{}", encode(&reserved.file_id));
        self.upload_request::<Value>(COMMIT, connect_request("PATCH", &path).json(&body)).map_err(|error| unconfirmed(error, Some(&reserved.upload_id)))?;
        Ok(reserved.upload_id)
    }

    fn upload_request<T: DeserializeOwned>(&mut self, step: &'static str, request: Request) -> Result<T> {
        let writes = request.method != "GET";
        let answer = self.client.send(step, request)?;
        if !answer.is_success() {
            return Err(refusal(&answer, step, writes));
        }
        answer.json(step).map(|document: Document<T>| document.data)
    }
}

impl PendingUpload {
    /// Sends the file, without a session. `progress` gets the sent and all bytes, on this thread. A set `cancel` stops
    /// within a moment.
    pub fn send(self, transport: &dyn Transport, cancel: &AtomicBool, progress: &mut dyn FnMut(u64, u64)) -> Result<SentUpload> {
        let PendingUpload { mut reserved, operations } = self;
        let size = reserved.stamp.length;
        let mut checksum = Md5::new();
        progress(0, size);
        for operation in operations {
            let mut request = Request::new("PUT", operation.url);
            request.headers = operation.request_headers.into_iter().map(|header| (header.name, header.value)).collect();
            checksum = send_part(transport, &mut reserved.file, &request, operation.offset, operation.length, &checksum, cancel)?;
            progress(operation.offset + operation.length, size);
        }
        let checksum = checksum.finalize().iter().map(|byte| format!("{byte:02X}")).collect();
        Ok(SentUpload { reserved, checksum })
    }
}

/// The addresses are signed: who has one can write the build.
impl fmt::Debug for PendingUpload {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("PendingUpload(..)")
    }
}

impl fmt::Debug for SentUpload {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SentUpload(..)")
    }
}

/// What tells one file, and one state of it, from another.
#[derive(PartialEq)]
struct Stamp {
    length: u64,
    modified: Option<SystemTime>,
    /// Device and inode.
    file: (u64, u64),
    /// When anything of it changed last, which no program can set back as it can `modified`.
    changed: (i64, i64),
}

impl Stamp {
    fn read(metadata: std::io::Result<Metadata>) -> Result<Self> {
        let metadata = metadata.ok().filter(|metadata| metadata.is_file() && metadata.len() > 0).ok_or(Error::UnreadableBuild)?;
        #[cfg(unix)]
        let (file, changed) = {
            use std::os::unix::fs::MetadataExt;
            ((metadata.dev(), metadata.ino()), (metadata.ctime(), metadata.ctime_nsec()))
        };
        #[cfg(not(unix))]
        let (file, changed) = ((0, 0), (0, 0));
        Ok(Stamp { length: metadata.len(), modified: metadata.modified().ok(), file, changed })
    }
}

/// Apple may have done what it did not confirm, and a second try could make a second build.
fn unconfirmed(error: Error, upload_id: Option<&str>) -> Error {
    match error {
        Error::Interrupted | Error::ServiceUnavailable { .. } | Error::ProtocolChanged { status: Some(200..300), .. } => {
            Error::UploadUnconfirmed { upload_id: upload_id.map(str::to_owned) }
        }
        error => error,
    }
}

fn refusal(answer: &Response, step: &'static str, writes: bool) -> Error {
    #[derive(Default, Deserialize)]
    struct Body {
        errors: Vec<Issue>,
    }
    #[derive(Deserialize)]
    #[serde(default)]
    #[derive(Default)]
    struct Issue {
        code: String,
        title: String,
        detail: String,
    }
    let errors = serde_json::from_slice::<Body>(&answer.body).unwrap_or_default().errors;
    let any = |test: &dyn Fn(&Issue) -> bool| errors.iter().any(test);
    // "The resource 'buildUploads' does not allow 'CREATE'. Allowed operation is: GET_INSTANCE", or an unknown path.
    let no_method = any(&|error| error.detail.contains("does not allow '") || error.code.starts_with("PATH_ERROR") || error.code.starts_with("METHOD_NOT_ALLOWED"));
    match answer.status {
        401 => Error::SessionExpired,
        403 if any(&|error| error.code.contains("REQUIRED_AGREEMENTS")) => Error::TermsToAccept,
        403..=405 if writes && (no_method || answer.status == 405) => Error::UploadNotAvailable,
        // Without a word about the app the address itself is unknown.
        404 if writes && errors.is_empty() => Error::UploadNotAvailable,
        403 => Error::CannotUpload,
        400 | 404 | 409 | 422 if !errors.is_empty() => {
            let words = errors.iter().map(|error| if error.detail.is_empty() { error.title.as_str() } else { &error.detail });
            Error::UploadRefused { message: plain(&words.collect::<Vec<_>>().join(" ")) }
        }
        _ => answer.unexpected(step),
    }
}

/// The parts in the order of the file, when they go to Apple and cover all of it once.
fn checked(mut operations: Vec<Operation>, size: u64) -> Result<Vec<Operation>> {
    let strange = || Error::ProtocolChanged { step: PART, status: None };
    operations.sort_by_key(|operation| operation.offset);
    let mut end = 0u64;
    for operation in &operations {
        let host = split_https_url(&operation.url).map(|(host, _)| host).ok_or_else(strange)?;
        // curl would take `@file` for a file with headers.
        if !operation.request_headers.iter().all(|header| is_token(&header.name)) {
            return Err(strange());
        }
        if operation.method != "PUT" || operation.offset != end || operation.length == 0 || !host.ends_with(".apple.com") {
            return Err(strange());
        }
        end = end.checked_add(operation.length).ok_or_else(strange)?;
    }
    if end == size { Ok(operations) } else { Err(strange()) }
}

/// RFC 9110, the name of a header.
fn is_token(name: &str) -> bool {
    !name.is_empty() && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&byte))
}

fn send_part(transport: &dyn Transport, file: &mut File, request: &Request, offset: u64, length: u64, checksum: &Md5, cancel: &AtomicBool) -> Result<Md5> {
    let mut last = Error::Interrupted;
    for attempt in 0..PART_ATTEMPTS {
        if attempt > 0 {
            wait(cancel, attempt)?;
        }
        cancelled(cancel)?;
        file.seek(SeekFrom::Start(offset)).map_err(|_| Error::UnreadableBuild)?;
        let mut part = Part { file: &mut *file, left: length, checksum: checksum.clone(), failed: false };
        let answer = transport.send_part(request, &mut part, length, cancel);
        cancelled(cancel)?;
        // The file changed under the upload.
        if part.failed {
            return Err(Error::UnreadableBuild);
        }
        last = match answer {
            Ok(answer) if answer.is_success() && part.left == 0 => return Ok(part.checksum),
            Ok(answer) if matches!(answer.status, 408 | 429 | 500..) => answer.unexpected(PART),
            Ok(answer) => return Err(answer.unexpected(PART)),
            Err(crate::TransportError::Unreachable) => Error::Offline,
            Err(crate::TransportError::Interrupted) => Error::Interrupted,
        };
    }
    Err(last)
}

/// One part of the file, with the checksum of all bytes up to where it was read.
struct Part<'a> {
    file: &'a mut File,
    left: u64,
    checksum: Md5,
    failed: bool,
}

impl Read for Part<'_> {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        let length = buffer.len().min(usize::try_from(self.left).unwrap_or(usize::MAX));
        if length == 0 {
            return Ok(0);
        }
        let read = self.file.read(&mut buffer[..length]).inspect_err(|_| self.failed = true)?;
        self.failed |= read == 0;
        self.checksum.update(&buffer[..read]);
        self.left -= read as u64;
        Ok(read)
    }
}

fn cancelled(cancel: &AtomicBool) -> Result<()> {
    if cancel.load(Ordering::Relaxed) { Err(Error::Cancelled) } else { Ok(()) }
}

fn wait(cancel: &AtomicBool, attempt: u32) -> Result<()> {
    let tenths = if cfg!(test) { 0 } else { 10 << attempt };
    for _ in 0..tenths {
        cancelled(cancel)?;
        std::thread::sleep(Duration::from_millis(100));
    }
    Ok(())
}

#[cfg(test)]
mod tests;
