//! A project tab left in the background stops its extension host, and with it the language servers and agents the
//! extensions run, after `rscode.projectTabs.suspendAfter` minutes. The next look at the tab starts the host again, as
//! Restart Extension Host does. A tab whose host still does or shows something keeps it.

use std::time::Duration;

use gpui::{Context, Task, Window};

use super::Workbench;

/// Minutes, 0 to never stop it.
const SETTING: &str = "rscode.projectTabs.suspendAfter";
/// A busy tab is asked again this often.
const RETRY: Duration = Duration::from_secs(60);

#[derive(Default)]
pub(super) enum HostSleep {
    #[default]
    Awake,
    Waiting { _timer: Task<()> },
    /// `stop_extension_hosts` drains the extensions' locks: dropping it halfway would leave them closed.
    Stopping { _stop: Task<()> },
    /// The stopped host's number.
    Asleep(u32),
}

impl Workbench {
    /// The tab went to the background.
    pub(super) fn schedule_host_sleep(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !matches!(self.host_sleep, HostSleep::Awake | HostSleep::Waiting { .. }) {
            return;
        }
        let minutes = self.setting(SETTING).as_u64().unwrap_or(0);
        if minutes == 0 {
            self.host_sleep = HostSleep::Awake;
            return;
        }
        let timer = cx.spawn_in(window, async move |workbench, cx| {
            let mut wait = Duration::from_secs(minutes * 60);
            loop {
                cx.background_executor().timer(wait).await;
                wait = RETRY;
                let slept = workbench.update_in(cx, |workbench, window, cx| {
                    let idle = !Self::owns_window_focus(window, cx) && !workbench.host_in_use();
                    if idle {
                        workbench.sleep_host(window, cx);
                    }
                    idle
                });
                if !matches!(slept, Ok(false)) {
                    return;
                }
            }
        });
        self.host_sleep = HostSleep::Waiting { _timer: timer };
    }

    fn sleep_host(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let stopped = self.stop_extension_hosts("The project is in the background", window, cx);
        let stop = cx.spawn_in(window, async move |workbench, cx| {
            let stopped = stopped.await;
            let _ = workbench.update_in(cx, |workbench, window, cx| {
                workbench.host_sleep = if stopped { HostSleep::Asleep(workbench.extension_host_starts) } else { HostSleep::Awake };
                // The tab was shown while the host stopped.
                if Self::owns_window_focus(window, cx) {
                    workbench.wake_host(window, cx);
                }
            });
        });
        self.host_sleep = HostSleep::Stopping { _stop: stop };
    }

    /// The tab shows again.
    pub(super) fn wake_host(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        match self.host_sleep {
            HostSleep::Stopping { .. } => {}
            HostSleep::Asleep(start) => {
                self.host_sleep = HostSleep::Awake;
                // A profile switch or an installed extension may have started one since.
                if self.extension_host_stopped == Some(start) && self.extension_host_starts == start {
                    self.start_extension_hosts(window, cx);
                }
            }
            HostSleep::Awake | HostSleep::Waiting { .. } => self.host_sleep = HostSleep::Awake,
        }
    }

    /// Whether stopping the host would end or lose something: what vetoes its restart (`stop_extension_hosts`), a
    /// webview (an agent may work behind it), a task, a test run, or a terminal or page an extension runs.
    fn host_in_use(&self) -> bool {
        self.extension_development
            || !self.host.started
            || self.lifecycle.shutting_down
            || self.is_starting_project()
            || self.is_building_project()
            || !self.debug.sessions.is_empty()
            || !self.tasks.active.is_empty()
            || self.testing.is_running()
            || self.agent_chat.running() > 0
            || !self.webview_panels.panels.is_empty()
            || !self.webview_panels.insets.is_empty()
            || self.webview_panels.custom_editors.documents.iter().next().is_some()
            || !self.host.notebooks.models.is_empty()
            || self.ozma.iter().next().is_some()
            || !self.database_pages.is_empty()
            || self.terminal_view.instances.iter().any(|instance| instance.launch.extension_pty)
    }
}

#[cfg(test)]
mod tests;
