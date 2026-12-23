//! The databases of a project for agents outside of IsleCode (`outside_access`): only those the user allowed for the
//! whole project in a chat, never a production one, and by the same three guards against a write.
use super::data::{Failure, REQUEST_TIMEOUT, SOURCES_TIMEOUT, answer};
use super::*;
use crate::workbench::outside_access::{Answer, labelled, masked};
use agent_runtime::{Query, Source, check_query};
use gpui::Task;
use serde_json::{Value, json};

const TAKEN_BACK: &str = "The user no longer opens this database to agents.";

impl Workbench {
    pub(in crate::workbench) fn outside_sources(&self) -> Vec<Source> {
        if !self.workspace_trust.is_trusted() {
            return Vec::new();
        }
        let known = self.agent_chat.project.iter().map(|known| known.source());
        known.filter(|source| self.agent_reads_granted(std::slice::from_ref(source))).cloned().collect()
    }

    pub(in crate::workbench) fn outside_query(&mut self, arguments: &Value, cx: &mut Context<Self>) -> Result<Task<Answer>, String> {
        let sources = self.outside_sources();
        let text = |key: &str| arguments[key].as_str().map(str::trim).filter(|text| !text.is_empty());
        let named = text("source").map(|name| sources.iter().filter(|source| source.name == name).collect::<Vec<_>>());
        let source = match (text("query"), named.unwrap_or_else(|| sources.iter().collect()).as_slice()) {
            (Some(_), [source]) => (*source).clone(),
            _ => {
                let list: Vec<_> = sources.iter().map(|source| json!({ "source": source.name, "engine": source.engine_label() })).collect();
                return Ok(Task::ready(Ok(labelled(&masked(json!({ "databases": list, "note": "Name one in source and give a query." }))))));
            }
        };
        let query = Query {
            text: text("query").unwrap_or_default().replace("\r\n", "\n"),
            item: (source.engine == "mongodb").then(|| text("collection").map(str::to_owned).ok_or("Name the MongoDB collection.")).transpose()?,
            show: Default::default(),
            inputs: Vec::new(),
        };
        let sources = vec![source];
        check_query(&query, &sources)?;
        let checked = self.call_agent_check(&sources, &query);
        let limit = cx.background_executor().timer(SOURCES_TIMEOUT);
        let told = |failure: Failure| format!("The query failed: {}", crate::secret_text::mask(&failure.into_texts().0));
        Ok(cx.spawn(async move |wb, cx| {
            answer(checked, limit).await.map_err(told)?;
            let id = new_key();
            let run = wb.update(cx, |wb, cx| {
                let limit = cx.background_executor().timer(REQUEST_TIMEOUT);
                wb.agent_reads_granted(&sources).then(|| (wb.call_agent_query(&sources, &query, &id), limit))
            });
            let Some((answered, limit)) = run.ok().flatten() else { return Err(TAKEN_BACK.into()) };
            let result = answer(answered, limit).await;
            let granted = wb.update(cx, |wb, _| {
                if matches!(result, Err(Failure::Abandoned)) {
                    wb.cancel_agent_query(&sources, &id);
                }
                wb.agent_reads_granted(&sources)
            });
            if !granted.unwrap_or_default() {
                return Err(TAKEN_BACK.into());
            }
            let value = result.map_err(told)?;
            cx.background_spawn(async move {
                let rows = card::Loaded::new(value, &query)?.feedback(&query, true);
                let rows = serde_json::from_str(&rows).map_err(|_| "The answer of the database could not be read.")?;
                Ok(labelled(&masked(rows)))
            })
            .await
        }))
    }
}

#[cfg(test)]
mod tests;
