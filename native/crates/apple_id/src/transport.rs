use std::fmt;
use std::io::Read;
use std::sync::atomic::AtomicBool;

use zeroize::Zeroizing;

/// One HTTPS exchange, without following a redirect. The app uses [`crate::CurlTransport`], tests a script.
pub trait Transport: Send + Sync {
    fn send(&self, request: &Request) -> Result<Response, TransportError>;

    /// Sends `length` bytes of `body`, without holding them in memory, and ends early once `cancel` is set.
    fn send_part(&self, request: &Request, body: &mut (dyn Read + Send), length: u64, cancel: &AtomicBool) -> Result<Response, TransportError>;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TransportError {
    /// The request did not leave.
    Unreachable,
    /// The connection broke, or timed out, after the request may have left.
    Interrupted,
}

pub struct Request {
    pub method: &'static str,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<Zeroizing<Vec<u8>>>,
}

impl Request {
    pub(crate) fn new(method: &'static str, url: impl Into<String>) -> Self {
        Request { method, url: url.into(), headers: Vec::new(), body: None }
    }

    pub(crate) fn header(mut self, name: &str, value: impl Into<String>) -> Self {
        self.headers.push((name.to_owned(), value.into()));
        self
    }

    pub(crate) fn json(self, body: &serde_json::Value) -> Self {
        let mut request = self.header("Content-Type", "application/json");
        request.body = Some(Zeroizing::new(body.to_string().into_bytes()));
        request
    }
}

/// The method and the URL without its query: headers and body hold cookies, proofs and codes.
impl fmt::Debug for Request {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Request({} {})", self.method, self.url.split('?').next().unwrap_or_default())
    }
}

pub struct Response {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Zeroizing<Vec<u8>>,
}

impl Response {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(header, _)| header.eq_ignore_ascii_case(name)).map(|(_, value)| value.as_str())
    }

    pub(crate) fn is_success(&self) -> bool {
        (200..300).contains(&self.status)
    }
}

impl fmt::Debug for Response {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Response({})", self.status)
    }
}

/// The host and the path of an `https` URL without user, port or fragment.
pub(crate) fn split_https_url(url: &str) -> Option<(&str, &str)> {
    let rest = url.strip_prefix("https://")?;
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let (host, rest) = rest.split_at(end);
    let path = rest.split(['?', '#']).next().unwrap_or_default();
    let valid = !host.is_empty() && host.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'.' | b'-'));
    valid.then_some((host, if path.is_empty() { "/" } else { path }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_only_a_plain_https_url() {
        assert_eq!(split_https_url("https://idmsa.apple.com/a/b?c=/d"), Some(("idmsa.apple.com", "/a/b")));
        assert_eq!(split_https_url("https://idmsa.apple.com"), Some(("idmsa.apple.com", "/")));
        for url in ["http://idmsa.apple.com/", "https://user@idmsa.apple.com/", "https://idmsa.apple.com:444/", "https:///x", "https://idmsa.apple.com\\@example.com/"] {
            assert_eq!(split_https_url(url), None, "{url}");
        }
    }

    #[test]
    fn debug_shows_no_query_header_or_body() {
        let request = Request::new("POST", "https://idmsa.apple.com/a?key=secret").header("Cookie", "secret").json(&serde_json::json!("secret"));
        let response = Response { status: 200, headers: vec![("Set-Cookie".to_owned(), "secret".to_owned())], body: Zeroizing::new(b"secret".to_vec()) };
        assert!(!format!("{request:?} {response:?}").contains("secret"));
    }
}
