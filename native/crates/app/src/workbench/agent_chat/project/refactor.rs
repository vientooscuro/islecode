//! One change over the code of several Ozma objects. It is prepared and checked as a whole, the user reads the
//! difference of each object and picks which to publish, and those go to the server in one transaction.
use super::super::data::GONE;
use super::*;
use agent_runtime::Edited;
use diff::{DiffOptions, LineRangeMapping, compute_diff};
use gpui::{FontWeight, Role, Toggled};
use std::ops::Range;

/// The differences up to so many lines together are open from the start.
const OPEN_LINES: usize = 600;
/// What the card draws of one object at most. A longer difference opens in an editor.
const DRAWN_LINES: usize = 1000;
const DRAWN_BYTES: usize = 64 * 1024;
/// A longer line is shown around its changes, with this much of the rest beside them.
const LONG_LINE: usize = 1000;
const AROUND: usize = 120;
/// An editor stops drawing a line that is much longer.
const ROW: usize = 200;

pub(super) struct Object {
    name: String,
    /// `{ schema, name, kind }` as the server's list has it.
    item: Value,
    /// Of the code the change was made from.
    revision: Value,
    text: String,
    /// All that changes. It is in `ROW` pieces where the card cannot draw it.
    patch: String,
    added: usize,
    gone: usize,
    /// The card can draw the whole difference.
    drawn: bool,
    /// The user had the whole difference on the screen. Only then the object can be chosen.
    seen: bool,
    /// The code has masked places, so what the server says of it stays here.
    secret: bool,
    /// The login may not ask the server to check code.
    unchecked: bool,
    pub(super) chosen: bool,
    open: bool,
}

fn count(objects: usize) -> String {
    if objects == 1 { "1 Object".into() } else { format!("{objects} Objects") }
}

/// The changed parts of the lines of one change, by their bytes. All of a line where the parts are not known for sure.
fn changed_parts(change: &LineRangeMapping, old: &[String], new: &[String]) -> [Vec<Vec<Range<usize>>>; 2] {
    let side = |lines: &[String], first: usize, original: bool| {
        let mut parts: Vec<Vec<Range<usize>>> = vec![Vec::new(); lines.len()];
        for inner in change.inner_changes.iter().flatten() {
            let range = if original { inner.original } else { inner.modified };
            for (index, line) in lines.iter().enumerate() {
                let number = first + index;
                if number < range.start.line || number > range.end.line {
                    continue;
                }
                // Columns count characters from 1.
                let byte = |column: usize| line.char_indices().nth(column - 1).map_or(line.len(), |(at, _)| at);
                let start = if number == range.start.line { byte(range.start.column) } else { 0 };
                let end = if number == range.end.line { byte(range.end.column) } else { line.len() };
                parts[index].push(start..end.max(start));
            }
        }
        parts
    };
    let (removed, inserted) = (&old[change.original.start - 1..change.original.end - 1], &new[change.modified.start - 1..change.modified.end - 1]);
    let (gone, added) = (side(removed, change.original.start, true), side(inserted, change.modified.start, false));
    // The rest has to be the same on both sides, or something would be hidden.
    let rest = |lines: &[String], parts: &[Vec<Range<usize>>]| {
        let mut rest = String::new();
        for (line, parts) in lines.iter().zip(parts) {
            let mut at = 0;
            for part in parts {
                rest.push_str(line.get(at..part.start).unwrap_or("\u{0}"));
                at = part.end;
            }
            rest.push_str(&line[at.min(line.len())..]);
        }
        rest
    };
    if rest(removed, &gone) == rest(inserted, &added) {
        return [gone, added];
    }
    [removed, inserted].map(|lines| lines.iter().map(|line| std::iter::once(0..line.len()).collect()).collect())
}

/// A long line around `parts`, or its start. What is left out is the same before and after, and its size stands in its place.
fn around(line: &str, parts: &[Range<usize>]) -> String {
    let (mut text, mut at) = (String::new(), 0);
    let cut = |text: &mut String, size: usize| {
        if size > 0 {
            text.push_str(&format!("⟨{size} bytes⟩"));
        }
    };
    let head = 0..0;
    for part in if parts.is_empty() { std::slice::from_ref(&head) } else { parts } {
        let start = line.floor_char_boundary(part.start.saturating_sub(AROUND)).max(at);
        let end = line.ceil_char_boundary((part.end + AROUND).min(line.len())).max(start);
        cut(&mut text, start - at);
        text.push_str(&line[start..end]);
        at = end;
    }
    cut(&mut text, line.len() - at);
    text
}

struct Patch {
    text: String,
    added: usize,
    gone: usize,
    drawn: bool,
}

/// The changed lines with a few around them, marked as in a patch. Every changed byte is in it.
fn patch(before: &str, after: &str) -> Patch {
    // A line end shows where the two do not end all lines in the same way.
    let crlf = |text: &str| text.contains("\r\n") && text.matches('\n').count() == text.matches("\r\n").count();
    let same = crlf(before) && crlf(after);
    let lines = |text: &str| text.split('\n').map(|line| if same { line.trim_end_matches('\r').to_owned() } else { line.replace('\r', "␍") }).collect::<Vec<_>>();
    let (old, new) = (lines(before), lines(after));
    // Past its time a diff is coarse. The tests expect the fine one on a busy machine too.
    let limit = if cfg!(test) { 10_000 } else { 200 };
    let changes = compute_diff(&old, &new, DiffOptions { max_computation_time_ms: limit, ..Default::default() }).changes;
    // Each with its mark. A heading has none.
    let mut rows: Vec<(&str, String)> = Vec::new();
    let add = |rows: &mut Vec<(&str, String)>, mark: &'static str, lines: &[String], parts: Option<&[Vec<Range<usize>>]>| {
        for (index, line) in lines.iter().enumerate() {
            let shown = if line.len() <= LONG_LINE { line.clone() } else { around(line, parts.map_or(&[], |parts| &parts[index])) };
            rows.push((mark, shown));
        }
    };
    let (mut added, mut gone, mut at) = (0, 0, 0);
    for (index, change) in changes.iter().enumerate() {
        // The ranges count lines from 1.
        let (removed, inserted) = (change.original.start - 1..change.original.end - 1, change.modified.start - 1..change.modified.end - 1);
        let from = removed.start.saturating_sub(CONTEXT);
        if index == 0 || from > at {
            rows.push(("", format!("Line {}", removed.start + 1)));
            at = from;
        }
        let [out, into] = changed_parts(change, &old, &new);
        add(&mut rows, " ", &old[at..removed.start], None);
        add(&mut rows, "-", &old[removed.clone()], Some(&out));
        add(&mut rows, "+", &new[inserted.clone()], Some(&into));
        gone += removed.len();
        added += inserted.len();
        let next = changes.get(index + 1).map_or(old.len(), |next| next.original.start - 1);
        at = (removed.end + CONTEXT).min(next);
        add(&mut rows, " ", &old[removed.end..at], None);
    }
    let drawn = rows.len() <= DRAWN_LINES && rows.iter().map(|(_, line)| line.len()).sum::<usize>() <= DRAWN_BYTES;
    let mut text = String::new();
    for (mark, line) in &rows {
        let mut rest = line.as_str();
        text.push_str(mark);
        while !drawn && rest.len() > ROW {
            let (row, next) = rest.split_at(rest.floor_char_boundary(ROW));
            text.push_str(&format!("{row}\n{mark}↪ "));
            rest = next;
        }
        text.push_str(rest);
        text.push('\n');
    }
    text.pop();
    Patch { text, added, gone, drawn }
}

/// What is wrong with a change: for the user, and for the agent.
struct Problems {
    shown: Vec<String>,
    told: Vec<String>,
}

/// The new code of every object, or all that is wrong with the edits.
/// `read` has the revision of each that the agent has read.
fn prepared(edited: &[Edited], read: &[Value], reply: &Value) -> Result<Vec<Object>, Problems> {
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
        if read.get(index) != Some(&found["revision"]) {
            problems.push(format!("{name}: {CHANGED}"));
            continue;
        }
        match replaced(before, edits) {
            Ok(after) if after.trim().is_empty() => problems.push(format!("{name}: This would leave no code.")),
            Ok(text) => {
                let Patch { text: patch, added, gone, drawn } = patch(before, &text);
                if drawn {
                    lines += patch.lines().count();
                }
                let seen = drawn && lines <= OPEN_LINES;
                objects.push(Object {
                    item: json!({ "schema": found["schema"], "name": found["name"], "kind": found["kind"] }),
                    revision: found["revision"].clone(),
                    secret: !masked(before).secrets().is_empty(),
                    unchecked: false,
                    drawn,
                    seen,
                    chosen: seen,
                    open: seen,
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
    if problems.is_empty() { Ok(objects) } else { Err(Problems { told: problems.clone(), shown: problems }) }
}

/// What the server says of the new code. Without its answer the user decides.
fn reviewed(mut objects: Vec<Object>, reply: &Value) -> Result<Vec<Object>, Problems> {
    let mut problems = Problems { shown: Vec::new(), told: Vec::new() };
    for (index, object) in objects.iter_mut().enumerate() {
        let result = &reply["items"][index];
        object.unchecked = !result.is_object() || result["unchecked"] == true;
        let issues: Vec<&str> = list(result, "issues").iter().filter_map(Value::as_str).collect();
        if !issues.is_empty() {
            let issue = format!("{}: {}", object.name, one_line(&issues.join("; "), 1000));
            // A message can quote the code, and a mask does not know a secret without the code around it.
            problems.told.push(if object.secret { format!("{}: The server refuses the new code. Its message is not shown, because this code has masked secrets.", object.name) } else { mask(&issue).into_owned() });
            problems.shown.push(issue);
        }
    }
    if problems.shown.is_empty() { Ok(objects) } else { Err(problems) }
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
        // A refusal says something about the code, so it is only given to a turn that has read all of it.
        let (mut read, mut unread) = (Vec::new(), Vec::new());
        for object in &edited {
            match self.agent_read_code(key, &source.id, &object.item) {
                Some(revision) => read.push(revision),
                None => unread.push(code_name(&object.item)),
            }
        }
        let title = format!("Change {}", count(edited.len()));
        if !unread.is_empty() {
            let step = Step::new(StepKind::Data, format!("{title} · Blocked")).failed(format!("Not read in this turn:\n{}", unread.join("\n")));
            self.agent_step(key, worker, step, cx);
            let _ = reply.send(format!("Nothing was proposed. Read the source of these objects first, with source and up to 20 in one step. Lines from find are not enough: {}", unread.join(", ")));
            return;
        }
        self.agent_step(key, worker, Step::new(StepKind::Data, format!("Prepare · {title}")), cx);
        let items: Vec<&Value> = edited.iter().map(|object| &object.item).collect();
        let answered = self.call_agent_data(json!({ "type": "code", "source": source.id, "items": items }));
        let limit = cx.background_executor().timer(REQUEST_TIMEOUT);
        let (key, worker) = (key.to_owned(), worker.clone());
        cx.spawn(async move |wb, cx| {
            let mut objects = match answer(answered, limit).await {
                Ok(value) => cx.background_spawn(async move { prepared(&edited, &read, &value) }).await,
                Err(failure) => {
                    let (error, hint) = failure.into_texts();
                    Err(Problems { shown: vec![error], told: vec![hint] })
                }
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
                    wb.agent_step_failed(&key, &worker, problems.shown.join("\n"), cx);
                    let _ = reply.send(format!("Nothing was proposed. Correct this and send all edits again:\n{}", problems.told.join("\n")));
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

    /// The whole difference of an object that is too long for the card, in an editor.
    fn open_full_difference(&mut self, key: &str, id: u64, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        let mut text = None;
        self.change_agent_objects(
            key,
            id,
            |objects| {
                if let Some(object) = objects.get_mut(index) {
                    object.seen = true;
                    text = Some(format!("{}\n{}\n", object.name, object.patch));
                }
            },
            cx,
        );
        if let Some(text) = text {
            self.open_untitled_with_contents(&text, window, cx);
        }
    }

    /// A row for each object, with its box, and its difference under it while it is open.
    pub(super) fn agent_objects(&self, title: String, objects: &[Object], key: &str, id: u64, window: &Window, cx: &mut Context<Self>) -> Div {
        let muted = self.foreground_or("descriptionForeground");
        let hover = self.color("list.hoverBackground");
        let (green, red) = (self.color("gitDecoration.addedResourceForeground"), self.foreground_or("gitDecoration.deletedResourceForeground"));
        let toggled = |on: bool| if on { Toggled::True } else { Toggled::False };
        let chosen = objects.iter().filter(|object| object.chosen).count();
        // Those whose difference was not on the screen yet stay out of Select All.
        let all = objects.iter().filter(|object| object.seen).all(|object| object.chosen) && chosen > 0;
        let owner = key.to_owned();
        let head = div()
            .flex()
            .flex_none()
            .items_center()
            .gap(px(8.))
            .px(px(12.))
            .py(px(4.))
            .child(
                self.checkbox(all && chosen == objects.len(), chosen > 0 && chosen < objects.len())
                    .id("agents-objects-all")
                    .debug_selector(|| "agents-objects-all".into())
                    .role(Role::CheckBox)
                    .aria_label("Select All")
                    .aria_toggled(if chosen > 0 && chosen < objects.len() { Toggled::Mixed } else { toggled(chosen > 0) })
                    .cursor_pointer()
                    .on_click(cx.listener(move |wb, _, _, cx| wb.change_agent_objects(&owner, id, |objects| objects.iter_mut().filter(|object| object.seen).for_each(|object| object.chosen = !all), cx))),
            )
            .child(div().flex_1().min_w_0().truncate().font_weight(FontWeight::SEMIBOLD).text_color(self.foreground_or("textLink.foreground")).child(title))
            .child(div().flex_none().text_size(px(12.)).text_color(muted).child(format!("{chosen} of {} Selected", objects.len())));
        let mut rows = div().id("agents-objects").flex().flex_col().px(px(12.)).pb(px(4.));
        for (index, object) in objects.iter().enumerate() {
            let (check, fold, full) = (key.to_owned(), key.to_owned(), key.to_owned());
            let name: SharedString = object.name.clone().into();
            let (drawn, seen) = (object.drawn, object.seen);
            let reason = match (seen, drawn) {
                (true, _) => None,
                (false, true) => Some("Open to Select"),
                (false, false) => Some("Too Long to Show Here"),
            };
            let warning = self.foreground_or("editorWarning.foreground");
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
                        .aria_disabled(!seen)
                        .when(!seen, |check| check.opacity(0.4))
                        .when(seen, |check| check.cursor_pointer())
                        .on_click(cx.listener(move |wb, _, _, cx| {
                            wb.change_agent_objects(&check, id, |objects| if let Some(object) = objects.get_mut(index).filter(|object| object.seen) { object.chosen = !object.chosen }, cx)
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
                        .children(reason.map(|reason| div().debug_selector(move || format!("agents-object-reason-{index}")).flex_none().text_size(px(11.)).text_color(warning).child(reason)))
                        .children(object.unchecked.then(|| div().flex_none().text_size(px(11.)).text_color(warning).child("Not Checked")))
                        .child(div().flex_none().text_size(px(11.)).text_color(green).child(format!("+{}", object.added)))
                        .child(div().flex_none().pr(px(4.)).text_size(px(11.)).text_color(red).child(format!("\u{2212}{}", object.gone)))
                        .on_click(cx.listener(move |wb, _, window, cx| {
                            if !drawn {
                                return wb.open_full_difference(&fold, id, index, window, cx);
                            }
                            wb.change_agent_objects(
                                &fold,
                                id,
                                |objects| {
                                    if let Some(object) = objects.get_mut(index) {
                                        object.open = !object.open;
                                        object.seen = true;
                                    }
                                },
                                cx,
                            )
                        })),
                );
            rows = rows.child(row);
            if !drawn {
                let open = self.agent_answer_button("agents-object-full", "Open Full Difference", false, cx, move |wb, window, cx| wb.open_full_difference(&full, id, index, window, cx));
                rows = rows.child(div().id(("agents-object-full-row", index)).flex().pb(px(6.)).pl(px(26.)).child(open));
            }
            if object.open && drawn {
                let language = if object.item["kind"] == "View" { "funql" } else { "javascript" };
                rows = rows.child(
                    div()
                        .mb(px(6.))
                        .rounded(px(self.ui_radius(6.)))
                        .border_1()
                        .border_color(self.agent_line())
                        .overflow_hidden()
                        .bg(self.color("textCodeBlock.background"))
                        .child(self.agent_patch(&format!("agents-object-{index}"), &object.patch, Some(language), usize::MAX, window)),
                );
            }
        }
        div().flex_1().min_h_0().flex().flex_col().child(head).child(self.scrollable(super::super::view::DETAIL, None, rows, cx).flex_1())
    }
}

#[cfg(test)]
mod tests;
