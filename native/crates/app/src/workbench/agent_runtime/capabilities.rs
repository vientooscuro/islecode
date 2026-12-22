//! CLI discovery runs only on an explicit request. Never surface account data or
//! raw diagnostics in the UI. Unsupported options must never relax tool policy.
use super::*;

fn supports(help: &str, required: &[&str]) -> bool {
    required.iter().all(|flag| help.split_ascii_whitespace().any(|s| s == *flag))
}

fn probe(executable: &std::path::Path, scratch: &Scratch, args: &[&str]) -> Result<Vec<u8>, String> {
    let mut cmd = Command::new(executable);
    cmd.current_dir(&scratch.0).args(args);
    crate::git_command::prepare(&mut cmd);
    crate::git_command::run_to_end(cmd, "Agent CLI", Vec::new(), Some(Duration::from_secs(5)), 512 * 1024)
        .map(|(out, _)| out)
        .map_err(|_| "The CLI did not respond. Check its installation.".into())
}

pub(in crate::workbench) fn provider_status(provider: Provider, cli: Cli) -> Result<String, String> {
    if provider == Provider::Local {
        return local::status(&cli.servers);
    }
    let scratch = Scratch::new(&exthost::main_thread_storage::generate_uuid().replace('-', ""))?;
    let (executable, origin) = provider.executable(&cli)?;
    let source = if matches!(origin, Origin::Extension(_)) {
        "Installed extension"
    } else {
        "Standalone"
    };
    let version = probe(&executable, &scratch, &["--version"])?;
    let version = std::str::from_utf8(&version)
        .ok()
        .and_then(|v| {
            v.split_whitespace()
                .find(|s| s.starts_with(|c: char| c.is_ascii_digit()) && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b".-+".contains(&b)))
        })
        .unwrap_or("Unknown");
    let (help, required, login, sign_in, schema) = match provider {
        Provider::Codex => (
            probe(&executable, &scratch, &["exec", "--help"])?,
            &[
                "--ignore-user-config",
                "--ignore-rules",
                "--disable",
                "--sandbox",
                "--skip-git-repo-check",
                "--no-subagents",
                "--json",
                "--ephemeral",
            ][..],
            probe(&executable, &scratch, &["login", "status"]).is_ok(),
            "codex login",
            "--output-schema",
        ),
        Provider::Claude => (
            probe(&executable, &scratch, &["--help"])?,
            &[
                "--safe-mode",
                "--restricted",
                "--strict-mcp-config",
                "--permission-mode",
                "--tools",
                "--disable-slash-commands",
                "--include-partial-messages",
                "--no-session-persistence",
                "--settings",
            ][..],
            probe(&executable, &scratch, &["auth", "status", "--json"])
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                .is_some_and(|v| v["loggedIn"] == true),
            "claude auth login",
            "--json-schema",
        ),
        Provider::Cursor => (
            probe(&executable, &scratch, &["--help"])?,
            &["--print", "--mode", "--sandbox", "--trust", "--workspace", "--output-format", "--stream-partial-output"][..],
            probe(&executable, &scratch, &["status", "--format", "json"])
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                .is_some_and(|v| v["isAuthenticated"] == true),
            "cursor-agent login",
            // The prompt carries the schema.
            "--mode",
        ),
        Provider::Local => unreachable!("answered above"),
    };
    let help = String::from_utf8_lossy(&help);
    let chat = supports(&help, required);
    let resume = chat
        && match provider {
            Provider::Claude => supports(&help, &["--resume"]),
            Provider::Codex => probe(&executable, &scratch, &["exec", "resume", "--help"]).is_ok(),
            Provider::Cursor | Provider::Local => false,
        };
    let label = |supported: bool| if supported { "Available" } else { "Unavailable" };
    let account = if login {
        "Signed In".to_owned()
    } else {
        format!("Sign-in could not be confirmed. Run {sign_in} in a terminal.")
    };
    let tools = cfg!(unix) && chat && supports(&help, &[schema]);
    let model = supports(&help, &["--model"]);
    Ok(format!(
        "{source} CLI · {version}\n{account}\n\nChat · {}\nModel selection · {}\nResume · {}\nWorktree tools · {}\n\nCapabilities reflect the installed CLI flags. Account access to individual models may differ.",
        label(chat),
        label(model),
        label(resume),
        label(tools)
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn does_not_infer_capabilities_from_similarly_named_flags() {
        assert!(!supports("  --safe-mode-helper  --tools ", &["--safe-mode", "--tools"]));
        assert!(supports("  --safe-mode  -t, --tools <tools>", &["--safe-mode", "--tools"]));
    }
}
