//! The two tools that do something: showing a file, and running tests after the user agreed to these very tests.

use futures::future::{Either, select};
use gpui::{AppContext, Context, Task, Window};
use serde_json::{Value, json};

use super::super::Workbench;
use super::super::agent_tree::attachment_path_allowed;
use super::{Answer, Caller, DECIDE};
use crate::mcp::CLOSED;
use crate::mcp::tools::Tool;
use crate::testing::{GROUP_RUN, default_profile};

const SHOWN_TESTS: usize = 15;

impl Workbench {
    pub(super) fn outside_show_file(&mut self, caller: &Caller, arguments: &Value, window: &mut Window, cx: &mut Context<Self>) -> Result<Task<Answer>, String> {
        let file = self.outside_path(caller, arguments)?;
        let number = |key: &str| arguments[key].as_u64().unwrap_or(1).clamp(1, u64::from(u32::MAX));
        let (line, column, caller) = (number("line"), number("column"), caller.clone());
        Ok(cx.spawn_in(window, async move |workbench, cx| {
            let checked = file.clone();
            if !cx.background_spawn(async move { attachment_path_allowed(&checked.root, &checked.path) }).await {
                return Err("IsleCode does not show this file: it is not there, or it is reached through a link.".into());
            }
            let gone = |_| CLOSED.to_owned();
            let shown = workbench.update_in(cx, |workbench, window, cx| {
                workbench.outside_permits(Tool::OpenFile, &caller)?;
                let selection = json!({ "startLineNumber": line, "startColumn": column, "endLineNumber": line, "endColumn": column });
                let (sender, shown) = futures::channel::oneshot::channel();
                // The user may be typing elsewhere.
                let options = json!({ "selection": selection, "selectionRevealType": 1, "preserveFocus": true });
                workbench.open_code_editor(&crate::editor::uri_value("file", &file.path), options, window, cx, move |_, opened, _, _| {
                    let _ = sender.send(opened);
                });
                Ok::<_, String>(shown)
            });
            match shown.map_err(gone)??.await {
                Ok(true) => Ok("Shown to the user.".into()),
                _ => Err("IsleCode could not open the file.".into()),
            }
        }))
    }

    /// The tests the agent means, without those a chosen one holds.
    fn outside_tests(&self, caller: &Caller, arguments: &Value) -> Result<Vec<String>, String> {
        let collection = &self.testing.collection;
        let name = arguments["name"].as_str().map(str::trim).filter(|name| !name.is_empty());
        let mut ids: Vec<String> = match (arguments["path"].is_null(), name) {
            (true, None) => collection.roots.clone(),
            (all_files, name) => {
                let path = if all_files { None } else { Some(self.outside_path(caller, arguments)?.path.to_string_lossy().into_owned()) };
                let means = |test: &crate::testing::TestItem| name.is_none_or(|name| test.label() == name) && path.as_ref().is_none_or(|path| test.path().as_ref() == Some(path));
                collection.items.values().filter(|test| means(test)).map(|test| test.id.clone()).collect()
            }
        };
        let chosen: std::collections::HashSet<String> = ids.iter().cloned().collect();
        ids.retain(|id| {
            let mut above = crate::testing::parent_id(id);
            while let Some(parent) = above.filter(|parent| !chosen.contains(*parent)) {
                above = crate::testing::parent_id(parent);
            }
            above.is_none() && default_profile(&self.testing.profiles, GROUP_RUN, &collection.items[id]).is_some()
        });
        ids.sort_unstable();
        Ok(ids)
    }

    pub(super) fn outside_run_tests(&mut self, caller: &Caller, arguments: &Value, window: &mut Window, cx: &mut Context<Self>) -> Result<Task<Answer>, String> {
        if self.outside.asking_tests {
            return Err("Another question about running tests waits for the user in IsleCode.".into());
        }
        let ids = self.outside_tests(caller, arguments)?;
        if ids.is_empty() {
            return Err("IsleCode's test explorer has no such tests to run.".into());
        }
        let shown: Vec<String> = ids.iter().take(SHOWN_TESTS).map(|id| self.outside_test_name(id)).collect();
        let more = ids.len() - shown.len();
        let more = if more > 0 { format!("\n…and {more} more") } else { String::new() };
        let detail = format!("{} asks to run in {}:\n\n{}{more}\n\nTests run code of the project.", caller.client, caller.root.path.display(), shown.join("\n"));
        self.outside.asking_tests = true;
        let answer = crate::dialog::ask_unprompted(window, "Run These Tests for an Agent?", &detail, &["Run Tests", "Do Not Run"], None, cx);
        let caller = caller.clone();
        // On its own, so that a late yes still runs what the user read.
        let started = cx.spawn_in(window, async move |workbench, cx| {
            let allowed = matches!(answer.await, Ok((0, _)));
            let started = workbench.update_in(cx, |workbench, window, cx| {
                workbench.outside.asking_tests = false;
                if !allowed {
                    return Err("The user did not allow this run. Do not ask for it again.".to_owned());
                }
                workbench.outside_permits(Tool::RunTests, &caller)?;
                workbench.run_tests(&ids, None, GROUP_RUN, window, cx).map(|_| cx.notify()).ok_or_else(|| "The tests are gone from the test explorer.".to_owned())
            });
            started.unwrap_or_else(|_| Err(CLOSED.into()))
        });
        let (sender, receiver) = futures::channel::oneshot::channel();
        cx.spawn(async move |_, _| drop(sender.send(started.await))).detach();
        let limit = cx.background_executor().timer(DECIDE);
        Ok(cx.background_spawn(async move {
            match select(receiver, limit).await {
                Either::Left((Ok(started), _)) => started.map(|()| "The tests run. Read test_results until it says finished.".into()),
                Either::Left(_) => Err(CLOSED.into()),
                Either::Right(_) => Err("The user has not answered yet. If they allow it, the tests run, and test_results shows them.".into()),
            }
        }))
    }

    /// One line of the question: the names from the controller down and the file. A project can name a test at will.
    pub(super) fn outside_test_name(&self, id: &str) -> String {
        let items = &self.testing.collection.items;
        let mut names = Vec::new();
        let mut next = Some(id);
        while let Some(item) = next.and_then(|id| items.get(id)) {
            names.push(item.label());
            next = crate::testing::parent_id(&item.id);
        }
        names.reverse();
        let file = items[id].path().and_then(|path| Some(format!(" ({})", std::path::Path::new(&path).file_name()?.to_string_lossy()))).unwrap_or_default();
        let line: String = format!("{}{file}", names.join(" > ")).chars().filter(|c| !super::super::agent_runtime::hidden(*c) && *c != '\n').take(160).collect();
        format!("• {line}")
    }
}
