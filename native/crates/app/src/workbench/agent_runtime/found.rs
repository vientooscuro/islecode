//! Which agents this computer has: the CLIs that are installed and the local servers that run on their usual ports. The
//! search asks this computer alone and sends no chat anywhere.
use super::*;
use std::net::{Ipv4Addr, SocketAddr, TcpStream};

/// The ports Ollama and LM Studio choose by themselves.
const USUAL: [(&str, u16); 2] = [("Ollama", 11434), ("LM Studio", 1234)];
const KNOCK: Duration = Duration::from_millis(300);

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(in crate::workbench) struct Found {
    /// The providers whose CLI is there.
    pub installed: Vec<Provider>,
    pub servers: Vec<Server>,
}

/// The servers a chat may name although nothing answers there now.
pub(in crate::workbench) fn usual_servers() -> Vec<Server> {
    let addresses = USUAL.iter().map(|(name, port)| ((*name).to_owned(), format!("http://localhost:{port}").into())).collect();
    servers(&Value::Object(addresses))
}

/// Looks for the CLIs, and with `ports` for the servers.
pub(in crate::workbench) fn look(clis: &[(Provider, Cli)], ports: bool) -> Found {
    let installed = clis.iter().filter(|(provider, cli)| provider.executable(cli).is_ok()).map(|(provider, _)| *provider).collect();
    let servers = if ports { usual_servers() } else { Vec::new() };
    let answers = |server: &Server| {
        let port = server.port()?;
        // Nothing listens on most computers, which this finds out at once.
        TcpStream::connect_timeout(&SocketAddr::from((Ipv4Addr::LOCALHOST, port)), KNOCK).ok()?;
        // Another program can have the port.
        server.models().ok()
    };
    let answers = thread::scope(|scope| {
        let asked: Vec<_> = servers.iter().map(|server| scope.spawn(|| answers(server).is_some())).collect();
        asked.into_iter().map(|asked| asked.join().unwrap_or(false)).collect::<Vec<_>>()
    });
    Found { installed, servers: servers.into_iter().zip(answers).filter_map(|(server, answers)| answers.then_some(server)).collect() }
}

/// The servers of the settings, then those found beside them. An address counts once, under the user's own name.
pub(in crate::workbench) fn join(mut configured: Vec<Server>, others: impl IntoIterator<Item = Server>) -> Vec<Server> {
    for server in others {
        if !configured.iter().any(|known| known.same_address(&server)) {
            configured.push(server);
        }
    }
    configured
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_found_server_joins_those_of_the_settings_once() {
        let names = |servers: &[Server]| servers.iter().map(|server| server.name.clone()).collect::<Vec<_>>();
        let usual = usual_servers();
        assert_eq!(names(&usual).len(), 2);
        let own = servers(&json!({ "My Ollama": "http://127.0.0.1:11434/v1" }));
        let mut joined = names(&join(own, usual.clone()));
        joined.sort_unstable();
        assert_eq!(joined, ["LM Studio", "My Ollama"]);
        // The same name and address give the models the same IDs, found or entered.
        let entered = servers(&json!({ "Ollama": "http://localhost:11434" }));
        assert!(usual.contains(&entered[0]));
    }

    #[test]
    fn a_missing_cli_is_not_installed() {
        let cli = Cli { prefer_extension: true, ..Default::default() };
        assert_eq!(look(&[(Provider::Claude, cli)], false), Found::default());
    }
}
