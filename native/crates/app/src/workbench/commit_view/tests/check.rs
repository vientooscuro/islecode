//! The check before a commit and a push, with a host that answers as the test says.

use futures::channel::oneshot;

use super::*;
use crate::workbench::commit_check::SETTING;

const COMMAND: &str = "_isle.secrets.check";

type Reply = oneshot::Sender<Result<Value, Value>>;

fn found(severity: &str, line: u64) -> Value {
    json!({ "findings": [{ "severity": severity, "message": "GitHub token", "path": "a.txt", "line": line }] })
}

impl Fixture<'_> {
    fn checking(&mut self) {
        self.workbench.update(self.cx, |workbench, _| workbench.update_setting(SETTING, json!(true)));
        while self.host.try_recv().is_ok() {}
    }

    /// The request the extension has, after its activation.
    fn asked(&mut self) -> Option<(Value, Reply)> {
        for _ in 0..3 {
            self.cx.run_until_parked();
            while let Ok(mut message) = self.host.try_recv() {
                match message.method {
                    "$activateByEvent" if message.args[0] == format!("onCommand:{COMMAND}") => _ = message.reply.take().unwrap().send(Ok(Value::Null)),
                    "$executeContributedCommand" if message.args[0] == COMMAND => {
                        assert!(message.cancellable);
                        return Some((message.args.remove(1), message.reply.unwrap()));
                    }
                    _ => {}
                }
            }
        }
        None
    }

    /// Runs `command` without the time that passes in `run`.
    fn start(&mut self, push: bool, command: &str) {
        let handle = self.workbench.read_with(self.cx, |workbench, _| if push { workbench.commit.push_window } else { workbench.commit.window }).unwrap();
        let workbench = self.workbench.clone();
        AnyWindowHandle::from(handle).update(&mut self.cx.cx, |_, window, cx| workbench.update(cx, |workbench, cx| drop(workbench.execute_command(command, Vec::new(), window, cx)))).unwrap();
        self.cx.run_until_parked();
    }

    fn answer(&mut self, reply: Reply, answer: Value) {
        reply.send(Ok(answer)).unwrap();
        self.settle();
    }

    fn question(&mut self) -> Option<String> {
        self.workbench.read_with(self.cx, |workbench, _| workbench.dialog_texts().map(|(message, _)| message))
    }

    fn pick(&mut self, button: usize) {
        self.workbench.update(self.cx, |workbench, cx| workbench.close_custom_dialog(button, cx));
        self.settle();
    }

    fn subjects(&self) -> String {
        self.git(&["log", "--format=%s"])
    }

    fn told(&mut self) -> Vec<String> {
        self.workbench.read_with(self.cx, |workbench, _| workbench.notifications.model.items.iter().map(|item| item.message.text()).collect())
    }

    fn commit_of_a(&mut self) {
        self.checking();
        self.run(OPEN);
        self.message("second");
        self.start(false, COMMIT);
    }
}

fn one_file(cx: &mut TestAppContext) -> Fixture<'_> {
    fixture(&[("a.txt", Some("1\n"), Some("1\n2\n"))], cx)
}

#[gpui::test]
fn a_finding_stops_the_commit_until_the_person_commits_anyway(cx: &mut TestAppContext) {
    let mut fixture = one_file(cx);
    fixture.commit_of_a();
    let (_, reply) = fixture.asked().expect("the extension is asked");
    fixture.answer(reply, found("block", 2));
    assert_eq!(fixture.question().as_deref(), Some("Secrets found in this commit"));
    assert!(!fixture.root().join(".git/index.lock").exists(), "git is free while the question stands");
    fixture.pick(2);
    assert_eq!((fixture.subjects().as_str(), fixture.error()), ("first", None));
    fixture.workbench.read_with(fixture.cx, |workbench, _| assert_eq!((workbench.commit.message.value.as_str(), workbench.commit.busy), ("second", None)));

    fixture.start(false, COMMIT);
    let (_, reply) = fixture.asked().unwrap();
    fixture.answer(reply, found("block", 2));
    fixture.pick(1);
    assert!(fixture.asked().is_none(), "the same tree is not asked about twice");
    assert_eq!(fixture.subjects(), "second\nfirst");
    assert_eq!(fixture.told(), ["Committed 1 file: second"]);
}

#[gpui::test]
fn a_file_that_changes_during_the_question_is_not_committed_unseen(cx: &mut TestAppContext) {
    let mut fixture = one_file(cx);
    fixture.commit_of_a();
    let (_, reply) = fixture.asked().unwrap();
    fixture.answer(reply, found("block", 2));
    std::fs::write(fixture.root().join("a.txt"), "1\n2\nother\n").unwrap();
    fixture.pick(1);
    assert_eq!(fixture.subjects(), "first");
    assert!(fixture.error().is_some());
}

#[gpui::test]
fn a_warning_asks_in_other_words_and_nothing_found_asks_nothing(cx: &mut TestAppContext) {
    let mut fixture = one_file(cx);
    fixture.commit_of_a();
    let (_, reply) = fixture.asked().unwrap();
    fixture.answer(reply, found("warn", 2));
    assert_eq!(fixture.question().as_deref(), Some("Possible secrets in this commit"));
    fixture.pick(2);
    fixture.start(false, COMMIT);
    let (_, reply) = fixture.asked().unwrap();
    fixture.answer(reply, json!({ "findings": [] }));
    assert_eq!((fixture.question(), fixture.subjects().as_str()), (None, "second\nfirst"));
    assert_eq!(fixture.told(), ["Committed 1 file: second"]);
}

#[gpui::test]
fn no_answer_in_time_commits_and_says_so(cx: &mut TestAppContext) {
    let mut fixture = one_file(cx);
    fixture.commit_of_a();
    let (_, reply) = fixture.asked().unwrap();
    for _ in 0..5 {
        fixture.settle();
    }
    assert!(reply.is_canceled(), "the extension stops too");
    assert_eq!(fixture.subjects(), "second\nfirst");
    assert_eq!(fixture.told(), ["Secrets were not checked: the check took too long. Committed 1 file: second"]);
}

#[gpui::test]
fn a_failed_or_malformed_answer_is_never_a_clean_one(cx: &mut TestAppContext) {
    let mut fixture = one_file(cx);
    fixture.commit_of_a();
    let answers = [
        Err(json!({ "message": "Contributed command does not exist." })),
        Ok(Value::Null),
        Ok(json!({ "findings": [{ "severity": "fine", "message": "x" }] })),
        Ok(json!({ "findings": [{ "severity": "block", "message": "x", "path": "../outside" }] })),
    ];
    for (index, answer) in answers.into_iter().enumerate() {
        if index > 0 {
            std::fs::write(fixture.root().join("a.txt"), format!("{index}\n")).unwrap();
            fixture.run(OPEN);
            fixture.message("again");
            fixture.workbench.update(fixture.cx, |workbench, _| workbench.notifications.model.items.clear());
            fixture.start(false, COMMIT);
        }
        let (_, reply) = fixture.asked().unwrap();
        reply.send(answer).unwrap();
        fixture.settle();
        assert_eq!(fixture.git(&["rev-list", "--count", "HEAD"]), (index + 2).to_string());
        let told = fixture.told();
        assert!(told.len() == 1 && told[0].starts_with("Secrets were not checked: Secret Guard did not answer. Committed"), "{told:?}");
    }
}

#[gpui::test]
fn a_slow_check_shows_and_can_be_cancelled(cx: &mut TestAppContext) {
    let mut fixture = one_file(cx);
    fixture.commit_of_a();
    let (_, reply) = fixture.asked().unwrap();
    assert!(fixture.window(false).debug_bounds("commit-check-cancel").is_none());
    fixture.cx.executor().advance_clock(Duration::from_millis(350));
    fixture.cx.run_until_parked();
    fixture.click("commit-check-cancel");
    assert!(reply.is_canceled());
    assert_eq!((fixture.subjects().as_str(), fixture.error()), ("first", None));
    assert!(!fixture.root().join(".git/index.lock").exists());
}

#[gpui::test]
fn the_check_gets_the_tree_of_a_partial_commit(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("a.txt", Some(TEN), Some("one\n2\n3\n4\n5\n6\n7\n8\n9\nten\n")), ("b.txt", Some("1\n"), Some("2\n"))], cx);
    fixture.checking();
    fixture.run(OPEN);
    fixture.click("commit-change-1");
    fixture.click("commit-check-2");
    fixture.message("part");
    let head = fixture.git(&["rev-parse", "HEAD"]);
    fixture.start(false, COMMIT);
    let (request, reply) = fixture.asked().unwrap();
    assert_eq!((&request["kind"], &request["root"], &request["range"]), (&json!("commit"), &json!(fixture.root()), &json!({ "bases": [head] })));
    let tree = request["tree"].as_str().unwrap();
    assert_eq!(fixture.git(&["show", &format!("{tree}:a.txt")]), "one\n2\n3\n4\n5\n6\n7\n8\n9\n10");
    assert_eq!(fixture.git(&["show", &format!("{tree}:b.txt")]), "1");
    fixture.answer(reply, json!({ "findings": [] }));
    assert_eq!(fixture.git(&["rev-parse", "HEAD^{tree}"]), tree);
}

#[gpui::test]
fn an_amend_is_compared_with_the_parent_of_what_it_replaces(cx: &mut TestAppContext) {
    let mut fixture = one_file(cx);
    fixture.checking();
    fixture.run(OPEN);
    fixture.click(AMEND);
    fixture.start(false, COMMIT);
    let (request, reply) = fixture.asked().unwrap();
    let base = request["range"]["bases"][0].as_str().unwrap().to_owned();
    assert_eq!(fixture.git(&["ls-tree", &base]), "", "a first commit has the empty tree before it");
    fixture.answer(reply, json!({ "findings": [] }));
    let parent = fixture.git(&["rev-parse", "HEAD"]);
    fixture.git(&["commit", "-q", "--allow-empty", "-m", "third"]);
    std::fs::write(fixture.root().join("a.txt"), "3\n").unwrap();
    fixture.run(OPEN);
    fixture.click(AMEND);
    fixture.start(false, COMMIT);
    let (request, _reply) = fixture.asked().unwrap();
    assert_eq!(request["range"]["bases"], json!([parent]));
}

#[gpui::test]
fn a_finding_opens_its_line_on_disk(cx: &mut TestAppContext) {
    let mut fixture = fixture(&[("a.txt", Some(TEN), Some("new\n1\n2\n3\n4\n5\n6\n7\n8\n9\nten\n"))], cx);
    fixture.checking();
    fixture.run(OPEN);
    // The first change stays out, so the line is one lower in the commit than on disk.
    fixture.click("commit-change-0");
    fixture.message("part");
    fixture.start(false, COMMIT);
    let (_, reply) = fixture.asked().unwrap();
    fixture.answer(reply, found("block", 10));
    fixture.click("dialog-link-3");
    assert_eq!(fixture.subjects(), "first");
    let file = fixture.root().join("a.txt");
    fixture.workbench.read_with(fixture.cx, |workbench, _| {
        let editor = workbench.editors.active().expect("the file opens");
        assert!(editor.document().is("file", &file));
        assert_eq!(editor.selections[0].start().line, 10);
    });
}

#[gpui::test]
fn without_the_setting_nothing_is_asked_or_said(cx: &mut TestAppContext) {
    let mut fixture = one_file(cx);
    fixture.commit_of_a();
    let (_, reply) = fixture.asked().unwrap();
    // The same for a folder where Secret Guard itself is off.
    fixture.answer(reply, json!({ "findings": [], "off": true }));
    std::fs::write(fixture.root().join("a.txt"), "3\n").unwrap();
    fixture.workbench.update(fixture.cx, |workbench, _| workbench.update_setting(SETTING, json!(false)));
    fixture.run(OPEN);
    fixture.message("third");
    fixture.start(false, COMMIT);
    assert!(fixture.asked().is_none());
    fixture.settle();
    assert_eq!(fixture.told(), ["Committed 1 file: third", "Committed 1 file: second"]);
}

/// A branch of two commits, the second not on the remote, and the Push dialog open.
fn outgoing(cx: &mut TestAppContext) -> (Fixture<'_>, String) {
    let mut fixture = fixture(&[], cx);
    let remote = fixture.folder.join("remote.git").to_string_lossy().into_owned();
    fixture.git(&["init", "-q", "--bare", "-b", "main", &remote]);
    fixture.git(&["remote", "add", "origin", &remote]);
    fixture.git(&["push", "-q", "-u", "origin", "main"]);
    std::fs::write(fixture.root().join("a.txt"), "1\n").unwrap();
    fixture.git(&["add", "-A"]);
    fixture.git(&["commit", "-q", "-m", "second"]);
    fixture.checking();
    fixture.run(PUSH);
    (fixture, remote)
}

#[gpui::test]
fn a_push_is_checked_by_the_commits_that_leave(cx: &mut TestAppContext) {
    let (mut fixture, remote) = outgoing(cx);
    let head = fixture.git(&["rev-parse", "HEAD"]);
    let pushed = |fixture: &Fixture| fixture.git(&["--git-dir", &remote, "log", "--format=%s", "main"]);
    fixture.start(true, push_dialog::RUN);
    let (request, reply) = fixture.asked().unwrap();
    assert_eq!(request, json!({ "kind": "push", "root": fixture.root(), "range": { "commits": [head] } }));
    let mut answer = found("block", 1);
    answer["findings"][0]["commit"] = json!(head);
    fixture.answer(reply, answer.clone());
    assert_eq!(fixture.question().as_deref(), Some("Secrets found in the commits to push"));
    fixture.pick(2);
    assert_eq!(pushed(&fixture), "first");
    assert!(fixture.workbench.read_with(fixture.cx, |workbench, _| workbench.commit.push.is_idle()));
    fixture.start(true, push_dialog::RUN);
    let (_, reply) = fixture.asked().unwrap();
    fixture.answer(reply, answer);
    fixture.pick(1);
    assert_eq!(pushed(&fixture), "second\nfirst");
}

#[gpui::test]
fn a_push_dialog_closed_during_the_check_sends_nothing(cx: &mut TestAppContext) {
    let (mut fixture, remote) = outgoing(cx);
    fixture.start(true, push_dialog::RUN);
    let (_, reply) = fixture.asked().unwrap();
    fixture.start(true, push_dialog::CANCEL);
    let _ = reply.send(Ok(json!({ "findings": [] })));
    fixture.settle();
    assert_eq!(fixture.git(&["--git-dir", &remote, "log", "--format=%s", "main"]), "first");
}

#[gpui::test]
fn a_push_waits_ten_seconds_and_then_says_it_was_not_checked(cx: &mut TestAppContext) {
    let (mut fixture, remote) = outgoing(cx);
    fixture.start(true, push_dialog::RUN);
    let (_, _reply) = fixture.asked().unwrap();
    for _ in 0..5 {
        fixture.settle();
    }
    assert_eq!(fixture.git(&["--git-dir", &remote, "log", "--format=%s", "main"]), "first");
    for _ in 0..10 {
        fixture.settle();
    }
    assert_eq!(fixture.git(&["--git-dir", &remote, "log", "--format=%s", "main"]), "second\nfirst");
    assert_eq!(fixture.told(), ["Secrets were not checked: the check took too long. Pushed main to origin/main."]);
}
