//! request.rs `send` through curl. Without a session proxy curl takes the proxy variables (`https_proxy`,
//! `no_proxy`), which is where Chromium on Linux reads the system proxy outside GNOME and KDE.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};

use anyhow::{Context, bail};

use super::{Request, Response, SessionProxy};

/// Set to `false` once the system curl rejects `--compressed` (for example Windows 10's curl built without libz), so
/// later requests omit the flag without paying a second spawn.
static SUPPORTS_COMPRESSED: AtomicBool = AtomicBool::new(true);

/// proxy-agent asks only when neither `http.proxy` nor the proxy variables name a proxy, the sources of the session
/// proxy and of Chromium's Linux system proxy outside GNOME and KDE.
#[cfg(target_os = "linux")]
pub(super) fn resolve_proxy_with(_url: &str, _proxy: Option<&SessionProxy>) -> Option<String> {
    Some("DIRECT".to_owned())
}

// shortcut: no GSS-API binding on Linux, so proxies that need Kerberos fail; link libgssapi_krb5 as macos.rs links GSS.
#[cfg(target_os = "linux")]
pub(super) fn lookup_kerberos_authorization(_spn: &str) -> anyhow::Result<String> {
    bail!("Kerberos is not available on Linux")
}

pub(super) fn send(options: &Request, proxy: Option<&SessionProxy>, proxy_authorization: Option<&str>) -> anyhow::Result<Response> {
    let config = header_config(options.headers, proxy_authorization)?;
    // stdin carries one thing: the headers, which may hold a token and so never touch the disk, else the body.
    let body_file = options.body.filter(|_| config.is_some()).map(BodyFile::write).transpose()?;
    let input = config.as_deref().map(str::as_bytes).or(options.body);
    let run = |compressed| run_curl(options, proxy, config.is_some(), body_file.as_ref().map(|body| body.0.as_path()), input, compressed);
    let compressed = SUPPORTS_COMPRESSED.load(Ordering::Relaxed);
    let mut output = run(compressed)?;
    if compressed && is_unsupported_compressed(output.status.code(), &output.stderr) {
        SUPPORTS_COMPRESSED.store(false, Ordering::Relaxed);
        output = run(false)?;
    }
    drop(body_file);
    if !output.status.success() {
        bail!("{}", String::from_utf8_lossy(&output.stderr).trim());
    }
    let mut body = output.stdout;
    let status = body.split_off(body.len().saturating_sub(3));
    let status = std::str::from_utf8(&status).ok().and_then(|status| status.parse().ok()).context("curl gave no status")?;
    Ok(Response { status, body })
}

fn run_curl(options: &Request, proxy: Option<&SessionProxy>, config_on_stdin: bool, body_file: Option<&Path>, input: Option<&[u8]>, compressed: bool) -> anyhow::Result<Output> {
    let mut curl = command(options, proxy, config_on_stdin, body_file, compressed);
    curl.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let (child, _job) = crate::BackgroundJob::spawn_leaf(&mut curl).context("curl")?;
    finish_curl(child, input, compressed).context("curl")
}

fn finish_curl(mut child: std::process::Child, body: Option<&[u8]>, compressed: bool) -> std::io::Result<Output> {
    let mut stdin = child.stdin.take().expect("piped stdin");
    // curl can reject --compressed before reading @-. A large POST then fills the pipe and the write fails.
    let write = body.map_or(Ok(()), |body| stdin.write_all(body));
    drop(stdin);
    let output = child.wait_with_output();
    if !compressed || !output.as_ref().is_ok_and(|out| is_unsupported_compressed(out.status.code(), &out.stderr)) {
        write?;
    }
    output
}

/// Exit code 2 is curl's `CURLE_FAILED_INIT`, emitted when an option is not compiled into libcurl
/// (`curl: option --compressed: the installed libcurl version doesn't support this`).
fn is_unsupported_compressed(code: Option<i32>, stderr: &[u8]) -> bool {
    code == Some(2) && String::from_utf8_lossy(stderr).contains("option --compressed:")
}

/// curl's command line. With `config_on_stdin` the headers come from there: a command line is visible to every user of
/// the machine, and a header may carry a token. The body is then in `body_file`, else on stdin.
fn command(options: &Request, proxy: Option<&SessionProxy>, config_on_stdin: bool, body_file: Option<&Path>, compressed: bool) -> Command {
    let mut curl = crate::background_command("curl");
    // NSURLSession's timeout is an idle timeout: give up when no byte arrived for that long.
    let idle = options.timeout.as_secs().max(1).to_string();
    curl.args(["--silent", "--show-error"]);
    if compressed {
        curl.arg("--compressed");
    }
    curl.args(["--connect-timeout", &idle, "--speed-limit", "1", "--speed-time", &idle]);
    if options.follow_redirects {
        // requestService.ts follows a redirect over http or https only; an https request never drops to http.
        curl.args(["--location", "--proto-redir", if options.url.starts_with("https://") { "=https" } else { "=http,https" }]);
    }
    curl.args(["--request", options.method, "--write-out", "%{http_code}"]);
    if config_on_stdin {
        curl.args(["--config", "-"]);
    }
    if let Some(proxy) = proxy {
        let (scheme, address) = proxy.rules.split_once("://").unwrap_or(("http", &proxy.rules));
        // Chromium's `socks` is SOCKS4.
        let scheme = if scheme == "socks" { "socks4" } else { scheme };
        curl.arg("--proxy").arg(if address.is_empty() { String::new() } else { format!("{scheme}://{address}") });
        curl.arg("--noproxy").arg(no_proxy(&proxy.bypass_rules, options.url));
    }
    if let Some(body) = body_file {
        // A relative ASCII name: a curl.exe built without Unicode reads arguments in the ANSI code page, which may not
        // spell a non-ASCII %TEMP%.
        curl.current_dir(body.parent().expect("the body file is in a folder"));
        curl.arg("--data-binary").arg(format!("@{}", body.file_name().expect("the body file has a name").to_string_lossy()));
    } else if options.body.is_some() {
        curl.args(["--data-binary", "@-"]);
    }
    curl.arg("--url").arg(options.url);
    curl
}

/// curl's config with the request's headers and the proxy's authorization; None without any.
fn header_config(headers: &[(&str, &str)], proxy_authorization: Option<&str>) -> anyhow::Result<Option<String>> {
    if headers.is_empty() && proxy_authorization.is_none() {
        return Ok(None);
    }
    let mut config = String::new();
    let mut lines: Vec<(&str, &str, &str)> = headers.iter().map(|(name, value)| ("header", *name, *value)).collect();
    lines.extend(proxy_authorization.map(|authorization| ("proxy-header", "Proxy-Authorization", authorization)));
    for (option, name, value) in lines {
        // Node's http refuses these (ERR_INVALID_CHAR); curl would end the header there.
        if format!("{name}{value}").contains(['\r', '\n', '\0']) {
            bail!("Invalid character in header content [\"{name}\"]");
        }
        let line = format!("{name}: {value}").replace('\\', "\\\\").replace('"', "\\\"");
        config.push_str(&format!("{option} = \"{line}\"\n"));
    }
    Ok(Some(config))
}

/// A request's body while the headers take stdin, readable only by the user (in `XDG_RUNTIME_DIR` when there is one),
/// removed when dropped.
struct BodyFile(PathBuf);

impl BodyFile {
    fn write(body: &[u8]) -> anyhow::Result<BodyFile> {
        let folder = std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from).filter(|folder| folder.is_dir()).unwrap_or_else(std::env::temp_dir);
        let path = folder.join(format!("curl-body-{:016x}", getrandom::u64().expect("the OS random source is readable")));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut file = options.open(&path).with_context(|| format!("creating {}", path.display()))?;
        let body_file = BodyFile(path);
        file.write_all(body).with_context(|| format!("writing {}", body_file.0.display()))?;
        Ok(body_file)
    }
}

impl Drop for BodyFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// curl's `--noproxy` for Chromium's bypass rules. curl has no `<local>` (a host name without a dot, not an IP
/// literal), so the request's own host joins the list when it is one.
fn no_proxy(bypass_rules: &str, url: &str) -> String {
    let mut hosts: Vec<&str> = bypass_rules.split(',').map(str::trim).filter(|rule| !rule.is_empty() && *rule != "<local>").collect();
    let host = url_host(url);
    if bypass_rules.split(',').any(|rule| rule.trim() == "<local>") && !host.is_empty() && !host.contains(['.', ':', '[']) {
        hosts.push(host);
    }
    hosts.join(",")
}

/// The host of `scheme://user@host:port/path`; an IPv6 literal gives `[`.
fn url_host(url: &str) -> &str {
    let rest = url.split_once("://").map_or(url, |(_, rest)| rest);
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    let host = authority.rsplit_once('@').map_or(authority, |(_, host)| host);
    host.split(':').next().unwrap_or(host)
}

#[cfg(test)]
mod tests {
    use super::super::tests::serve_once;
    use super::{BodyFile, Request, SessionProxy, command, header_config, is_unsupported_compressed, no_proxy, send};

    /// requestService.test.ts "aborts the transfer when cancelled while reading a body".
    /// Kill the process doing a gallery request while its curl waits for the rest of the response.
    // macOS, where only these tests build this file, does not kill a child with its parent.
    #[cfg(not(target_os = "macos"))]
    #[test]
    fn a_stalled_download_dies_with_the_app() {
        use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
        use std::net::TcpListener;
        use std::process::Command;
        use std::time::{Duration, Instant};

        const URL: &str = "RSCODE_TEST_STALLED_DOWNLOAD";
        if let Ok(url) = std::env::var(URL) {
            let direct = SessionProxy { rules: String::new(), bypass_rules: String::new() };
            super::send(&Request::get(&url), Some(&direct), None).unwrap();
            return;
        }
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let mut app = Command::new(std::env::current_exe().unwrap());
        app.args(["--exact", "request::linux::tests::a_stalled_download_dies_with_the_app"])
            .env(URL, format!("http://{}/stall", listener.local_addr().unwrap()));
        crate::hide_console(&mut app);
        let mut app = app.spawn().unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut client = loop {
            match listener.accept() {
                Ok((stream, _)) => break BufReader::new(stream),
                Err(error) if error.kind() == ErrorKind::WouldBlock && Instant::now() < deadline => {
                    assert!(app.try_wait().unwrap().is_none(), "request process exited early");
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(error) => {
                    let _ = app.kill();
                    let _ = app.wait();
                    panic!("no request: {error}");
                }
            }
        };
        client.get_ref().set_nonblocking(false).unwrap();
        client.get_ref().set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let mut line = String::new();
        while line != "\r\n" {
            line.clear();
            assert_ne!(client.read_line(&mut line).unwrap(), 0);
        }
        client.get_mut().write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nfirst").unwrap();
        app.kill().unwrap();
        app.wait().unwrap();
        match client.read(&mut [0]) {
            Ok(0) => {}
            Err(error) if error.kind() == ErrorKind::ConnectionReset => {}
            result => panic!("curl outlived its parent: {result:?}"),
        }
    }

    fn arguments(curl: &std::process::Command) -> Vec<String> {
        curl.get_args().map(|argument| argument.to_string_lossy().into_owned()).collect()
    }

    #[test]
    fn no_header_is_on_curl_s_command_line() {
        let headers = [("Authorization", "Bearer secret-token"), ("Quote", "a \"b\" \\ c")];
        let request = Request { headers: &headers, body: Some(b"{}"), ..Request::get("https://example.com/") };
        let body = BodyFile::write(b"{}").unwrap();
        let proxy = SessionProxy { rules: "http://proxy:8080".into(), bypass_rules: String::new() };
        let curl = command(&request, Some(&proxy), true, Some(&body.0), true);
        let arguments = arguments(&curl);
        assert!(!arguments.iter().any(|argument| argument.contains("secret") || argument.contains("Quote")), "{arguments:?}");
        let name = format!("@{}", body.0.file_name().unwrap().to_string_lossy());
        for pair in [["--config", "-"], ["--data-binary", &name]] {
            assert!(arguments.windows(2).any(|window| window == pair), "{arguments:?}");
        }
        assert!(name.is_ascii());
        assert_eq!(curl.get_current_dir(), body.0.parent());
        assert_eq!(header_config(&headers, Some("Basic proxy-secret")).unwrap().unwrap(), "header = \"Authorization: Bearer secret-token\"\nheader = \"Quote: a \\\"b\\\" \\\\ c\"\nproxy-header = \"Proxy-Authorization: Basic proxy-secret\"\n");
        assert!(header_config(&[], None).unwrap().is_none());
        #[cfg(unix)]
        assert_eq!(std::os::unix::fs::PermissionsExt::mode(&std::fs::metadata(&body.0).unwrap().permissions()) & 0o777, 0o600);
        let path = body.0.clone();
        drop(body);
        assert!(!path.exists());
    }

    /// The server gets the headers and the body whole, whichever of them curl reads from stdin.
    #[test]
    fn headers_and_body_reach_the_server() {
        let direct = SessionProxy { rules: String::new(), bypass_rules: String::new() };
        let body = format!("@-{{\"text\": \"{}\"}}\r\n\0", "line\n".repeat(50_000));
        let headers = [("Authorization", "Bearer secret-token"), ("X-Quote", "a \"b\" \\ c")];
        for (headers, body) in [(&headers[..], Some(body.as_bytes())), (&headers[..], None), (&[][..], Some(body.as_bytes())), (&[][..], None)] {
            let (url, server) = serve_once("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
            let method = if body.is_some() { "POST" } else { "GET" };
            let response = send(&Request { method, headers, body, ..Request::get(&url) }, Some(&direct), None).unwrap();
            assert_eq!((response.status, response.body.as_slice()), (200, &b"ok"[..]));
            let received = server.join().unwrap();
            let (head, received_body) = received.split_once("\r\n\r\n").unwrap();
            assert!(head.starts_with(method), "{head}");
            for (name, value) in headers {
                assert!(head.lines().any(|line| line == format!("{name}: {value}")), "{head}");
            }
            assert!(received_body.as_bytes() == body.unwrap_or_default(), "{} bytes", received_body.len());
        }
    }

    /// Node's http refuses a header with a line break or NUL (`ERR_INVALID_CHAR`).
    #[test]
    fn a_line_break_in_a_header_is_refused() {
        for (headers, proxy_authorization) in [(&[("X", "a\r\nX-Evil: 1")][..], None), (&[("X\n", "a")][..], None), (&[][..], Some("Basic a\0"))] {
            let error = header_config(headers, proxy_authorization).expect_err("refused").to_string();
            assert!(error.starts_with("Invalid character in header content"), "{error}");
        }
    }

    #[test]
    fn a_redirect_of_an_https_request_stays_on_https() {
        let redirect = |url| arguments(&command(&Request::get(url), None, false, None, true)).windows(2).find(|pair| pair[0] == "--proto-redir").map(|pair| pair[1].clone());
        assert_eq!(redirect("https://example.com/"), Some("=https".to_owned()));
        assert_eq!(redirect("http://example.com/"), Some("=http,https".to_owned()));
        let refused = arguments(&command(&Request { follow_redirects: false, ..Request::get("https://example.com/") }, None, false, None, true));
        assert!(!refused.iter().any(|argument| argument == "--location"), "{refused:?}");
    }

    #[test]
    fn command_omits_compressed_when_disabled() {
        let request = Request::get("https://example.com/");
        assert!(arguments(&command(&request, None, false, None, true)).iter().any(|arg| arg == "--compressed"));
        assert!(!arguments(&command(&request, None, false, None, false)).iter().any(|arg| arg == "--compressed"));
    }

    fn early_exit(option: &str, compressed: bool) -> std::io::Result<std::process::Output> {
        use std::process::{Command, Stdio};

        let mut command = if cfg!(windows) {
            let mut command = Command::new("cmd.exe");
            command.args(["/d", "/c", "echo", "curl:", "option", &format!("{option}:"), "unsupported", "1>&2", "&", "exit", "/b", "2"]);
            command
        } else {
            let mut command = Command::new("sh");
            command.args(["-c", &format!("echo 'curl: option {option}: unsupported' >&2; exit 2")]);
            command
        };
        let child = command.stdin(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
        super::finish_curl(child, Some(&vec![0; 4 * 1024 * 1024]), compressed)
    }

    #[test]
    fn large_post_keeps_the_compressed_rejection_for_retry() {
        let output = early_exit("--compressed", true).unwrap();
        assert!(is_unsupported_compressed(output.status.code(), &output.stderr));
    }

    #[test]
    fn large_post_preserves_other_write_errors() {
        assert!(early_exit("--unknown", true).is_err());
        assert!(early_exit("--compressed", false).is_err());
    }

    #[test]
    fn unsupported_compressed_detection_matches_only_curl_exit_code_2() {
        let stderr = b"curl: option --compressed: the installed libcurl version doesn't support this\n";
        assert!(is_unsupported_compressed(Some(2), stderr));
        assert!(!is_unsupported_compressed(Some(6), stderr));
        assert!(!is_unsupported_compressed(Some(0), stderr));
        assert!(!is_unsupported_compressed(None, stderr));
        assert!(!is_unsupported_compressed(Some(2), b"curl: option --unknown: is unknown\n"));
        assert!(!is_unsupported_compressed(Some(2), b"curl: option --compressed-ssh: is unknown\n"));
    }

    #[test]
    fn local_bypasses_hosts_without_a_dot() {
        assert_eq!(no_proxy("a.example,<local>", "http://intranet:8080/x"), "a.example,intranet");
        assert_eq!(no_proxy("a.example,<local>", "https://user@www.example.com/"), "a.example");
        assert_eq!(no_proxy("<local>", "http://[::1]:3000/"), "");
        assert_eq!(no_proxy("a.example", "http://intranet/"), "a.example");
    }
}
