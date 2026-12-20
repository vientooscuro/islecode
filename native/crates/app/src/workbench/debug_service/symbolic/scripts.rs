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
        self.while_paused(this, cx, id, |_, cx| {
            cx.background_spawn(async move {
                // Never interpolate project data, use a workspace directory or inherit the debuggee's environment.
                let mut command = Command::new(executable);
                command.arg(arg).env_clear().env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin").env("LANG", "en_US.UTF-8").current_dir("/");
                let (stdout, stderr) = crate::git_command::run_to_end(command, name, source, Some(Duration::from_secs(10)), 64 * 1024)
                    .map_err(|error| format!("{name} failed. {error}"))?;
                Ok(format!("{}{}", String::from_utf8_lossy(&stdout), stderr))
            })
        })?.await
    }
}
