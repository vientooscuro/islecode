//! [`Transport`] over the system's curl, as the app's updater and its Linux requests. The whole request goes to curl
//! through stdin: a command line is visible to every user of the machine, and a file would outlive a crash.

use std::io::{Read, Write};
use std::process::{Command, ExitStatus, Stdio};
use std::sync::atomic::AtomicBool;
#[cfg(unix)]
use std::sync::atomic::Ordering;
#[cfg(unix)]
use std::time::Duration;

use zeroize::Zeroizing;

use crate::{Request, Response, Transport, TransportError};

/// Windows 10 1803 and later ship curl.exe in System32.
const CURL: &str = if cfg!(windows) { "curl" } else { "/usr/bin/curl" };
const MAX_ANSWER: u64 = 64 * 1024 * 1024;
#[cfg(unix)]
const MAX_PART_ANSWER: u64 = 1024 * 1024;

/// The proxy for one URL. The default leaves curl its proxy variables.
#[derive(Clone, Default)]
pub struct Proxy {
    /// The answer of a proxy script, `PROXY host:port;DIRECT`, as the app's `resolve_proxy` gives it.
    pub pac: Option<String>,
    /// The `Proxy-Authorization` header.
    pub authorization: Option<String>,
}

pub struct CurlTransport {
    proxy: Box<dyn Fn(&str) -> Proxy + Send + Sync>,
    /// Tests talk to a local server without TLS.
    protocol: &'static str,
}

impl CurlTransport {
    /// `proxy` gets each URL.
    pub fn new(proxy: impl Fn(&str) -> Proxy + Send + Sync + 'static) -> Self {
        CurlTransport { proxy: Box::new(proxy), protocol: "=https" }
    }
}

impl Transport for CurlTransport {
    fn send(&self, request: &Request) -> Result<Response, TransportError> {
        let mut config = config(request, &(self.proxy)(&request.url), self.protocol).ok_or(TransportError::Unreachable)?;
        config.push_str("compressed\nmax-time = 60\n");
        let mut child = curl("-").stderr(Stdio::null()).spawn().map_err(|_| TransportError::Unreachable)?;
        // A curl that ended early says why in its exit code.
        let _ = child.stdin.take().expect("piped stdin").write_all(config.as_bytes());
        let mut answer = Zeroizing::new(Vec::new());
        let read = child.stdout.take().expect("piped stdout").take(MAX_ANSWER).read_to_end(&mut answer);
        if read.is_err() || answer.len() as u64 == MAX_ANSWER {
            let _ = child.kill();
        }
        let status = child.wait().map_err(|_| TransportError::Interrupted)?;
        outcome(status, &answer)
    }

    /// stdin is the part here, so the config, whose URL is signed, comes through stderr: a pipe that curl reads.
    #[cfg(unix)]
    fn send_part(&self, request: &Request, body: &mut (dyn Read + Send), length: u64, cancel: &AtomicBool) -> Result<Response, TransportError> {
        let mut config = config(request, &(self.proxy)(&request.url), self.protocol).ok_or(TransportError::Unreachable)?;
        // With the length given and no chunks curl streams stdin. A part may take long, but not stand still.
        config.push_str("http1.1\nupload-file = \"-\"\nheader = \"Transfer-Encoding:\"\nheader = \"Expect:\"\nspeed-limit = 1\nspeed-time = 60\n");
        option(&mut config, "header", &format!("Content-Length: {length}"));
        let (config_reader, mut config_writer) = std::io::pipe().map_err(|_| TransportError::Unreachable)?;
        let mut child = curl("/dev/fd/2").stderr(config_reader).spawn().map_err(|_| TransportError::Unreachable)?;
        let _ = config_writer.write_all(config.as_bytes());
        drop(config_writer);
        let mut stdin = child.stdin.take().expect("piped stdin");
        let mut stdout = child.stdout.take().expect("piped stdout");
        std::thread::scope(|scope| {
            // It ends with curl, which closes the pipe.
            scope.spawn(move || std::io::copy(body, &mut stdin));
            let answer = scope.spawn(move || {
                let mut answer = Vec::new();
                let _ = stdout.by_ref().take(MAX_PART_ANSWER).read_to_end(&mut answer);
                let _ = std::io::copy(&mut stdout, &mut std::io::sink());
                answer
            });
            let status = loop {
                match child.try_wait() {
                    Ok(Some(status)) => break status,
                    Ok(None) if !cancel.load(Ordering::Relaxed) => std::thread::sleep(Duration::from_millis(20)),
                    _ => {
                        let _ = child.kill();
                        break child.wait().map_err(|_| TransportError::Interrupted)?;
                    }
                }
            };
            outcome(status, &answer.join().unwrap_or_default())
        })
    }

    // shortcut: Windows has no /dev/fd, and the app uploads on macOS only.
    #[cfg(not(unix))]
    fn send_part(&self, _: &Request, _: &mut (dyn Read + Send), _: u64, _: &AtomicBool) -> Result<Response, TransportError> {
        Err(TransportError::Unreachable)
    }
}

fn outcome(status: ExitStatus, answer: &[u8]) -> Result<Response, TransportError> {
    match status.code() {
        Some(0) => parse(answer).ok_or(TransportError::Interrupted),
        // The name of the proxy or the host, the connection, or TLS.
        Some(5 | 6 | 7 | 35 | 60 | 97) => Err(TransportError::Unreachable),
        _ => Err(TransportError::Interrupted),
    }
}

/// `-q` comes first, or curl reads the user's ~/.curlrc, which could log or redirect the request. An environment that a
/// project sets must not choose who can read the session: a company's root belongs in the system's trust store.
fn curl(config: &str) -> Command {
    let mut command = Command::new(CURL);
    command.args(["-q", "--config", config]).stdin(Stdio::piped()).stdout(Stdio::piped());
    ["SSLKEYLOGFILE", "CURL_CA_BUNDLE", "SSL_CERT_FILE", "SSL_CERT_DIR"].iter().for_each(|name| {
        command.env_remove(name);
    });
    command
}

/// None when a value would end its line, or its header.
fn config(request: &Request, proxy: &Proxy, protocol: &str) -> Option<Zeroizing<String>> {
    let mut config = Zeroizing::new(String::with_capacity(4096 + request.body.as_ref().map_or(0, |body| body.len() * 2)));
    config.push_str("silent\ninclude\ngloboff\nsuppress-connect-headers\nconnect-timeout = 20\n");
    option(&mut config, "proto", protocol);
    if request.method == "HEAD" {
        config.push_str("head\n");
    } else {
        option(&mut config, "request", request.method);
    }
    let header_is_valid = |text: &str| !text.contains(['\r', '\n', '\0']);
    if !header_is_valid(&request.url) {
        return None;
    }
    option(&mut config, "url", &request.url);
    for (name, value) in &request.headers {
        if !header_is_valid(name) || !header_is_valid(value) {
            return None;
        }
        option(&mut config, "header", &format!("{name}: {value}"));
    }
    if let Some(pac) = &proxy.pac {
        option(&mut config, "proxy", &proxy_url(pac));
    }
    if let Some(authorization) = &proxy.authorization {
        if !header_is_valid(authorization) {
            return None;
        }
        option(&mut config, "proxy-header", &format!("Proxy-Authorization: {authorization}"));
    }
    if let Some(body) = &request.body {
        option(&mut config, "data-raw", std::str::from_utf8(body).ok().filter(|body| !body.contains('\0'))?);
    }
    Some(config)
}

fn option(config: &mut String, name: &str, value: &str) {
    config.push_str(name);
    config.push_str(" = \"");
    for character in value.chars() {
        match character {
            '\\' => config.push_str("\\\\"),
            '"' => config.push_str("\\\""),
            '\n' => config.push_str("\\n"),
            '\r' => config.push_str("\\r"),
            '\t' => config.push_str("\\t"),
            character => config.push(character),
        }
    }
    config.push_str("\"\n");
}

/// curl's proxy for the first element of a proxy script's answer: `DIRECT` is the empty one, which turns the proxy
/// variables off.
fn proxy_url(pac: &str) -> String {
    let (kind, address) = pac.split(';').next().unwrap_or_default().trim().split_once(' ').unwrap_or(("DIRECT", ""));
    let scheme = match kind {
        "PROXY" | "HTTP" => "http",
        "HTTPS" => "https",
        "SOCKS" | "SOCKS4" => "socks4",
        "SOCKS5" => "socks5h",
        _ => return String::new(),
    };
    format!("{scheme}://{}", address.trim())
}

/// The answer of `--include`: the head, after any interim one, and the body.
fn parse(mut answer: &[u8]) -> Option<Response> {
    loop {
        let end = answer.windows(4).position(|window| window == b"\r\n\r\n")?;
        let (head, body) = (&answer[..end], &answer[end + 4..]);
        let head = String::from_utf8_lossy(head);
        let mut lines = head.split("\r\n");
        let status = lines.next()?.strip_prefix("HTTP/")?.split(' ').nth(1)?.parse().ok()?;
        if (100..200).contains(&status) {
            answer = body;
            continue;
        }
        let headers = lines.filter_map(|line| line.split_once(':')).map(|(name, value)| (name.trim().to_owned(), value.trim().to_owned())).collect();
        return Some(Response { status, headers, body: Zeroizing::new(body.to_vec()) });
    }
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead, BufReader};
    use std::net::TcpListener;

    use super::*;

    fn request(url: &str) -> Request {
        Request::new("POST", url).header("Cookie", "a=\"b\"; c=\\d").json(&serde_json::json!({ "text": "@x\n\"é\"" }))
    }

    #[test]
    fn the_config_carries_the_whole_request() {
        let proxy = Proxy { pac: Some("PROXY p:8080;DIRECT".to_owned()), authorization: Some("Basic x".to_owned()) };
        let config = config(&request("https://idmsa.apple.com/x?a[b]=1"), &proxy, "=https").unwrap();
        for line in [
            "proto = \"=https\"",
            "request = \"POST\"",
            "url = \"https://idmsa.apple.com/x?a[b]=1\"",
            "header = \"Cookie: a=\\\"b\\\"; c=\\\\d\"",
            "proxy = \"http://p:8080\"",
            "proxy-header = \"Proxy-Authorization: Basic x\"",
            "globoff",
        ] {
            assert!(config.lines().any(|found| found == line), "{line}");
        }
        assert!(!config.contains("location"));
    }

    #[test]
    fn the_environment_adds_no_root_and_no_key_log() {
        let command = curl("-");
        assert_eq!(command.get_args().next().unwrap(), "-q");
        for name in ["SSLKEYLOGFILE", "CURL_CA_BUNDLE", "SSL_CERT_FILE", "SSL_CERT_DIR"] {
            assert!(command.get_envs().any(|variable| variable == (name.as_ref(), None)), "{name}");
        }
    }

    #[test]
    fn a_line_break_ends_no_header() {
        let request = request("https://idmsa.apple.com/").header("scnt", "a\r\nurl = \"https://example.com\"");
        assert!(config(&request, &Proxy::default(), "=https").is_none());
    }

    #[test]
    fn reads_the_proxies_of_a_script() {
        for (pac, url) in [("DIRECT", ""), ("PROXY a:1;DIRECT", "http://a:1"), ("SOCKS5 s:1", "socks5h://s:1"), ("SOCKS s:1", "socks4://s:1"), ("", "")] {
            assert_eq!(proxy_url(pac), url);
        }
    }

    #[test]
    fn skips_an_interim_answer() {
        let answer = parse(b"HTTP/1.1 100 Continue\r\n\r\nHTTP/2 302 \r\nlocation: https://a/\r\nset-cookie: a=1\r\nset-cookie: b=2\r\n\r\nbody\r\n\r\n").unwrap();
        assert_eq!((answer.status, answer.header("Location"), &answer.body[..]), (302, Some("https://a/"), &b"body\r\n\r\n"[..]));
        assert_eq!(answer.headers.len(), 3);
        assert!(parse(b"").is_none());
    }

    /// The system's curl reads the config as it was meant, and keeps a redirect as the answer.
    #[test]
    fn curl_sends_the_request_and_follows_no_redirect() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/x", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream);
            let head = read_head(&mut reader);
            let length = head.lines().find_map(|line| line.strip_prefix("Content-Length: ")).unwrap().parse().unwrap();
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            reader.get_mut().write_all(b"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:1/\r\nContent-Length: 2\r\n\r\nok").unwrap();
            (head, body)
        });
        let transport = local("=http");
        let request = request(&url);
        let answer = transport.send(&request).unwrap();
        assert_eq!((answer.status, &answer.body[..]), (302, &b"ok"[..]));
        let (head, body) = server.join().unwrap();
        assert!(head.starts_with("POST /x HTTP/1.1\r\n") && head.contains("Cookie: a=\"b\"; c=\\d\r\n"), "{head}");
        assert_eq!(body, request.body.unwrap()[..]);

        assert_eq!(transport.send(&Request::new("GET", url)).unwrap_err(), TransportError::Unreachable);
        let https = CurlTransport::new(|_| Proxy::default());
        assert!(https.send(&Request::new("GET", "http://127.0.0.1:1/")).is_err());
    }

    fn read_head(reader: &mut impl BufRead) -> String {
        let mut head = String::new();
        while !head.ends_with("\r\n\r\n") {
            reader.read_line(&mut head).unwrap();
        }
        head
    }

    fn local(protocol: &'static str) -> CurlTransport {
        CurlTransport { proxy: Box::new(|_| Proxy { pac: Some("DIRECT".to_owned()), authorization: None }), protocol }
    }

    #[cfg(unix)]
    #[test]
    fn curl_streams_a_part_with_its_length() {
        const LENGTH: usize = 3_000_000;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/part?sig=1", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let mut reader = BufReader::new(listener.accept().unwrap().0);
            let head = read_head(&mut reader);
            let mut body = vec![0; LENGTH];
            reader.read_exact(&mut body).unwrap();
            reader.get_mut().write_all(b"HTTP/1.1 200 OK\r\nETag: \"x\"\r\nContent-Length: 0\r\n\r\n").unwrap();
            (head, body)
        });
        let sent: Vec<u8> = (0..LENGTH).map(|index| (index % 251) as u8).collect();
        let request = Request::new("PUT", url).header("Content-Type", "application/octet-stream");
        let answer = local("=http").send_part(&request, &mut &sent[..], LENGTH as u64, &AtomicBool::new(false)).unwrap();
        assert_eq!((answer.status, answer.header("etag")), (200, Some("\"x\"")));
        let (head, body) = server.join().unwrap();
        assert!(head.starts_with("PUT /part?sig=1 HTTP/1.1\r\n") && head.contains(&format!("Content-Length: {LENGTH}\r\n")), "{head}");
        assert!(!head.contains("Transfer-Encoding") && !head.contains("Expect"), "{head}");
        assert!(body == sent);
    }

    #[cfg(unix)]
    #[test]
    fn a_cancel_ends_a_part_that_stands_still() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let request = Request::new("PUT", format!("http://{}/", listener.local_addr().unwrap()));
        let cancel = AtomicBool::new(false);
        let started = std::time::Instant::now();
        std::thread::scope(|scope| {
            scope.spawn(|| {
                std::thread::sleep(Duration::from_millis(200));
                cancel.store(true, Ordering::Relaxed);
            });
            // Nobody reads the socket, so the part fills its buffers and stops.
            let answer = local("=http").send_part(&request, &mut std::io::repeat(0).take(1 << 30), 1 << 30, &cancel);
            assert_eq!(answer.unwrap_err(), TransportError::Interrupted);
        });
        assert!(started.elapsed() < Duration::from_secs(10));
    }
}
