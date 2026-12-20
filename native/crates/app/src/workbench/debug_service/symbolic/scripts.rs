//! A script is local user input. Confirm the exact source at each hit, then check the stop again.

use super::{Action, ActionKind, AsyncWindowContext, Duration, Hit, WeakEntity, Workbench, on_workbench};
use crate::workbench::dialog_view::{CustomDialog, DialogButton};
use gpui::AppContext;
use std::process::Command;

impl Hit {
    fn script_title(&self, name: &str) -> String {
        format!("Run {name} Once?  ·  Session {}  ·  Stop {}", self.handle, self.stop)
    }

    pub(super) fn dismiss_script(&self, this: &WeakEntity<Workbench>, cx: &mut AsyncWindowContext) {
        let _ = on_workbench(this, cx, |wb, _, cx| {
            if let Some(shown) = wb.dialogs.first()
                && shown.dialog.cancel == Some(0)
                && ["AppleScript", "Shell Script"].iter().any(|name| shown.dialog.message == self.script_title(name))
            {
                wb.close_custom_dialog(0, cx);
            }
        });
    }

    pub(super) async fn confirm_script(
        &self, this: &WeakEntity<Workbench>, cx: &mut AsyncWindowContext, id: &str, action: &Action,
    ) -> Result<String, String> {
        action.validate()?;
        let (name, executable, arg) = match action.kind {
            ActionKind::AppleScript => ("AppleScript", "/usr/bin/osascript", "-"),
            ActionKind::ShellScript => ("Shell Script", "/bin/sh", "-s"),
            _ => return Err("Unsupported script action.".into()),
        };
        let prompt = self.while_paused(this, cx, id, |wb, cx| {
            if wb.skip_dialogs || !wb.dialogs.is_empty() {
                return None;
            }
            let dialog = CustomDialog {
                icon: "warning",
                message: self.script_title(name),
                detail: Some(format!("This breakpoint will run the following code locally as you, using {executable} in /. Cancel to stay paused.\n\n{}", action.value)),
                details: vec![],
                inputs: vec![],
                checkbox: None,
                checkbox_checked: false,
                buttons: ["Cancel", "Run Once"].map(|label| DialogButton { label: label.into(), detail: None }).into(),
                cancel: Some(0),
            };
            Some(wb.show_custom_dialog(dialog, cx))
        })?;
        let Some(prompt) = prompt else { return Err("Script confirmation unavailable.".into()) };
        if !prompt.await.is_ok_and(|answer| answer.button == 1) {
            return Err("Script canceled.".into());
        }
        let mut source = action.value.as_bytes().to_vec();
        source.push(b'\n');
        let task = self.while_paused(this, cx, id, |wb, cx| {
            let cancel = wb.debug.session(id)?.symbolic.pending_action.clone()?;
            Some(cx.background_spawn(async move { run_script(name, executable, arg, source, cancel) }))
        })?.ok_or("Script canceled.")?;
        task.await
    }
}

fn run_script(name: &str, executable: &str, arg: &str, source: Vec<u8>, cancel: futures::future::AbortHandle) -> Result<String, String> {
    // Never interpolate project data, use a workspace directory or inherit the debuggee's environment.
    let mut command = Command::new(executable);
    command.arg(arg).env_clear().env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin").env("LANG", "en_US.UTF-8").current_dir("/");
    let (stdout, stderr) = crate::git_command::run_to_end_cancellable(command, name, source, Some(Duration::from_secs(10)), 64 * 1024, Some(cancel))
        .map_err(|error| format!("{name} failed. {error}"))?;
    Ok(format!("{}{}", String::from_utf8_lossy(&stdout), stderr))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::debug::session::Session;
    use futures::future::AbortHandle;
    use serde_json::{Value, json};
    use std::process::Stdio;
    use std::time::Instant;

    fn start(session: &mut Session) -> AbortHandle {
        let (cancel, _) = AbortHandle::new_pair();
        session.symbolic.pending_action = Some(cancel.clone());
        cancel
    }

    #[test]
    fn symbolic_script_cancellation_prevents_launch_and_stops_the_running_group() {
        let mut session = Session::new("test".into(), 21, json!({ "type": "lldb-dap" }), Value::Null, None, Value::Null);
        let early = start(&mut session);
        session.continue_threads(None);
        let error = run_script("Shell Script", "/bin/sh", "-s", b"printf unexpected\n".to_vec(), early).unwrap_err();
        assert!(error.contains("canceled"));

        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target");
        std::fs::create_dir_all(&dir).unwrap();
        let marker = dir.join(crate::debug::generate_uuid());
        let path = marker.to_str().unwrap().replace('\'', "'\\''");
        let source = format!("sleep 30 & echo $$ $! > '{path}'; wait\n");
        let running = start(&mut session);
        let worker = std::thread::spawn(move || run_script("Shell Script", "/bin/sh", "-s", source.into_bytes(), running));
        let deadline = Instant::now() + Duration::from_secs(5);
        let pids = loop {
            if let Ok(pids) = std::fs::read_to_string(&marker) && pids.ends_with('\n') {
                break pids;
            }
            if Instant::now() >= deadline || worker.is_finished() {
                break String::new();
            }
            std::thread::sleep(Duration::from_millis(5));
        };
        session.continue_threads(None);
        let result = worker.join().unwrap();
        let _ = std::fs::remove_file(&marker);
        assert!(result.unwrap_err().contains("canceled"));
        assert_eq!(pids.split_whitespace().count(), 2);
        for pid in pids.split_whitespace() {
            let alive = || Command::new("/bin/kill").args(["-0", pid]).stderr(Stdio::null()).status().unwrap().success();
            let deadline = Instant::now() + Duration::from_secs(5);
            while alive() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(10));
            }
            assert!(!alive(), "the script or its child survived the stop change");
        }
    }
}
