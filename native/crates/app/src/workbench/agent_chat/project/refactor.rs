//! One change over the code of several Ozma objects. It is prepared and checked as a whole, the user reads the
//! difference of each object and picks which to publish, and those go to the server in one transaction.
use super::super::data::GONE;
use super::*;
use agent_runtime::Edited;
use diff::{DiffOptions, compute_diff};
use gpui::{FontWeight, Role, Toggled};

/// The differences up to so many lines are open from the start.
const OPEN_LINES: usize = 120;
/// What one difference draws at most. More than this, and a line longer than that, is cut with a note.
const DRAWN_LINES: usize = 1000;
const DRAWN_LINE: usize = 2000;

pub(super) struct Object {
    name: String,
    /// `{ schema, name, kind }` as the server's list has it.
    item: Value,
    /// Of the code the change was made from.
    revision: Value,
    text: String,
    patch: String,
    added: usize,
    gone: usize,
    /// The login may not ask the server to check code.
    unchecked: bool,
    pub(super) chosen: bool,
    open: bool,
}

fn count(objects: usize) -> String {
    if objects == 1 { "1 Object".into() } else { format!("{objects} Objects") }
}

/// The changed lines with a few around them, marked as in a patch, and how many are new and gone.
fn patch(before: &str, after: &str) -> (String, usize, usize) {
    let lines = |text: &str| text.split('\n').map(|line| line.trim_end_matches('\r').to_owned()).collect::<Vec<_>>();
    let (old, new) = (lines(before), lines(after));
    let changes = compute_diff(&old, &new, DiffOptions { max_computation_time_ms: 200, ..Default::default() }).changes;
    if changes.is_empty() {
        return ("Only line ends change.".into(), 0, 0);
    }
    fn add(text: &mut String, mark: char, lines: &[String]) {
        for line in lines {
            text.push(mark);
            let shown = &line[..line.floor_char_boundary(DRAWN_LINE)];
            text.push_str(shown);
            if shown.len() < line.len() {
                text.push_str(&format!(" … {} more bytes in this line", line.len() - shown.len()));
            }
            text.push('\n');
        }
    }
    let (mut text, mut added, mut gone, mut at) = (String::new(), 0, 0, 0);
    for (index, change) in changes.iter().enumerate() {
        // The ranges count lines from 1.
        let (removed, inserted) = (change.original.start - 1..change.original.end - 1, change.modified.start - 1..change.modified.end - 1);
        let from = removed.start.saturating_sub(CONTEXT);
        if index == 0 || from > at {
            text.push_str(&format!("Line {}\n", removed.start + 1));
            at = from;
        }
        add(&mut text, ' ', &old[at..removed.start]);
        add(&mut text, '-', &old[removed.clone()]);
        add(&mut text, '+', &new[inserted.clone()]);
        gone += removed.len();
        added += inserted.len();
        let next = changes.get(index + 1).map_or(old.len(), |next| next.original.start - 1);
        at = (removed.end + CONTEXT).min(next);
        add(&mut text, ' ', &old[removed.end..at]);
    }
    text.pop();
    (text, added, gone)
}

/// The new code of every object, or all that is wrong with the edits.
fn prepared(edited: &[Edited], reply: &Value) -> Result<Vec<Object>, String> {
    let (mut objects, mut problems, mut lines) = (Vec::<Object>::new(), Vec::new(), 0);
    for (index, Edited { item, edits }) in edited.iter().enumerate() {
        let found = &reply["items"][index];
        let Some(before) = found["text"].as_str() else {
            problems.push(format!("{}: {}", code_name(item), found["error"].as_str().unwrap_or("The code is not available.")));
            continue;
        };
        let name = code_name(found);
        if objects.iter().any(|object| object.name == name) {
            problems.push(format!("{name}: Two names mean this object. Put its edits under one."));
            continue;
        }
        match replaced(before, edits) {
            Ok(after) if after.trim().is_empty() => problems.push(format!("{name}: This would leave no code.")),
            Ok(text) => {
                let (patch, added, gone) = patch(before, &text);
                lines += patch.lines().count();
                objects.push(Object {
                    item: json!({ "schema": found["schema"], "name": found["name"], "kind": found["kind"] }),
                    revision: found["revision"].clone(),
                    unchecked: false,
                    chosen: true,
                    open: lines <= OPEN_LINES,
                    name,
                    text,
                    patch,
                    added,
                    gone,
                });
            }
            Err(reason) => problems.push(format!("{name}: {reason}")),
        }
    }
    if problems.is_empty() { Ok(objects) } else { Err(problems.join("\n")) }
}

/// What the server says of the new code. Without its answer the user decides.
fn reviewed(mut objects: Vec<Object>, reply: &Value) -> Result<Vec<Object>, String> {
    let mut problems = Vec::new();
    for (index, object) in objects.iter_mut().enumerate() {
        let result = &reply["items"][index];
        object.unchecked = !result.is_object() || result["unchecked"] == true;
        let issues: Vec<&str> = list(result, "issues").iter().filter_map(Value::as_str).collect();
        if !issues.is_empty() {
            problems.push(format!("{}: {}", object.name, one_line(&issues.join("; "), 1000)));
        }
    }
    if problems.is_empty() { Ok(objects) } else { Err(problems.join("\n")) }
}

/// What became of every object: the lines for the user and the agent, what the agent should make of them, and whether
/// all that was chosen is published.
fn published(chosen: &[Object], left: &[Object], reply: &Value) -> (String, String, bool) {
    let mut lines = Vec::new();
    let (mut changed, mut skipped, mut unknown) = (false, false, false);
    for (index, object) in chosen.iter().enumerate() {
        let state = match reply["items"][index]["state"].as_str() {
            Some("published") => "Published",
            Some("changed") => {
                changed = true;
                "Changed on Server"
            }
            Some("skipped") => {
                skipped = true;
                "Not Published"
            }
            _ => {
                unknown = true;
                "Unknown"
            }
        };
        lines.push(format!("{}: {state}", object.name));
    }
    lines.extend(left.iter().map(|object| format!("{}: Not Selected", object.name)));
    let mut advice = String::new();
    if unknown {
        advice.push_str("\nNobody knows whether the unknown ones were published. Do not publish them again. Ask the user to look at them.");
    }
    if changed {
        advice.push_str("\nSomebody else saved the changed ones after they were read. Read them again before you propose anything for them.");
    }
    if skipped {
        advice.push_str("\nNothing was published, because not all objects were as they had been read.");
    }
    if !left.is_empty() {
        advice.push_str("\nThe user left out the ones that were not selected. Do not propose them again unless asked.");
    }
    (lines.join("\n"), advice, !(changed || skipped || unknown))
}

impl Workbench {
    /// Reads all objects as they are on the server, so the user sees what really changes, and has the new code checked.
    pub(super) fn prepare_agent_refactor(&mut self, key: &str, worker: &Arc<AtomicBool>, source: Source, edited: Vec<Edited>, reply: Sender<String>, cx: &mut Context<Self>) {
        // A refusal says something about the code, so it is only given to a chat that has read it.
        let granted = self.agent_reads_granted(std::slice::from_ref(&source));
        let unread: Vec<String> = edited.iter().filter(|object| !granted && !self.agent_shares_code(key, &source.id, &object.item)).map(|object| code_name(&object.item)).collect();
        let title = format!("Change {}", count(edited.len()));
        if !unread.is_empty() {
            let step = Step::new(StepKind::Data, format!("{title} · Blocked")).failed(format!("Not read in this turn:\n{}", unread.join("\n")));
            self.agent_step(key, worker, step, cx);
            let _ = reply.send(format!("Nothing was proposed. Read the source of these objects first: {}", unread.join(", ")));
            return;
        }
        self.agent_step(key, worker, Step::new(StepKind::Data, format!("Prepare · {title}")), cx);
        let items: Vec<&Value> = edited.iter().map(|object| &object.item).collect();
        let answered = self.call_agent_data(json!({ "type": "code", "source": source.id, "items": items }));
        let limit = cx.background_executor().timer(REQUEST_TIMEOUT);
        let (key, worker) = (key.to_owned(), worker.clone());
        cx.spawn(async move |wb, cx| {
            let mut objects = match answer(answered, limit).await {
                Ok(value) => cx.background_spawn(async move { prepared(&edited, &value) }).await,
                Err(failure) => Err(failure.into_texts().1),
            };
            if let Ok(new) = objects {
                let edits: Vec<_> = new.iter().map(|object| json!({ "item": object.item, "text": object.text })).collect();
                let request = json!({ "type": "review", "source": source.id, "edits": edits });
                let Ok((answered, limit)) = wb.update(cx, |wb, cx| (wb.call_agent_data(request), cx.background_executor().timer(REQUEST_TIMEOUT))) else { return };
                objects = reviewed(new, &answer(answered, limit).await.unwrap_or_default());
            }
            let _ = wb.update(cx, |wb, cx| match objects {
                Ok(objects) => {
                    let detail = objects.iter().map(|object| object.name.as_str()).collect::<Vec<_>>().join("\n");
                    let mut warning = "This replaces the code for everyone on this instance.".to_owned();
                    let unchecked = objects.iter().filter(|object| object.unchecked).count();
                    if unchecked > 0 {
                        warning.push_str(&format!(" The new code of {unchecked} of {} is not checked: this login may not ask for it, or the server did not answer.", count(objects.len())));
                    }
                    wb.propose_agent_change(&key, &worker, title, detail, Change { source, act: Act::Publish(objects), warning: Some(warning), note: None, reply }, cx);
                }
                Err(problems) => {
                    let feedback = format!("Nothing was proposed. Correct this and send all edits again:\n{}", crate::secret_text::mask(&problems));
                    wb.agent_step_failed(&key, &worker, problems, cx);
                    let _ = reply.send(feedback);
                }
            });
        })
        .detach();
    }

    /// Publishes what is chosen under one ticket. It is never sent twice: an answer that did not come is reported as it is.
    pub(super) fn publish_agent_refactor(&mut self, key: &str, worker: &Arc<AtomicBool>, source: &Source, objects: Vec<Object>, reply: Sender<String>, cx: &mut Context<Self>) {
        let (chosen, left): (Vec<_>, Vec<_>) = objects.into_iter().partition(|object| object.chosen);
        let edits: Vec<_> = chosen.iter().map(|object| json!({ "item": object.item, "text": object.text, "revision": object.revision })).collect();
        let patches: Vec<_> = chosen.iter().map(|object| format!("{}\n{}", object.name, object.patch)).collect();
        let step = Step::new(StepKind::Data, format!("Publish {}", count(chosen.len()))).detail(bounded(patches.join("\n\n"), false));
        self.agent_step(key, worker, step, cx);
        let ticket = new_key();
        self.agent_chat.approved.insert(ticket.clone(), json!({ "type": "refactor", "source": source.id, "edits": edits }));
        let answered = self.call_agent_data(json!({ "type": "change", "ticket": ticket }));
        let limit = cx.background_executor().timer(REQUEST_TIMEOUT);
        let (key, worker) = (key.to_owned(), worker.clone());
        cx.spawn(async move |wb, cx| {
            let result = answer(answered, limit).await;
            let _ = wb.update(cx, |wb, _| wb.agent_chat.approved.remove(&ticket));
            let (report, advice, done) = match result {
                Ok(value) => published(&chosen, &left, &value),
                // The server's refusal, which is about the whole transaction.
                Err(Failure::Refused { error, hint }) if error != GONE => (error, format!("Nothing was published: {hint}"), false),
                Err(_) => published(&chosen, &left, &Value::Null),
            };
            let feedback = if advice.starts_with("Nothing") { advice } else { format!("{report}{advice}") };
            let _ = wb.update(cx, |wb, cx| {
                wb.with_agent_turn(&key, &worker, cx, |_, turn| {
                    let (outcome, note) = if done { (StepOutcome::Done, "Published") } else { (StepOutcome::Failed, "") };
                    turn.trail.settle(Finished { outcome, note: note.into(), output: report })
                })
            });
            let _ = reply.send(feedback);
        })
        .detach();
    }

    fn change_agent_objects(&mut self, key: &str, id: u64, change: impl FnOnce(&mut [Object]), cx: &mut Context<Self>) {
        let permission = self.agent_chat.find_mut(key).and_then(|session| session.job.as_mut()?.permission.as_mut()).filter(|permission| permission.id == id);
        if let Some(Approval { reply: Answer::Change(Change { act: Act::Publish(objects), .. }), .. }) = permission {
            change(objects);
            cx.notify();
        }
    }

    /// A row for each object, with its box, and its difference under it while it is open.
    pub(super) fn agent_objects(&self, title: String, objects: &[Object], key: &str, id: u64, window: &Window, cx: &mut Context<Self>) -> Div {
        let muted = self.foreground_or("descriptionForeground");
        let hover = self.color("list.hoverBackground");
        let (green, red) = (self.color("gitDecoration.addedResourceForeground"), self.foreground_or("gitDecoration.deletedResourceForeground"));
        let toggled = |on: bool| if on { Toggled::True } else { Toggled::False };
        let chosen = objects.iter().filter(|object| object.chosen).count();
        let (all, some) = (chosen == objects.len(), chosen > 0);
        let owner = key.to_owned();
        let head = div()
            .flex()
            .flex_none()
            .items_center()
            .gap(px(8.))
            .px(px(12.))
            .py(px(4.))
            .child(
                self.checkbox(all, some && !all)
                    .id("agents-objects-all")
                    .debug_selector(|| "agents-objects-all".into())
                    .role(Role::CheckBox)
                    .aria_label("Select All")
                    .aria_toggled(if some && !all { Toggled::Mixed } else { toggled(all) })
                    .cursor_pointer()
                    .on_click(cx.listener(move |wb, _, _, cx| wb.change_agent_objects(&owner, id, |objects| objects.iter_mut().for_each(|object| object.chosen = !all), cx))),
            )
            .child(div().flex_1().min_w_0().truncate().font_weight(FontWeight::SEMIBOLD).text_color(self.foreground_or("textLink.foreground")).child(title))
            .child(div().flex_none().text_size(px(12.)).text_color(muted).child(format!("{chosen} of {} Selected", objects.len())));
        let mut rows = div().id("agents-objects").flex().flex_col().px(px(12.)).pb(px(4.));
        for (index, object) in objects.iter().enumerate() {
            let (check, fold) = (key.to_owned(), key.to_owned());
            let name: SharedString = object.name.clone().into();
            let row = div()
                .flex()
                .items_center()
                .gap(px(8.))
                .min_h(px(26.))
                .child(
                    self.checkbox(object.chosen, false)
                        .id(("agents-object-check", index))
                        .debug_selector(move || format!("agents-object-check-{index}"))
                        .role(Role::CheckBox)
                        .aria_label(name.clone())
                        .aria_toggled(toggled(object.chosen))
                        .cursor_pointer()
                        .on_click(cx.listener(move |wb, _, _, cx| {
                            wb.change_agent_objects(&check, id, |objects| if let Some(object) = objects.get_mut(index) { object.chosen = !object.chosen }, cx)
                        })),
                )
                .child(
                    div()
                        .id(("agents-object", index))
                        .debug_selector(move || format!("agents-object-{index}"))
                        .role(Role::Button)
                        .aria_label(name.clone())
                        .aria_expanded(object.open)
                        .flex()
                        .flex_1()
                        .min_w_0()
                        .items_center()
                        .gap(px(6.))
                        .rounded(px(self.ui_radius(4.)))
                        .cursor_pointer()
                        .hover(move |row| row.bg(hover))
                        .child(self.icon(if object.open { "chevron-down" } else { "chevron-right" }, 18., 13., muted))
                        .child(div().flex_1().min_w_0().truncate().child(name))
                        .children(object.unchecked.then(|| div().flex_none().text_size(px(11.)).text_color(self.foreground_or("editorWarning.foreground")).child("Not Checked")))
                        .child(div().flex_none().text_size(px(11.)).text_color(green).child(format!("+{}", object.added)))
                        .child(div().flex_none().pr(px(4.)).text_size(px(11.)).text_color(red).child(format!("\u{2212}{}", object.gone)))
                        .on_click(cx.listener(move |wb, _, _, cx| {
                            wb.change_agent_objects(&fold, id, |objects| if let Some(object) = objects.get_mut(index) { object.open = !object.open }, cx)
                        })),
                );
            rows = rows.child(row);
            if object.open {
                let language = if object.item["kind"] == "View" { "funql" } else { "javascript" };
                rows = rows.child(
                    div()
                        .mb(px(6.))
                        .rounded(px(self.ui_radius(6.)))
                        .border_1()
                        .border_color(self.agent_line())
                        .overflow_hidden()
                        .bg(self.color("textCodeBlock.background"))
                        .child(self.agent_patch(&format!("agents-object-{index}"), &object.patch, Some(language), DRAWN_LINES, window)),
                );
            }
        }
        div().flex_1().min_h_0().flex().flex_col().child(head).child(self.scrollable(super::super::view::DETAIL, None, rows, cx).flex_1())
    }
}

#[cfg(test)]
mod tests;
