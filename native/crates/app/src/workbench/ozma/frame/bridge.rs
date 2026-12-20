//! webview/browser/pre/index.html injects acquireVsCodeApi into its own content frame.
//! Only our wrapper runs there. The page lives one frame deeper, with no editor API.
use super::Source;
use serde_json::{Value, json};
use url::{Host, Url};

pub(in crate::workbench::ozma) const MAX_MARKUP: usize = 1024 * 1024;
pub(super) const MAX_MESSAGE: usize = 512 * 1024;
const INVALID_URL: &str = "The embedded page needs an HTTP or HTTPS address without credentials.";

pub(super) fn page_url(value: &str) -> Result<Url, &'static str> {
    if value.len() > 8192 || value.chars().any(char::is_control) {
        return Err(INVALID_URL);
    }
    let url = Url::parse(value).map_err(|_| INVALID_URL)?;
    if !matches!(url.scheme(), "https" | "http") || !url.username().is_empty() || url.password().is_some() || !url.has_host() {
        return Err(INVALID_URL);
    }
    if let Some(Host::Domain(host)) = url.host() {
        let host = host.trim_end_matches('.');
        // The origin becomes a frame-src expression. Exclude both editor URL handlers.
        if host == "vscode-cdn.net" || host.ends_with(".vscode-cdn.net") || !host.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b'_')) {
            return Err(INVALID_URL);
        }
    }
    Ok(url)
}

pub(super) fn interactive_url(url: &Url) -> bool {
    url.scheme() == "https"
        || match url.host() {
            Some(Host::Domain("localhost")) => true,
            Some(Host::Ipv4(ip)) => ip.is_loopback(),
            Some(Host::Ipv6(ip)) => ip.is_loopback(),
            _ => false,
        }
}

pub(super) struct Document {
    pub html: String,
    pub title: String,
    pub interactive: bool,
}

pub(super) fn document(source: Source, session: &str) -> Result<Document, &'static str> {
    let (title, origin, policy, sandbox, attribute, page) = match source {
        Source::Markup(markup) => {
            if markup.len() > MAX_MARKUP || markup.trim().is_empty() {
                return Err("Embedded markup is empty or exceeds 1 MiB.");
            }
            // srcdoc inherits the wrapper's CSP. It can use self-contained HTML/JS/CSS only.
            let client = if markup.contains("ozma-embedded") || markup.contains("Ozma.") { CLIENT } else { "" };
            let page = format!(
                r#"<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'"><style>:root {{color-scheme:light dark}} body {{font:14px system-ui}}</style>{client}{markup}"#
            );
            ("Embedded Control".to_owned(), Some("null".to_owned()), "about:".to_owned(), "allow-scripts", "srcdoc", page)
        }
        Source::Url(raw) => {
            let url = page_url(&raw)?;
            let origin = url.origin().ascii_serialization();
            let interactive = interactive_url(&url);
            // Only a cross-origin network page needs a real origin, so postMessage can pin the
            // destination even after a redirect. Plain HTTP outside loopback remains a preview.
            let sandbox = if interactive { "allow-scripts allow-same-origin" } else { "allow-scripts" };
            (origin.clone(), interactive.then(|| origin.clone()), origin, sandbox, "src", url.to_string())
        }
    };
    let interactive = origin.is_some();
    let settings = json!({"session":session,"origin":origin,"attribute":attribute,"page":page,"limit":MAX_MESSAGE})
        .to_string()
        .replace('<', "\\u003c");
    let html = format!(
        r#"<!doctype html><html><head>
<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; frame-src {policy}; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:">
<style>html,body,iframe{{display:block;width:100%;height:100%;margin:0;padding:0;border:0;overflow:hidden}}body.vscode-dark,body.vscode-high-contrast{{color-scheme:dark}}body.vscode-light,body.vscode-high-contrast-light{{color-scheme:light}}</style>
</head><body><iframe title="Embedded Control" sandbox="{sandbox}" referrerpolicy="no-referrer" allow="clipboard-read 'none'; clipboard-write 'none'; camera 'none'; microphone 'none'; geolocation 'none'"></iframe>
<script>({TRANSPORT})({settings})</script></body></html>"#
    );
    Ok(Document { html, title, interactive })
}

// A source check alone would accept the same WindowProxy after navigation. Only the
// opaque inline document (no network or other frame destinations) needs target "*".
const TRANSPORT: &str = r#"({session,origin,attribute,page,limit}) => {
    const frame = document.querySelector('iframe');
    if (origin !== null) {
        const host = acquireVsCodeApi();
        addEventListener('message', e => {
            if (e.source === frame.contentWindow) {
                if (e.origin !== origin || !e.data || typeof e.data !== 'object') return;
                try {
                    const text = JSON.stringify(e.data);
                    if (text.length <= limit) host.postMessage({session,body:JSON.parse(text)});
                } catch {}
            } else if (e.origin === window.origin && e.data?.session === session) {
                frame.contentWindow.postMessage(e.data.body, origin === 'null' ? '*' : origin);
            }
        });
    }
    frame[attribute] = page;
}"#;

// Supply the browser client locally to markup that normally imports ozma-embedded.min.js.
// Only the request transport lives here. The Rust controller owns validation and replies.
const CLIENT: &str = r#"<script>(() => {
    const handlers = new Set(), pending = new Map();
    let id = 0, value, sized = false;
    window.OzmaEmbeddedError = class extends Error {
        constructor(error, message) { super(message); this.error = error; }
    };
    const send = request => new Promise((resolve,reject) => {
        pending.set(++id, {resolve,reject});
        parent.postMessage({type:'request',id,request}, '*');
    });
    addEventListener('message', e => {
        if (e.source !== parent || !e.data) return;
        const msg = e.data, cb = pending.get(msg.id);
        if (msg.type === 'updateValue') {
            value = msg.update;
            handlers.forEach(fn => fn(value));
        } else if (msg.type === 'response' && cb) {
            pending.delete(msg.id);
            if (msg.status === 'ok') cb.resolve(msg.result);
            else cb.reject(new OzmaEmbeddedError(msg.error,msg.message));
        }
    });
    const ready = send({type:'ready',version:1}), call = data => ready.then(() => send(data));
    window.Ozma = {
        get currentValue() { return value; },
        addValueHandler: fn => handlers.add(fn), removeValueHandler: fn => handlers.delete(fn),
        setHeight(height) { sized = true; return call({type:'changeHeight',height:height ?? document.body?.clientHeight ?? 0}); },
        updateValue: rawValue => call({type:'updateValue',rawValue}),
        getIdToken: () => call({type:'idToken'}),
        goto: link => call({type:'goto',link}),
        linkClick(e, link) {
            if (e.defaultPrevented || e.button !== 0) return;
            const href = e.target.closest('a[href]')?.getAttribute('href');
            if (typeof link === 'string') link = {href:link};
            if (link?.name) { const {name,schema,...opts} = link; link = {...opts,ref:{name,schema}}; }
            if (!link?.href && !link?.ref && href) link = {...link,href};
            if (!link) return;
            e.preventDefault(); e.stopPropagation();
            return this.goto(link);
        }
    };
    addEventListener('DOMContentLoaded', () => { if (!sized) Ozma.setHeight(); }, {once:true});
})();</script>"#;

pub(super) fn incoming(data: &Value, session: &str) -> Option<Value> {
    let message = data["message"].as_str().filter(|text| text.len() <= MAX_MESSAGE + 128)?;
    let mut envelope: Value = serde_json::from_str(message).ok()?;
    if envelope["session"] != session || !envelope["body"].is_object() {
        return None;
    }
    Some(envelope["body"].take())
}

pub(super) fn outgoing(body: Value, session: &str) -> Value {
    let message = json!({"session":session,"body":body});
    json!({"message":message.to_string(),"buffers":[]})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn markup_cannot_end_the_wrapper_script_or_inherit_editor_origin() {
        let html = document(Source::Markup(r#"</script><script>window.Ozma.getIdToken()</script>"#.into()), "frame1")
            .unwrap()
            .html;
        assert!(html.contains(r#"sandbox="allow-scripts""#));
        assert!(!html.contains("allow-same-origin"));
        assert_eq!(html.matches("</script>").count(), 1);
        assert!(html.contains("frame-src about:"));
        assert!(html.contains("window.Ozma ="));
        assert!(document(Source::Markup("x".repeat(MAX_MARKUP + 1)), "frame2").is_err());
    }

    #[test]
    fn network_pages_are_pinned_to_one_public_web_origin() {
        let remote = document(Source::Url("https://example.org:4443/page?id=32".into()), "frame1").unwrap();
        assert!(remote.interactive);
        assert_eq!(remote.title, "https://example.org:4443");
        assert!(remote.html.contains("frame-src https://example.org:4443;"));
        assert!(document(Source::Url("http://127.0.0.1:3000/".into()), "frame2").unwrap().interactive);
        assert!(!document(Source::Url("http://example.org/".into()), "frame3").unwrap().interactive);
        for addr in [
            "vscode://test",
            "data:text/plain,test",
            "javascript:alert(1)",
            "file:///tmp/page",
            "https://x@example.org/",
            "https://x.vscode-resource.vscode-cdn.net/file",
            "https://host;test/path",
        ] {
            assert!(page_url(addr).is_err(), "{addr}");
        }
    }

    #[test]
    fn only_matching_session_messages_reach_native_controls() {
        let message = json!({"type":"request","request":{"type":"ready","version":1}});
        let data = outgoing(message.clone(), "frame1");
        assert_eq!(incoming(&data, "frame1"), Some(message));
        assert!(incoming(&data, "frame2").is_none());
        assert!(incoming(&json!({"message":"not json"}), "frame1").is_none());
        assert!(incoming(&outgoing(json!({"text":"x".repeat(MAX_MESSAGE+128)}), "frame1"), "frame1").is_none());
    }
}
