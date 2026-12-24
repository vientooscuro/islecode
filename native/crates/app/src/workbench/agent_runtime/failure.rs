//! What a provider says when a request fails, in its own words: the CLI, the account or the model knows the reason, and a
//! fixed sentence hides it.
use super::*;

const MOST: usize = 600;

/// The reason in an event of the stream.
pub(super) fn said(provider: Provider, event: &Value) -> Option<String> {
    let text = match (provider, event["type"].as_str()?) {
        (Provider::Codex, "error") => &event["message"],
        (Provider::Codex, "turn.failed") => &event["error"]["message"],
        (Provider::Claude | Provider::Cursor, "result") if event["is_error"] == true => match &event["result"] {
            Value::String(text) if !text.trim().is_empty() => &event["result"],
            _ => &event["errors"][0],
        },
        _ => return None,
    };
    shown(text.as_str()?)
}

/// The reason in what a CLI prints when it ends without an event: the line that calls itself an error.
pub(super) fn printed(text: &str) -> Option<String> {
    let line = text.lines().map(str::trim).find(|line| line.get(..5).is_some_and(|start| start.eq_ignore_ascii_case("error")))?;
    if line.contains("unknown option") || line.contains("unexpected argument") {
        return Some("The installed CLI is too old for this chat. Update it, then try again.".into());
    }
    shown(line.get(5..).unwrap_or_default().trim_start_matches([':', ' ']))
}

/// An API's answer can stand as JSON inside of the message: its own message is what a person can read.
fn shown(text: &str) -> Option<String> {
    let inner = text.find('{').and_then(|at| serde_json::Deserializer::from_str(&text[at..]).into_iter::<Value>().next()?.ok());
    let inner = inner.as_ref().and_then(|value| value["error"]["message"].as_str().or_else(|| value["message"].as_str()).or_else(|| value["detail"].as_str()));
    let text: String = inner.unwrap_or(text).trim().chars().filter(|c| *c == '\n' || !c.is_control()).take(MOST).collect();
    (!text.is_empty()).then_some(text)
}

pub(super) fn name(provider: Provider) -> &'static str {
    match provider {
        Provider::Codex => "Codex",
        Provider::Claude => "Claude Code",
        Provider::Cursor => "Cursor",
        Provider::Local => "The local model",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_failure_is_told_in_the_provider_s_words() {
        // Claude Code 2.1.358 and codex-cli 0.179.0.
        let claude = json!({"type":"result","subtype":"success","is_error":true,"api_error_status":404,"result":"There's an issue with the selected model (nope). It may not exist or you may not have access to it."});
        assert!(said(Provider::Claude, &claude).unwrap().starts_with("There's an issue with the selected model"));
        let codex = json!({"type":"turn.failed","error":{"message":"The 'nope' model is not supported when using Codex with a ChatGPT account."}});
        assert_eq!(said(Provider::Codex, &codex).unwrap(), "The 'nope' model is not supported when using Codex with a ChatGPT account.");
        let nested = json!({"type":"error","message":"{\"type\":\"error\",\"status\":400,\"error\":{\"type\":\"invalid_request_error\",\"message\":\"The image data you provided does not represent a valid image.\"}}"});
        assert_eq!(said(Provider::Codex, &nested).unwrap(), "The image data you provided does not represent a valid image.");
        let api = json!({"type":"result","is_error":true,"result":"API Error: 400 {\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"image exceeds 5 MB maximum\"}}"});
        assert_eq!(said(Provider::Claude, &api).unwrap(), "image exceeds 5 MB maximum");
        assert_eq!(said(Provider::Claude, &json!({"type":"result","is_error":true,"errors":["No conversation found"]})).unwrap(), "No conversation found");
        for event in [json!({"type":"result","is_error":false,"result":"Fine"}), json!({"type":"item.completed","item":{"type":"error","message":"A warning"}}), json!({})] {
            assert_eq!((said(Provider::Claude, &event), said(Provider::Codex, &event)), (None, None));
        }
    }

    #[test]
    fn a_cli_that_only_prints_is_heard_too() {
        assert_eq!(printed("WARNING: approvals\nError: Could not reach the server\n").as_deref(), Some("Could not reach the server"));
        assert!(printed("error: unknown option '--restricted'").unwrap().contains("too old"));
        assert_eq!(printed("WARNING: a thread\n- To review"), None);
    }
}
