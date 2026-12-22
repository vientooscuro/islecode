use std::sync::Arc;

use serde::de::DeserializeOwned;
use time::OffsetDateTime;

use crate::cookies::CookieJar;
use crate::transport::split_https_url;
use crate::{Error, Request, Response, Result, Transport, TransportError};

pub(crate) const AUTH: &str = "https://idmsa.apple.com/appleauth/auth";
pub(crate) const CONNECT: &str = "https://appstoreconnect.apple.com";

/// The only hosts that get a request, and so a cookie.
const HOSTS: [&str; 3] = ["idmsa.apple.com", "appstoreconnect.apple.com", "developer.apple.com"];

/// The transport with the session's cookies. It follows no redirect.
pub(crate) struct Client {
    pub(crate) transport: Arc<dyn Transport>,
    pub(crate) cookies: CookieJar,
}

impl Client {
    pub(crate) fn new(transport: Arc<dyn Transport>, cookies: CookieJar) -> Self {
        Client { transport, cookies }
    }

    /// Sends the request and gives back any answer, whatever its status.
    pub(crate) fn send(&mut self, step: &'static str, request: Request) -> Result<Response> {
        let (host, path) = split_https_url(&request.url).filter(|(host, _)| HOSTS.contains(host)).ok_or(Error::ProtocolChanged { step, status: None })?;
        let (host, path) = (host.to_owned(), path.to_owned());
        let request = match self.cookies.header(&host, &path, now()) {
            Some(cookies) => request.header("Cookie", cookies),
            None => request,
        };
        let response = self.send_without_cookies(request)?;
        for (name, value) in &response.headers {
            if name.eq_ignore_ascii_case("set-cookie") {
                self.cookies.store(&host, &path, value, now());
            }
        }
        Ok(response)
    }

    pub(crate) fn send_without_cookies(&self, request: Request) -> Result<Response> {
        self.transport.send(&request.header("User-Agent", "IsleCode")).map_err(|error| match error {
            TransportError::Unreachable => Error::Offline,
            TransportError::Interrupted => Error::Interrupted,
        })
    }
}

impl Response {
    pub(crate) fn json<T: DeserializeOwned>(&self, step: &'static str) -> Result<T> {
        serde_json::from_slice(&self.body).map_err(|_| Error::ProtocolChanged { step, status: Some(self.status) })
    }

    /// What an answer means that the step has no meaning for.
    pub(crate) fn unexpected(&self, step: &'static str) -> Error {
        match self.status {
            429 => Error::RateLimited,
            status @ 500.. => Error::ServiceUnavailable { step, status },
            status => Error::ProtocolChanged { step, status: Some(status) },
        }
    }
}

pub(crate) fn now() -> i64 {
    OffsetDateTime::now_utc().unix_timestamp()
}

/// `text` as one component of a URL or a form.
pub(crate) fn encode(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}
