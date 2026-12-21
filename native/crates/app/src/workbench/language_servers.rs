//! Offer the existing extensions first chance at onLanguage. The application catalog is
//! the only source of unattended installs, including for languages registered by plugins.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::{Arc, LazyLock, Weak};
use std::time::{Duration, Instant};

use anyhow::ensure;
use config::configuration::Configuration;
use exthost::extension_management::Job;
use exthost::stores::{GalleryExtension, Origin, StoreKind, Stores, VerifiedVsix, Verify};
use futures::lock::Mutex;
use gpui::{AppContext, AsyncApp, Context, Global, WeakEntity};
use serde::Deserialize;
use serde_json::Value;

use super::{Workbench, goto_symbol::DEFINITION};
use super::editor_message::MessagePart;
use crate::editor::OpenEditor;
use crate::extension_enablement::{Enablement, Identifier};
use crate::language_features::Candidate;

const STORE: &str = "open-vsx";
const AUTO_INSTALL: &str = "rscode.languageServers.autoInstall";
const ASSOCIATIONS: &str = "rscode.languageServers.associations";

#[cfg(test)]
mod tests;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Entry {
    languages: Vec<String>,
    uuid: String,
    publisher_id: String,
    #[serde(default)]
    dependencies: Vec<String>,
}

static CATALOG: LazyLock<HashMap<String, Entry>> = LazyLock::new(|| {
    serde_json::from_str(include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../port/language-servers.json"))).expect("language server catalog")
});

/// Ignore workspace settings, layout overrides and configuration defaults contributed by extensions.
fn preference(configuration: &Configuration, key: &str) -> Option<Value> {
    let setting = configuration.inspect(key, &Default::default());
    setting.policy_value.or(setting.user_local.value).or(setting.application.value)
}

fn server_for(language: &str, configuration: &Configuration) -> Option<&'static str> {
    if preference(configuration, AUTO_INSTALL).is_some_and(|value| value != true) {
        return None;
    }
    if let Some(associations) = preference(configuration, ASSOCIATIONS)
        && let Some(choice) = associations.get(language)
    {
        let (id, entry) = CATALOG.get_key_value(&choice.as_str()?.to_ascii_lowercase())?;
        return (!entry.languages.is_empty()).then_some(id);
    }
    CATALOG.iter().find(|(_, entry)| entry.languages.iter().any(|id| id == language)).map(|(id, _)| id.as_str())
}

fn trusted_store(stores: &Stores) -> bool {
    stores.get(STORE).is_some_and(|store| {
        store.enabled && store.origin == Origin::Product && store.kind == StoreKind::VsCode && store.verify == Verify::Gallery && store.url == "https://open-vsx.org/vscode/gallery"
    })
}

/// allowedExtensionsService.ts isAllowed. Only stable public versions are eligible.
fn allowed(rules: Option<&Value>, id: &str, candidate: Option<&GalleryExtension>) -> bool {
    let Some(rules) = rules else { return true };
    if rules == "*" {
        return true;
    }
    let Some(entries) = rules.as_object() else { return false };
    let find = |key: &str| entries.iter().find(|(k, _)| k.eq_ignore_ascii_case(key)).map(|(_, v)| v);
    let publisher = id.split_once('.').map_or(id, |(name, _)| name);
    if let Some(rule) = find(id).or_else(|| find(publisher)) {
        return rule == true || rule == "stable" || rule.as_array().is_some_and(|versions| {
            versions.iter().filter_map(Value::as_str).any(|value| {
                let (version, platform) = value.split_once('@').map_or((value, None), |(v, p)| (v, Some(p)));
                candidate.is_none_or(|ext| ext.version == version && (ext.target_platform == exthost::stores::UNIVERSAL || platform.is_none_or(|p| p == ext.target_platform)))
            })
        });
    }
    find("*").is_some_and(|value| value == true)
}

fn approved(id: &str, extension: &GalleryExtension) -> bool {
    let Some(entry) = CATALOG.get(id) else { return false };
    extension.store == STORE
        && extension.id.eq_ignore_ascii_case(id)
        && extension.uuid.eq_ignore_ascii_case(&entry.uuid)
        && extension.publisher_id.eq_ignore_ascii_case(&entry.publisher_id)
        && !extension.blocked && !extension.private && !extension.is_pre_release_version
        && extension.is_signed && extension.signature.is_some() && extension.public_key.is_some()
        && extension.dependencies.len() == entry.dependencies.len()
        && entry.dependencies.iter().all(|id| extension.dependencies.iter().any(|dep| dep.eq_ignore_ascii_case(id)))
}

#[derive(Default)]
pub(super) struct LanguageServers {
    states: HashMap<String, State>,
    /// The window is the sole owner. Revocation also reaches jobs already extracting on the host thread.
    permit: Arc<()>,
}

enum State {
    Checked,
    Activating,
    Installing,
    Failed(Instant),
}

type Profiles = Rc<Mutex<HashSet<PathBuf>>>;

/// Only requests for the same extension share a download lock. The host serializes profile writes.
#[derive(Default)]
struct InstallQueues(HashMap<(PathBuf, &'static str), Profiles>);

impl Global for InstallQueues {}

struct Request {
    language: String,
    server: &'static str,
    start: u32,
    profile: PathBuf,
    permit: Weak<()>,
}

struct Download {
    stores: Stores,
    cache: PathBuf,
    rules: Option<Value>,
    ids: Vec<&'static str>,
}

impl Download {
    fn fetch(self) -> anyhow::Result<Vec<(VerifiedVsix, GalleryExtension)>> {
        let mut downloads = Vec::new();
        for id in self.ids {
            let extension = self.stores.installable_extension(id, None, false, Some(STORE))?;
            ensure!(approved(id, &extension) && allowed(self.rules.as_ref(), id, Some(&extension)), "Unapproved language server extension '{id}'");
            // Never use Install Anyway or follow an extension pack for an unattended install.
            let package = self.stores.download_verified(&extension, &self.cache)?;
            downloads.push((package, extension));
        }
        Ok(downloads)
    }
}

impl Workbench {
    pub(super) fn missing_server_hint(&self, language: &str) -> MessagePart {
        let id = server_for(language, &self.settings.lock().unwrap().configuration);
        if matches!(self.language_servers.states.get(language), Some(State::Installing)) && let Some(id) = id {
            return MessagePart::text(format!(" Installing {id}…"));
        }
        let query = id.map_or_else(|| format!("@category:\"programming languages\" {}", self.languages.name(language)), |id| format!("@id:{id}"));
        MessagePart::link(" Search Extensions", "workbench.extensions.search", vec![Value::String(query)])
    }

    fn server_eligible(&self, editor: &OpenEditor) -> bool {
        let doc = editor.document();
        self.host.is_document(editor) && matches!(doc.scheme.as_str(), "file" | "untitled")
            && !doc.too_large_for_syncing && doc.open_error.is_none()
            && !matches!(doc.language_id.as_str(), "" | "plaintext")
    }

    fn new_server_language(&self, editor: &OpenEditor) -> Option<String> {
        if !self.host.started || self.extensions_viewlet.user.is_none() || !self.server_eligible(editor) {
            return None;
        }
        let doc = editor.document();
        match self.language_servers.states.get(&doc.language_id) {
            Some(State::Failed(at)) if at.elapsed() >= Duration::from_secs(30) => {}
            Some(_) => return None,
            None => {}
        }
        self.languages.is_registered(&doc.language_id).then(|| doc.language_id.clone())
    }

    pub(super) fn ensure_language_server(&mut self, cx: &mut Context<Self>) {
        if let Some(language) = self.editors.pane_editor().and_then(|editor| self.new_server_language(editor)) {
            self.request_language_server(language, cx);
        }
    }

    pub(super) fn ensure_language_for_model(&mut self, scheme: &str, path: &Path, cx: &mut Context<Self>) {
        if let Some(language) = self.editors.model(scheme, path).and_then(|editor| self.new_server_language(editor)) {
            self.request_language_server(language, cx);
        }
    }

    pub(super) fn refresh_language_servers(&mut self, cx: &mut Context<Self>) {
        self.language_servers = Default::default();
        self.ensure_open_language_servers(cx);
    }

    pub(super) fn ensure_open_language_servers(&mut self, cx: &mut Context<Self>) {
        let languages: HashSet<_> = self.editors.pane_editors().filter_map(|editor| self.new_server_language(editor)).collect();
        for language in languages {
            self.request_language_server(language, cx);
        }
    }

    fn request_language_server(&mut self, language: String, cx: &mut Context<Self>) {
        if !self.workspace_trust.is_trusted() {
            return;
        }
        self.language_servers.states.insert(language.clone(), State::Checked);
        let Some(server) = server_for(&language, &self.settings.lock().unwrap().configuration) else { return };
        let Some(user) = &self.extensions_viewlet.user else { return };
        if self.has_server(server) {
            return;
        }
        self.language_servers.states.insert(language.clone(), State::Activating);
        let request = Request { language, server, start: self.extension_host_starts, profile: user.extensions_file.clone(), permit: Arc::downgrade(&self.language_servers.permit) };
        let queue = cx.default_global::<InstallQueues>().0.entry((user.folder.clone(), server)).or_default().clone();
        let specific = self.host.activate_by_event(&format!("onLanguage:{}", request.language));
        let general = self.host.activate_by_event("onLanguage");
        cx.spawn(async move |wb, cx| {
            let (Ok(_), Ok(_)) = futures::join!(specific, general) else { return };
            let mut installed = queue.lock().await;
            let result = if installed.contains(&request.profile) { Ok(true) } else { request.run(&wb, cx).await };
            let _ = wb.update(cx, |wb, _| {
                if !request.current(wb) {
                    return;
                }
                let state = match result {
                    Ok(true) => {
                        installed.insert(request.profile);
                        State::Checked
                    }
                    // A file closed or a document-specific provider answered. Another file may still need a server.
                    Ok(false) => {
                        wb.language_servers.states.remove(&request.language);
                        return;
                    }
                    Err(error) => {
                        eprintln!("[language servers] {server}: {error:#}");
                        State::Failed(Instant::now())
                    }
                };
                wb.language_servers.states.insert(request.language, state);
            });
        }).detach();
    }

    /// Remember successful automatic installs as well, so removing one via the CLI sticks.
    pub(super) fn skip_removed_language_server(&self, id: &str) {
        let id = id.to_ascii_lowercase();
        if CATALOG.contains_key(&id) {
            self.profile_storage.lock().unwrap().set(&format!("languageServers.skip.{id}"), "true".into());
        }
    }

    fn has_server(&self, id: &str) -> bool {
        let viewlet = &self.extensions_viewlet;
        self.extensions.iter().chain(&viewlet.installed).any(|extension| extension.id.eq_ignore_ascii_case(id))
    }

    fn can_add_server(&self, id: &str) -> bool {
        let viewlet = &self.extensions_viewlet;
        if self.has_server(id) || viewlet.disabled_in_env.iter().chain(&viewlet.installing).chain(&viewlet.uninstalling).any(|other| other.eq_ignore_ascii_case(id)) {
            return false;
        }
        let mut profile = self.profile_storage.lock().unwrap();
        if profile.get(&format!("languageServers.skip.{id}")).is_some() {
            return false;
        }
        let mut workspace = self.workspace_storage.lock().unwrap();
        let enablement = Enablement { profile: &mut profile, workspace: self.folder.is_some().then_some(&mut *workspace), virtual_workspace: false };
        enablement.user_state(&Identifier { id: id.into(), uuid: Some(CATALOG[id].uuid.clone()) }).is_enabled()
    }

    fn server_download(&self, request: &Request) -> Option<Download> {
        let viewlet = &self.extensions_viewlet;
        if !request.current(self)
            || self.extension_development || self.development.is_some() || viewlet.disable_all_in_env || viewlet.bisect.is_some()
            || !trusted_store(&self.stores)
            || self.virtual_workspace_configuration().is_some()
        {
            return None;
        }
        let rules = {
            let settings = self.settings.lock().unwrap();
            if server_for(&request.language, &settings.configuration)? != request.server {
                return None;
            }
            preference(&settings.configuration, "extensions.allowed")
        };
        let missing = self.editors.pane_editors().any(|editor| {
            let doc = editor.document();
            doc.language_id == request.language && self.server_eligible(editor)
                && self.language_features.ordered(DEFINITION.register, &Candidate { uri: &doc.uri(), language: &request.language }).is_empty()
        });
        if !missing {
            return None;
        }
        let mut ids = Vec::new();
        for dependency in &CATALOG[request.server].dependencies {
            if self.extensions.iter().any(|ext| ext.id.eq_ignore_ascii_case(dependency)) {
                continue;
            }
            // A built-in dependency must already be running. Only catalogued dependencies can be installed.
            let (id, _) = CATALOG.get_key_value(dependency)?;
            ids.push(id.as_str());
        }
        ids.push(request.server);
        if !ids.iter().all(|id| allowed(rules.as_ref(), id, None) && self.can_add_server(id)) {
            return None;
        }
        Some(Download { stores: self.stores.clone(), cache: self.download_settings().0, rules, ids })
    }
}

impl Request {
    fn current(&self, wb: &Workbench) -> bool {
        self.permit.strong_count() != 0 && wb.host.started && wb.is_current_host(self.start) && wb.workspace_trust.is_trusted()
            && wb.extensions_viewlet.user.as_ref().is_some_and(|user| user.extensions_file == self.profile)
    }

    async fn run(&self, wb: &WeakEntity<Workbench>, cx: &mut AsyncApp) -> anyhow::Result<bool> {
        let Some(download) = wb.update(cx, |wb, _| {
            let download = wb.server_download(self)?;
            wb.language_servers.states.insert(self.language.clone(), State::Installing);
            Some(download)
        })? else { return Ok(false) };
        let files = cx.background_spawn(async move { download.fetch() }).await?;
        for (package, extension) in files {
            // A provider can register, a window can lose trust or a different profile can take
            // over while a VSIX is downloading. Install each dependency only after its predecessor.
            let installed = extension.id.clone();
            let reply = wb.read_with(cx, |wb, _| {
                let current = wb.server_download(self)?;
                let id = current.ids.first()?;
                (extension.id.eq_ignore_ascii_case(id) && allowed(current.rules.as_ref(), id, Some(&extension)))
                    .then(|| wb.host.run_extensions(Job::InstallLanguageServer(package, Box::new(extension), self.permit.clone())))
            })?;
            let Some(reply) = reply else { return Ok(false) };
            let running = reply.await?.map_err(anyhow::Error::msg)?;
            let applied = wb.update(cx, |wb, cx| {
                if !self.current(wb) {
                    return false;
                }
                wb.skip_removed_language_server(&installed);
                wb.set_running_extensions(running, cx);
                true
            })?;
            if !applied {
                return Ok(false);
            }
        }
        Ok(true)
    }
}
