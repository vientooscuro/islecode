//! The plan of a slow query. The database makes it without running the query, and it goes to the provider as rows do:
//! after the user agreed, because it repeats the values of the query.
use super::super::project::{Ask, Share, Told};
use super::*;

fn plan_text(reply: &Value) -> Told {
    let mut text = String::from("An estimate of the planner. The query did not run.\n");
    match reply.get("tables") {
        Some(Value::Array(tables)) => {
            for table in tables {
                let count = |key: &str, unit: &str| table[key].as_f64().map_or_else(|| format!("{unit} unknown"), |count| format!("about {count} {unit}"));
                text.push_str(&format!("{}: {}, {}", object_name(table), count("rows", "rows"), count("bytes", "bytes")));
                if table["indexBytes"].is_number() {
                    text.push_str(&format!(", {}", count("indexBytes", "bytes of indexes")));
                }
                if let Some(indexes) = table["indexes"].as_array() {
                    let indexes: Vec<_> = indexes.iter().filter_map(Value::as_str).collect();
                    text.push_str(&if indexes.is_empty() { ", no indexes".into() } else { format!(", indexes: {}", indexes.join("; ")) });
                }
                text.push('\n');
            }
        }
        Some(_) => text.push_str("This login may not see the sizes of the tables.\n"),
        None => (),
    }
    let plan = &reply["plan"];
    text.push_str(&plan.as_str().map_or_else(|| plan.to_string(), str::to_owned));
    bounded(crate::secret_text::mask(&text).into_owned(), false).into()
}

impl Workbench {
    /// Lets the extension refuse the query first, as for a query that runs. `item` alone is a stored UserView.
    pub(super) fn agent_explain_request(
        &mut self,
        key: &str,
        worker: &Arc<AtomicBool>,
        source: Source,
        text: String,
        item: Option<Value>,
        tables: bool,
        reply: Sender<String>,
        cx: &mut Context<Self>,
    ) {
        let name = item.as_ref().map(object_name);
        let subject = if text.is_empty() { name.clone().unwrap_or_default() } else { "this query".into() };
        let ask = Ask {
            title: name.map_or_else(|| "Explain Query".into(), |name| format!("Explain · {name}")),
            code: (!text.is_empty()).then(|| text.clone()),
            sentence: format!(
                "Sends the plan of {subject}{} to {}. The query does not run. A plan can hold values from the query.",
                if tables { " and the estimated sizes and the indexes of its tables" } else { "" },
                self.agent_at_work(key)
            ),
        };
        let mut request = json!({ "type": "explain", "source": source.id, "tables": tables });
        if let Some(item) = item {
            request["item"] = item;
        }
        if !text.is_empty() {
            request["text"] = text.clone().into();
        }
        let share = Share { request: request.clone(), button: "Share Plan", format: Box::new(plan_text) };
        if text.is_empty() {
            return self.share_agent_data(key, worker, source, ask, share, reply, cx);
        }
        request["type"] = "check".into();
        request["explain"] = true.into();
        let answered = self.call_agent_data(request);
        let limit = cx.background_executor().timer(SOURCES_TIMEOUT);
        let (key, worker) = (key.to_owned(), worker.clone());
        cx.spawn(async move |wb, cx| {
            let checked = answer(answered, limit).await;
            let _ = wb.update(cx, |wb, cx| match checked {
                Ok(_) => wb.share_agent_data(&key, &worker, source, ask, share, reply, cx),
                Err(failure) => {
                    let (error, hint) = failure.into_texts();
                    wb.agent_step(&key, &worker, Step::new(StepKind::Data, "Explain Blocked").detail(text).failed(error), cx);
                    let _ = reply.send(format!("Query refused: {hint}"));
                }
            });
        })
        .detach();
    }
}

#[cfg(test)]
mod tests;
