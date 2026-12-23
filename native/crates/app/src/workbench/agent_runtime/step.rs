//! What an agent did in a turn, as the feed shows it.
use super::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::workbench) enum StepKind {
    Thought,
    Read,
    List,
    Search,
    Edit,
    Create,
    Shell,
    Data,
    /// A build, a test run, a screenshot or a look into the debugger.
    Host,
    /// A plan or a review of one of the two agents.
    Peer,
    /// A remark of IsleCode itself.
    Note,
}

impl StepKind {
    pub fn icon(self) -> &'static str {
        match self {
            Self::Thought => "thinking",
            Self::Read => "file",
            Self::List => "folder",
            Self::Search => "search",
            Self::Edit => "edit",
            Self::Create => "new-file",
            Self::Shell => "terminal",
            Self::Data => "database",
            Self::Host => "tools",
            Self::Peer => "comment-discussion",
            Self::Note => "info",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(in crate::workbench) enum Outcome {
    #[default]
    Running,
    Done,
    Failed,
    Denied,
}

#[derive(Clone, Debug)]
pub(in crate::workbench) struct Step {
    pub kind: StepKind,
    /// What it worked on: a path, a command, the title of a query.
    pub title: String,
    /// A few words after the title, such as `24 lines` or `Exit 0`.
    pub note: String,
    /// What was asked: the thought, the script, the query, the changed lines.
    pub detail: String,
    /// What came back.
    pub output: String,
    pub outcome: Outcome,
    /// A file of the worktree, to open.
    pub path: Option<String>,
}

impl Step {
    pub fn new(kind: StepKind, title: impl Into<String>) -> Self {
        Self {
            kind,
            title: title.into(),
            note: String::new(),
            detail: String::new(),
            output: String::new(),
            outcome: Outcome::Running,
            path: None,
        }
    }

    pub fn detail(mut self, detail: impl Into<String>) -> Self {
        self.detail = detail.into();
        self
    }

    pub fn note(mut self, note: impl Into<String>) -> Self {
        self.note = note.into();
        self
    }

    pub fn failed(mut self, output: impl Into<String>) -> Self {
        self.outcome = Outcome::Failed;
        self.output = output.into();
        self
    }

    pub fn denied(mut self) -> Self {
        self.outcome = Outcome::Denied;
        self
    }
}

/// How the last step ended.
#[derive(Clone, Debug, Default)]
pub(in crate::workbench) struct Finished {
    pub outcome: Outcome,
    pub note: String,
    pub output: String,
}

/// The lines an edit changes, marked as in a patch, and how many are new and gone.
pub(in crate::workbench) fn patch(old: &str, new: &str) -> (String, usize, usize) {
    let (before, after): (Vec<_>, Vec<_>) = (old.lines().collect(), new.lines().collect());
    let start = before.iter().zip(&after).take_while(|(a, b)| a == b).count();
    let rest = before.len().min(after.len()) - start;
    let end = before.iter().rev().zip(after.iter().rev()).take(rest).take_while(|(a, b)| a == b).count();
    let (gone, added) = (&before[start..before.len() - end], &after[start..after.len() - end]);
    let mut text = String::with_capacity(old.len() + new.len() + 2 * (before.len() + after.len()));
    for (mark, lines) in [(' ', &before[..start]), ('-', gone), ('+', added), (' ', &before[before.len() - end..])] {
        for line in lines {
            text.push(mark);
            text.push_str(line);
            text.push('\n');
        }
    }
    text.pop();
    (text, added.len(), gone.len())
}

pub(super) struct Thinking<'a> {
    pub text: &'a str,
    pub tokens: u64,
}

/// The part of a thought in a CLI event. Claude Code counts tokens also where it sends no text.
pub(super) fn thinking(provider: Provider, event: &Value) -> Option<Thinking<'_>> {
    match provider {
        Provider::Codex if event["type"] == "item.completed" && event["item"]["type"] == "reasoning" => Some(Thinking {
            text: event["item"]["text"].as_str().filter(|text| !text.trim().is_empty())?,
            tokens: 0,
        }),
        Provider::Claude if event["type"] == "stream_event" => {
            let event = &event["event"];
            if event["type"] == "content_block_start" && event["content_block"]["type"] == "thinking" {
                return Some(Thinking { text: "", tokens: 0 });
            }
            let delta = &event["delta"];
            (delta["type"] == "thinking_delta").then(|| Thinking {
                text: delta["thinking"].as_str().unwrap_or_default(),
                tokens: delta["estimated_tokens"].as_u64().unwrap_or_default(),
            })
        }
        Provider::Cursor if event["type"] == "thinking" && event["subtype"] == "delta" => Some(Thinking {
            text: event["text"].as_str()?,
            tokens: 0,
        }),
        _ => None,
    }
}

/// The tokens a request read, wrote and thought with. Claude Code counts what its cache gave apart from the input.
pub(super) fn usage(provider: Provider, usage: &Value) -> Usage {
    let count = |value: &Value| value.as_u64().unwrap_or_default();
    if provider == Provider::Local {
        return Usage {
            input: count(&usage["prompt_tokens"]),
            output: count(&usage["completion_tokens"]),
            thinking: count(&usage["completion_tokens_details"]["reasoning_tokens"]),
        };
    }
    if provider == Provider::Cursor {
        return Usage {
            input: ["inputTokens", "cacheReadTokens", "cacheWriteTokens"].iter().fold(0, |sum: u64, key| sum.saturating_add(count(&usage[*key]))),
            output: count(&usage["outputTokens"]),
            thinking: count(&usage["reasoningTokens"]),
        };
    }
    let mut input = count(&usage["input_tokens"]);
    let thinking = match provider {
        Provider::Codex => &usage["reasoning_output_tokens"],
        Provider::Claude => {
            input = input
                .saturating_add(count(&usage["cache_creation_input_tokens"]))
                .saturating_add(count(&usage["cache_read_input_tokens"]));
            &usage["output_tokens_details"]["thinking_tokens"]
        }
        Provider::Cursor | Provider::Local => &Value::Null,
    };
    Usage {
        input,
        output: count(&usage["output_tokens"]),
        thinking: count(thinking),
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(in crate::workbench) struct Usage {
    pub input: u64,
    pub output: u64,
    pub thinking: u64,
}

impl Usage {
    pub fn add(&mut self, other: Self) {
        self.input = self.input.saturating_add(other.input);
        self.output = self.output.saturating_add(other.output);
        self.thinking = self.thinking.saturating_add(other.thinking);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_patch_keeps_the_lines_around_a_change() {
        assert_eq!(patch("a\nb\nc", "a\nB\nB2\nc"), (" a\n-b\n+B\n+B2\n c".into(), 2, 1));
        assert_eq!(patch("", "x\ny"), ("+x\n+y".into(), 2, 0));
        assert_eq!(patch("a\na", "a"), (" a\n-a".into(), 0, 1), "a line is not counted from both ends");
        assert_eq!(patch("same", "same"), (" same".into(), 0, 0));
    }

    #[test]
    fn thoughts_come_with_their_text_or_only_their_size() {
        let delta = |delta: Value| json!({"type":"stream_event","event":{"type":"content_block_delta","delta":delta}});
        let read = |provider, event: &Value| thinking(provider, event).map(|part| (part.text.to_owned(), part.tokens));
        let event = delta(json!({"type":"thinking_delta","thinking":"","estimated_tokens":50}));
        assert_eq!(read(Provider::Claude, &event), Some((String::new(), 50)));
        assert_eq!(read(Provider::Claude, &delta(json!({"type":"thinking_delta","thinking":"So"}))), Some(("So".into(), 0)));
        assert_eq!(read(Provider::Claude, &delta(json!({"type":"signature_delta","signature":"x"}))), None);
        assert_eq!(read(Provider::Claude, &delta(json!({"type":"text_delta","text":"answer"}))), None);
        let start = json!({"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"thinking"}}});
        assert_eq!(read(Provider::Claude, &start), Some((String::new(), 0)));
        let item = |text: &str| json!({"type":"item.completed","item":{"type":"reasoning","text":text}});
        assert_eq!(read(Provider::Codex, &item("**Plan**")), Some(("**Plan**".into(), 0)));
        assert_eq!(read(Provider::Codex, &item(" ")), None);
    }

    #[test]
    fn usage_counts_what_the_cache_gave() {
        let claude = json!({"input_tokens":2,"cache_creation_input_tokens":867,"cache_read_input_tokens":2262,"output_tokens":781,"output_tokens_details":{"thinking_tokens":778}});
        assert_eq!(usage(Provider::Claude, &claude), Usage { input: 3131, output: 781, thinking: 778 });
        let codex = json!({"input_tokens":18427,"cached_input_tokens":7296,"output_tokens":115,"reasoning_output_tokens":108});
        assert_eq!(usage(Provider::Codex, &codex), Usage { input: 18427, output: 115, thinking: 108 });
    }
}
