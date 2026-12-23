//! IsleCode as an MCP server for agents outside of it. `code mcp` (cli.rs) is what such an agent starts: a bridge that
//! speaks MCP on its standard streams (mcp/bridge.rs) and passes each request over a socket to the running app
//! (mcp/server.rs). The app looks for the window whose folder holds the agent's, and the grants of that project decide
//! (workbench/outside_access.rs). Nothing listens while `rscode.agents.mcpServer.enabled` is off.
//!
//! A request is one connection: one line of JSON each way. So a restart of the app needs no care in the bridge, and no
//! client holds a thread for longer than one answer.

use std::path::{Path, PathBuf};
use std::sync::mpsc::Sender;
use std::thread::JoinHandle;

use futures::StreamExt;
use futures::channel::mpsc::UnboundedReceiver;
use gpui::{App, AppContext, EntityId, Task};
use serde_json::{Value, json};

use crate::workbench::outside_access;

pub(crate) mod bridge;
#[cfg(unix)]
mod peer;
pub(crate) mod server;
pub(crate) mod tools;

use tools::Access;

pub(crate) const ENABLED: &str = "rscode.agents.mcpServer.enabled";
/// The form of the lines between the bridge and the app. An agent can run the bridge of an older version.
const PROTOCOL: u64 = 1;
const OFF: &str = "Agents outside of IsleCode are switched off. The user can turn on the setting rscode.agents.mcpServer.enabled.";
pub(crate) const CLOSED: &str = "The project was closed in IsleCode.";

/// A request of a client, whose thread waits for the reply.
pub(crate) struct Ask {
    /// The client says where it runs. It proves nothing: trust and the grants of that project decide.
    pub folder: PathBuf,
    pub client: String,
    pub request: Request,
    pub reply: Sender<Reply>,
}

pub(crate) enum Request {
    /// Which tools there are, which every reply says.
    Tools,
    Call { tool: String, arguments: Value },
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Reply {
    pub text: String,
    pub failed: bool,
    /// None where no project answered, so nobody takes it for a change of the grants.
    pub access: Option<Access>,
}

impl Reply {
    pub fn failed(text: impl Into<String>) -> Reply {
        Reply { text: text.into(), failed: true, access: None }
    }

    fn to_json(&self) -> Value {
        json!({ "protocol": PROTOCOL, "text": self.text, "failed": self.failed, "tools": self.access.map(Access::definitions) })
    }
}

/// A project of a window.
pub(crate) struct Place {
    pub id: EntityId,
    /// Each folder and whether it is trusted.
    pub folders: Vec<(PathBuf, bool)>,
}

/// The socket of the instance with this user data: in a folder of the user's alone, beside the runtime files on Linux.
pub(crate) fn socket_path(user_data: &Path) -> PathBuf {
    if cfg!(windows) {
        return PathBuf::from(format!(r"\\.\pipe\{}-islecode-mcp", crate::launch::socket_scope(user_data)));
    }
    unix_socket_path(user_data, crate::launch::runtime_dir().as_deref())
}

fn unix_socket_path(user_data: &Path, runtime: Option<&Path>) -> PathBuf {
    let folder = match runtime {
        Some(dir) => dir.join(format!("islecode-mcp-{}", crate::launch::socket_scope(user_data))),
        None => user_data.join("mcp-server"),
    };
    folder.join("app.sock")
}

/// Where the bridge looks. Codex starts servers without XDG_RUNTIME_DIR, so its usual place counts too.
pub(crate) fn bridge_sockets(user_data: &Path) -> Vec<PathBuf> {
    #[cfg_attr(not(target_os = "linux"), expect(unused_mut, reason = "one place elsewhere"))]
    let mut sockets = vec![socket_path(user_data)];
    #[cfg(target_os = "linux")]
    if crate::launch::runtime_dir().is_none() {
        sockets.push(unix_socket_path(user_data, Some(&PathBuf::from(format!("/run/user/{}", peer::own_uid())))));
    }
    sockets
}

/// The one server of the app, for all of its windows.
#[derive(Default)]
struct Service {
    running: Option<(server::Server, Task<()>)>,
    /// The thread of the last one, which still has the socket for a moment.
    last: Option<JoinHandle<()>>,
}

impl gpui::Global for Service {}

/// Follows the setting: a window calls it when it opens and when the setting changed.
pub(crate) fn set_enabled(enabled: bool, user_data: &Path, cx: &mut App) {
    let service = cx.default_global::<Service>();
    if enabled == service.running.is_some() {
        return;
    }
    if !enabled {
        service.last = service.running.take().map(|(server, _)| server.stop());
        return;
    }
    let (server, asks) = server::Server::start(socket_path(user_data), server::LIMITS, service.last.take());
    let task = handle(asks, cx);
    cx.default_global::<Service>().running = Some((server, task));
}

fn handle(mut asks: UnboundedReceiver<Ask>, cx: &mut App) -> Task<()> {
    cx.spawn(async move |cx| {
        while let Some(ask) = asks.next().await {
            cx.update(|cx| answer(ask, cx)).detach();
        }
    })
}

/// Looks for the project of the client's folder and lets it answer. The disk is asked in the background.
pub(crate) fn answer(ask: Ask, cx: &mut App) -> Task<()> {
    let places = outside_access::places(cx);
    cx.spawn(async move |cx| {
        let Ask { folder, client, request, reply } = ask;
        let found = cx.background_spawn(async move { find(&places, &folder) }).await;
        let answer = match found {
            Err(reason) => Reply::failed(reason),
            Ok((id, root)) => match cx.update(|cx| outside_access::request(id, root, client, request, cx)) {
                Some(answer) => answer.await,
                None => Reply::failed(CLOSED),
            },
        };
        let _ = reply.send(answer);
    })
}

/// A project's folder as the project names it and without links.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Root {
    pub path: PathBuf,
    pub real: PathBuf,
}

/// The project whose trusted folder holds `folder`, and that folder. Of several the innermost, then the first. Both
/// sides are compared without links.
fn find(places: &[Place], folder: &Path) -> Result<(EntityId, Root), String> {
    let shown = folder.display();
    let real = folder.canonicalize().ok().filter(|real| folder.is_absolute() && real.is_dir()).ok_or("The folder of the agent does not exist.")?;
    let (mut best, mut untrusted): (Option<(EntityId, Root)>, bool) = (None, false);
    for (id, root, trusted) in places.iter().flat_map(|place| place.folders.iter().map(|(root, trusted)| (place.id, root, *trusted))) {
        let Some(inside) = root.canonicalize().ok().filter(|root| real.starts_with(root)) else { continue };
        if !trusted {
            untrusted = true;
        } else if best.as_ref().is_none_or(|(_, best)| inside.components().count() > best.real.components().count()) {
            best = Some((id, Root { path: root.clone(), real: inside }));
        }
    }
    match best {
        Some(best) => Ok(best),
        None if untrusted => Err(format!("The user has not trusted the project of {shown} in IsleCode. Ask them to trust it first.")),
        None => Err(format!("No window of IsleCode has the project of {shown} open. Ask the user to open it in IsleCode.")),
    }
}

#[cfg(test)]
mod tests;
