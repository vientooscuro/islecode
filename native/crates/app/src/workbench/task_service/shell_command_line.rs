//! terminalTaskSystem.ts `_buildShellCommandLine`: a shell task's command and arguments as the one line its shell reads.

use std::borrow::Cow;
use std::path::Path;

use serde_json::Value;

// tasks.ts `ShellQuoting`, as the extension host's DTO numbers it.
const ESCAPE: u64 = 1;
const STRONG: u64 = 2;
const WEAK: u64 = 3;

enum Escape<'a> {
    /// Put before spaces only.
    Spaces(&'a str),
    Chars { escape: &'a str, chars: &'a str },
}

/// `IShellQuotingOptions`. An empty string counts as absent, as in JavaScript.
struct Quoting<'a> {
    escape: Option<Escape<'a>>,
    strong: Option<&'a str>,
    weak: Option<&'a str>,
}

const CMD: Quoting = Quoting { escape: None, strong: Some("\""), weak: None };
const POWERSHELL: Quoting = Quoting { escape: Some(Escape::Chars { escape: "`", chars: " \"'()" }), strong: Some("'"), weak: Some("\"") };
const BASH: Quoting = Quoting { escape: Some(Escape::Chars { escape: "\\", chars: " \"'" }), strong: Some("'"), weak: Some("\"") };

fn is(char: char, text: Option<&str>) -> bool {
    text.is_some_and(|text| text.strip_prefix(char) == Some(""))
}

impl<'a> Quoting<'a> {
    /// `_getQuotingOptions`: the task's own quoting, else the shell's, else the platform's.
    fn of(options: &'a Value, shell: &str, windows: bool) -> Self {
        let text = |value: &'a Value| value.as_str().filter(|text| !text.is_empty());
        let own = &options["shellQuoting"];
        if own.is_object() {
            let escape = &own["escape"];
            let escape = match escape {
                Value::Object(_) => escape["escapeChar"].as_str().zip(escape["charsToEscape"].as_str()).map(|(escape, chars)| Escape::Chars { escape, chars }),
                _ => text(escape).map(Escape::Spaces),
            };
            return Quoting { escape, strong: text(&own["strong"]), weak: text(&own["weak"]) };
        }
        match shell {
            "cmd" => CMD,
            "powershell" => POWERSHELL,
            "bash" | "zsh" => BASH,
            _ if windows => POWERSHELL,
            _ => BASH,
        }
    }

    /// Whether a plain string has a space outside of quotes. Nothing else makes upstream quote it: `$`, `;` and `&`
    /// stay for the shell.
    fn needs_quotes(&self, value: &str) -> bool {
        let mut chars = value.chars();
        if let (Some(first), Some(last)) = (chars.next(), chars.next_back())
            && first == last
            && (is(first, self.strong) || is(first, self.weak))
        {
            return false;
        }
        let escape = match self.escape {
            Some(Escape::Spaces(escape)) => Some(escape),
            _ => None,
        };
        let mut quote = None;
        let mut chars = value.chars();
        while let Some(char) = chars.next() {
            if quote == Some(char) {
                quote = None;
            } else if quote.is_some() {
                continue;
            } else if is(char, escape) {
                chars.next();
            } else if is(char, self.strong) || is(char, self.weak) {
                quote = Some(char);
            } else if char == ' ' {
                return true;
            }
        }
        false
    }

    /// The value, and whether it was quoted. Like upstream, strong and weak quotes do not escape a quote inside.
    fn quote<'v>(&self, value: &'v str, kind: u64) -> (Cow<'v, str>, bool) {
        let quoted = match (kind, &self.escape) {
            (STRONG, _) => self.strong.map(|quote| format!("{quote}{value}{quote}")),
            (WEAK, _) => self.weak.map(|quote| format!("{quote}{value}{quote}")),
            (ESCAPE, Some(Escape::Spaces(escape))) => Some(value.replace(' ', &format!("{escape} "))),
            (ESCAPE, Some(Escape::Chars { escape, chars })) => {
                // Upstream joins the characters of its regular expression with commas, so two or more escape a comma too.
                let comma = chars.chars().nth(1).is_some();
                let mut result = String::with_capacity(value.len() + 8);
                for char in value.chars() {
                    if chars.contains(char) || comma && char == ',' {
                        result.push_str(escape);
                    }
                    result.push(char);
                }
                Some(result)
            }
            _ => None,
        };
        quoted.map_or((Cow::Borrowed(value), false), |quoted| (Cow::Owned(quoted), true))
    }

    /// A string, or a `{ value, quoting }`.
    fn quote_if_necessary<'v>(&self, value: &'v Value) -> (Cow<'v, str>, bool) {
        match value.as_str() {
            Some(text) if self.needs_quotes(text) => self.quote(text, STRONG),
            Some(text) => (Cow::Borrowed(text), false),
            None => self.quote(value["value"].as_str().unwrap_or_default(), value["quoting"].as_u64().unwrap_or_default()),
        }
    }
}

/// `ShellExecutionDTO.to`: the command line stands for the command.
fn command(execution: &Value) -> &Value {
    Some(&execution["commandLine"]).filter(|line| line.as_str().is_some_and(|line| !line.is_empty())).unwrap_or(&execution["command"])
}

/// The line for `shell` to run `execution`. `original` is the execution before its variables were resolved.
pub(crate) fn shell_command_line(execution: &Value, original: &Value, shell: &Path, windows: bool) -> String {
    let shell = shell.to_string_lossy();
    let file = shell.rsplit(|char| char == '/' || windows && char == '\\').next().unwrap_or_default();
    let shell = Path::new(file).file_stem().unwrap_or_default().to_string_lossy().to_lowercase();
    let quoting = Quoting::of(&execution["options"], &shell, windows);
    let args = execution["args"].as_array().map(Vec::as_slice).unwrap_or_default();
    let (command, original) = (command(execution), command(original));
    // A command without arguments is a whole command line, unless a variable brought the space in.
    if args.is_empty()
        && let Some(line) = command.as_str()
        && (command == original || original.as_str().is_some_and(|original| quoting.needs_quotes(original)))
    {
        return line.to_owned();
    }
    let (command, command_quoted) = quoting.quote_if_necessary(command);
    let mut line = command.into_owned();
    let mut arg_quoted = false;
    for arg in args {
        let (arg, quoted) = quoting.quote_if_necessary(arg);
        line.push(' ');
        line.push_str(&arg);
        arg_quoted |= quoted;
    }
    match shell.as_str() {
        // cmd.exe drops the first and the last quote of such a line.
        "cmd" if windows && command_quoted && arg_quoted => format!("\"{line}\""),
        "powershell" | "pwsh" if windows && command_quoted => format!("& {line}"),
        _ => line,
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    const CMD_EXE: &str = r"C:\Windows\System32\cmd.exe";
    const POWERSHELL_EXE: &str = r"C:\Windows\System32\WindowsPowerShell\v1.0\PowerShell.exe";

    fn unix(shell: &str, execution: Value) -> String {
        shell_command_line(&execution, &execution, Path::new(shell), false)
    }

    fn windows(shell: &str, execution: Value) -> String {
        shell_command_line(&execution, &execution, Path::new(shell), true)
    }

    fn quoted(value: &str) -> Value {
        json!({ "command": "echo", "args": [{ "value": value, "quoting": ESCAPE }, { "value": value, "quoting": STRONG }, { "value": value, "quoting": WEAK }] })
    }

    #[test]
    fn a_plain_string_is_quoted_only_for_a_space_outside_of_quotes() {
        for shell in ["/bin/bash", "/bin/zsh", "/bin/sh", "/opt/homebrew/bin/fish"] {
            assert_eq!(unix(shell, json!({ "command": "/a b/run", "args": ["c d", "e", "$HOME;id&", "it's"] })), "'/a b/run' 'c d' e $HOME;id& it's");
            assert_eq!(unix(shell, json!({ "command": "x", "args": ["'a b'", "\"a b\"", "--p='a b'", "--p='a b' c", "$A B"] })), "x 'a b' \"a b\" --p='a b' '--p='a b' c' '$A B'");
            assert_eq!(unix(shell, json!({ "command": "x", "args": ["it's a b", "", " ", "'"] })), "x it's a b  ' ' '", "an open quote hides the spaces after it");
        }
    }

    #[test]
    fn an_explicit_quoting_uses_the_characters_of_the_shell() {
        let value = r#"a b's "$c",(d);"#;
        assert_eq!(unix("/bin/zsh", quoted(value)), r#"echo a\ b\'s\ \"$c\"\,(d); 'a b's "$c",(d);' "a b's "$c",(d);""#);
        assert_eq!(windows(POWERSHELL_EXE, quoted("a 'b' (c)")), "echo a` `'b`'` `(c`) 'a 'b' (c)' \"a 'b' (c)\"");
        assert_eq!(windows(r"C:\Program Files\PowerShell\7\pwsh.exe", quoted("a b")), "echo a` b 'a b' \"a b\"", "the platform's quoting");
        assert_eq!(windows(r"C:\Program Files\Git\bin\bash.exe", quoted("a b")), r#"echo a\ b 'a b' "a b""#);
        assert_eq!(windows(CMD_EXE, quoted("a b")), "echo a b \"a b\" a b", "cmd has strong quotes only");
        assert_eq!(unix("/bin/sh", json!({ "command": "echo", "args": [{ "value": "a b" }] })), "echo a b", "no quoting named");
    }

    #[test]
    fn the_tasks_own_quoting_replaces_the_one_of_the_shell() {
        let line = |quoting: Value, args: Value| unix("/bin/zsh", json!({ "command": "x", "args": args, "options": { "shellQuoting": quoting } }));
        let all = json!([{ "value": "a $b", "quoting": ESCAPE }, { "value": "a $b", "quoting": STRONG }, { "value": "a $b", "quoting": WEAK }]);
        assert_eq!(line(json!({ "escape": "^", "strong": "|", "weak": "%" }), all.clone()), "x a^ $b |a $b| %a $b%");
        assert_eq!(line(json!({ "escape": { "escapeChar": "\\", "charsToEscape": "$" } }), all.clone()), "x a \\$b a $b a $b");
        assert_eq!(line(json!({}), all), "x a $b a $b a $b");
        assert_eq!(line(json!({ "escape": "^", "strong": "|" }), json!(["a^ b", "a b", "|a b|", "'a b'"])), "x a^ b |a b| |a b| |'a b'|");
    }

    #[test]
    fn windows_shells_get_a_quoted_command_in_their_own_form() {
        let both = json!({ "command": r"C:\a b\run.exe", "args": ["c d"] });
        let command = json!({ "command": r"C:\a b\run.exe", "args": ["c"] });
        assert_eq!(windows(CMD_EXE, both.clone()), r#"""C:\a b\run.exe" "c d"""#);
        assert_eq!(windows(CMD_EXE, command.clone()), r#""C:\a b\run.exe" c"#);
        assert_eq!(windows(CMD_EXE, json!({ "command": "run", "args": ["c d", "a&b", "%P%"] })), r#"run "c d" a&b %P%"#);
        assert_eq!(windows(POWERSHELL_EXE, both.clone()), r"& 'C:\a b\run.exe' 'c d'");
        assert_eq!(windows("pwsh.exe", command.clone()), r"& 'C:\a b\run.exe' c");
        assert_eq!(windows("bash.exe", command), r"'C:\a b\run.exe' c");
        assert_eq!(windows(POWERSHELL_EXE, json!({ "command": { "value": "a b", "quoting": STRONG } })), "& 'a b'");
        assert_eq!(unix("/usr/local/bin/pwsh", both), r"'C:\a b\run.exe' 'c d'", "only Windows adds the call operator");
    }

    #[test]
    fn a_command_line_stays_as_it_is_unless_a_variable_brought_the_space() {
        let resolved = |original: &str, line: &str, shell: &str, windows: bool| shell_command_line(&json!({ "commandLine": line }), &json!({ "commandLine": original }), Path::new(shell), windows);
        assert_eq!(unix("/bin/zsh", json!({ "commandLine": "echo $HOME; ls 'a b'" })), "echo $HOME; ls 'a b'");
        assert_eq!(resolved("${workspaceFolder}/run.sh", "/a b/run.sh", "/bin/zsh", false), "'/a b/run.sh'");
        assert_eq!(resolved("${workspaceFolder}/run.sh", "/a/run.sh", "/bin/zsh", false), "/a/run.sh");
        assert_eq!(resolved("sh ${workspaceFolder}/run.sh", "sh /a b/run.sh", "/bin/zsh", false), "sh /a b/run.sh");
        assert_eq!(resolved("${workspaceFolder}\\run.ps1", "C:\\a b\\run.ps1", POWERSHELL_EXE, true), "& 'C:\\a b\\run.ps1'");
    }

    /// What the shell makes of the line, not only its text.
    #[cfg(unix)]
    #[test]
    fn a_shell_reads_back_the_quoted_arguments() {
        let read = |args: Value| {
            let line = unix("/bin/sh", json!({ "command": "printf", "args": args }));
            let output = std::process::Command::new("/bin/sh").args(["-c", &line]).output().unwrap();
            String::from_utf8(output.stdout).unwrap()
        };
        assert_eq!(read(json!([{ "value": "%s|", "quoting": WEAK }, "/a b/$HOME;id&.c", { "value": "$HOME;id", "quoting": STRONG }, { "value": "it's \"b\", c", "quoting": ESCAPE }])), "/a b/$HOME;id&.c|$HOME;id|it's \"b\", c|");
    }
}
