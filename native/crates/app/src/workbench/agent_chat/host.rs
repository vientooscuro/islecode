//! What the window does for an agent: it builds, tests, takes pictures of the simulator and reads the debugger.
use super::agent_runtime::{HostCall, HostReply, HostTool};
use super::*;
use std::sync::mpsc::Sender;

impl Workbench {
    /// The actions that can work in this chat now.
    pub(super) fn agent_host_tools(&self, _session: &Session) -> Vec<HostTool> {
        Vec::new()
    }

    /// `agent_message` checked that `worker` still runs in this chat. A dropped reply ends the turn.
    pub(super) fn agent_host_request(&mut self, _key: &str, _worker: &Arc<AtomicBool>, call: HostCall, reply: Sender<HostReply>, _cx: &mut Context<Self>) {
        let _ = reply.send(HostReply::failed(format!("{:?} is not available here.", call.tool)));
    }
}
