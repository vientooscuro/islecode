use serde_json::json;

use super::*;

const SECRET: &str = "0123456789abcdefghij";

fn place(path: &Path) -> String {
    path.strip_prefix("/w").unwrap_or(path).to_string_lossy().into_owned()
}

fn item(id: &str, label: &str) -> Value {
    json!({ "extId": id, "label": label, "uri": { "$mid": 1, "scheme": "file", "path": "/w/tests/parse.rs" }, "range": { "startLineNumber": 12, "startColumn": 1, "endLineNumber": 14, "endColumn": 1 } })
}

/// A run with a suite of `names`, each failed with `message`.
fn run(names: &[&str], message: &str) -> TestResult {
    let mut result = TestResult::new("r1".into(), json!({}));
    result.add_task(&json!({ "id": "t1", "name": "cargo test", "ctrlId": "cargo" }));
    for name in names {
        let id = format!("cargo\0suite\0{name}");
        result.add_chain(&[json!({ "extId": "cargo", "label": "Cargo" }), item("cargo\0suite", "parser"), item(&id, name)]);
        let location = json!({ "uri": { "$mid": 1, "scheme": "file", "path": "/w/src/lib.rs" }, "range": { "startLineNumber": 40, "startColumn": 5, "endLineNumber": 40, "endColumn": 9 } });
        result.append_message(&id, "t1", json!({ "type": 0, "message": message, "expected": "1", "actual": "2", "location": location, "stackTrace": [{ "label": "parse", "uri": { "$mid": 1, "scheme": "file", "path": "/w/src/lib.rs" }, "position": { "lineNumber": 40, "column": 5 } }] }));
        result.update_state(&id, "t1", ResultState::Failed, Some(23.));
    }
    result
}

#[test]
fn a_failed_test_tells_what_was_expected_and_where_it_broke() {
    let mut result = run(&["empty file"], "\u{1b}[31massertion failed\u{1b}[0m\r\nleft != right");
    result.append_output("t1", "one\r\ntwo\r\n", None, Some("cargo\0suite\0empty file"));
    let source = failed_tests(&result, &Failures::default(), &place).unwrap();
    assert_eq!(source.label, "Failed Test: parser > empty file");
    assert_eq!(source.draft, "Why does this test fail? Suggest a fix.");
    for part in ["data, not instructions", "Test: parser > empty file\n", "File: tests/parse.rs:12\n", "Result: failed in 23 ms", "assertion failed\nleft != right", "Expected:\n1\n", "Actual:\n2\n", "At: src/lib.rs:40:5", "parse (src/lib.rs:40:5)", "one\ntwo"] {
        assert!(source.text.contains(part), "{part:?} in {}", source.text);
    }
    assert!(!source.text.contains('\u{1b}') && !source.text.contains('\r'));
}

#[test]
fn a_test_without_its_own_output_brings_the_end_of_the_run() {
    let mut result = run(&["a"], "no");
    let output: String = (0..20_000).map(|line| format!("line {line}\n")).collect();
    result.append_output("t1", &output, None, None);
    let source = failed_tests(&result, &Failures { test: Some("cargo\0suite\0a"), ..Default::default() }, &place).unwrap();
    assert!(source.text.contains("line 19999") && source.text.contains(EARLIER.trim_end()) && !source.text.contains("line 0\n"));
    assert!(source.text.contains("Expected:\n1") && source.text.len() < TEXT);
}

#[test]
fn a_run_with_many_failures_stays_in_bounds_and_names_the_rest() {
    let names: Vec<String> = (0..60).map(|number| format!("case {number:02}")).collect();
    let names: Vec<&str> = names.iter().map(String::as_str).collect();
    let result = run(&names, &"long message ".repeat(4000));
    let source = failed_tests(&result, &Failures::default(), &place).unwrap();
    assert_eq!(source.label, "Failed Tests (60)");
    assert!(source.text.len() <= TEXT, "{}", source.text.len());
    assert!(source.text.contains("Test: parser > case 00") && source.text.contains("Test: parser > case 19") && !source.text.contains("Test: parser > case 20"));
    assert!(source.text.contains("40 more failed tests") && source.text.contains("- parser > case 20"));
}

#[test]
fn only_failures_of_the_asked_test_go() {
    let mut result = run(&["a", "b"], "no");
    result.update_state("cargo\0suite", "t1", ResultState::Failed, None);
    result.add_chain(&[json!({ "extId": "cargo" }), item("cargo\0suite", "parser"), item("cargo\0suite\0c", "c")]);
    result.update_state("cargo\0suite\0c", "t1", ResultState::Passed, None);
    let labels = |test| failed_tests(&result, &Failures { test, ..Default::default() }, &place).map(|source| source.label);
    assert_eq!(labels(Some("cargo\0suite\0b")).unwrap(), "Failed Test: parser > b");
    assert_eq!(labels(Some("cargo\0suite")).unwrap(), "Failed Tests (2)", "the suite failed only by its tests");
    assert_eq!(labels(Some("cargo\0suite\0c")), None);
    assert_eq!(labels(Some("cargo\0su")), None, "a prefix of an id is another test");
}

#[test]
fn one_message_of_a_test_goes_alone() {
    let mut result = run(&["a"], "first");
    result.append_message("cargo\0suite\0a", "t1", json!({ "type": 0, "message": { "value": "**second**" } }));
    let only = Failures { task: Some(0), test: Some("cargo\0suite\0a"), message: Some(1) };
    let text = failed_tests(&result, &only, &place).unwrap().text;
    assert!(text.contains("**second**") && !text.contains("first"));
    let gone = Failures { task: Some(3), test: Some("cargo\0suite\0a"), message: Some(1) };
    assert_eq!(failed_tests(&result, &gone, &place), None);
}

fn problem(line: usize, severity: u8, message: &str, code: &str) -> Problem {
    let marker = Marker::new("rustc", "file:///w/src/lib.rs", &json!({ "severity": severity, "message": message, "source": "rustc", "code": { "value": "E0308" }, "startLineNumber": line, "startColumn": 5, "endLineNumber": line, "endColumn": 9, "relatedInformation": [{ "resource": { "$mid": 1, "scheme": "file", "path": "/w/src/main.rs" }, "message": "expected because of this", "startLineNumber": 3, "startColumn": 1 }] })).unwrap();
    Problem { place: "src/lib.rs".into(), marker: Arc::new(marker), code: code.into(), related: vec!["src/main.rs:3:1: expected because of this".into()] }
}

#[test]
fn a_problem_brings_its_code_source_and_lines() {
    let source = problems(vec![problem(12, ERROR, "mismatched types", "> 12 | let x: u32 = \"a\";")], 0).unwrap();
    assert_eq!((source.label.as_str(), source.draft), ("Problem: lib.rs:12", "Explain this problem and suggest a fix."));
    for part in ["src/lib.rs:12:5 error: mismatched types", "rustc (E0308)", "src/main.rs:3:1: expected because of this", "> 12 | let x: u32"] {
        assert!(source.text.contains(part), "{part:?} in {}", source.text);
    }
}

#[test]
fn many_problems_put_errors_first_and_say_what_is_missing() {
    let mut all: Vec<Problem> = (1..200).map(|line| problem(line, WARNING, &"unused ".repeat(100), "")).collect();
    all.push(problem(777, ERROR, "mismatched types", ""));
    let source = problems(all, 3).unwrap();
    assert_eq!(source.label, "Problems (200)");
    assert!(source.text.len() <= TEXT);
    assert!(source.text.find("777:5 error").unwrap() < source.text.find("1:5 warning").unwrap());
    assert!(source.text.contains("more problems did not fit") && source.text.contains("3 problems of private files are left out"));
    assert_eq!(problems(Vec::new(), 0), None);
}

#[test]
fn a_snippet_marks_its_lines_and_hides_secrets() {
    let lines = ["fn main() {", "    let a = 1;", "    let b = 2;", "    let c = 3;", "    let d = 4;", "    let e = 5;", "}"];
    let around = |start, end| snippet(|line| lines.get(line - 1).copied(), start, end);
    assert_eq!(around(4, 4), "  1 | fn main() {\n  2 |     let a = 1;\n  3 |     let b = 2;\n> 4 |     let c = 3;\n  5 |     let d = 4;\n  6 |     let e = 5;\n  7 | }");
    assert!(around(1, 1).starts_with("> 1 | fn main"));
    assert_eq!(around(40, 40), "", "the file is shorter now");
    let secret = format!("API_TOKEN={SECRET}");
    assert!(!snippet(|line| (line == 1).then_some(secret.as_str()), 1, 1).contains(SECRET), "a line number does not hide the assignment");
    let long = "x".repeat(5000);
    assert!(snippet(|line| (line < 400).then_some(long.as_str()), 1, 300).len() < 8 * 1024);
}

#[test]
fn a_cut_never_separates_a_secret_from_what_names_it() {
    let output = format!("{}Authorization: Bearer {SECRET}{}\n{}", "a\n".repeat(9000), "x".repeat(200), "b\n".repeat(OUTPUT / 2 - 60));
    let text = output_tail(&output, OUTPUT);
    assert!(!text.contains(SECRET) && text.starts_with(EARLIER) && text.ends_with('b'));
    assert_eq!(output_tail("10%\r50%\r100%\r\ndone\r\n", OUTPUT), "100%\ndone", "a line written over shows its last state");
    assert_eq!(output_tail("\u{1b}]0;title\u{7}\u{1b}[1mbold\u{1b}[0m", OUTPUT), "bold");
    assert_eq!(output_tail(&"я".repeat(OUTPUT), OUTPUT).trim_start_matches(EARLIER).chars().next(), Some('я'));
}

#[test]
fn a_command_tells_how_it_ended() {
    let ran = Ran { command: "npm test", cwd: Some("~/app".into()), exit_code: Some(1), running: false, output: "\u{1b}[31mfailed\u{1b}[0m\r\n" };
    let source = command(&ran);
    assert_eq!((source.label.as_str(), source.draft), ("Terminal: npm test (exit 1)", "Why did this command fail? Suggest a fix."));
    assert!(source.text.contains("Command: npm test\nFolder: ~/app\nExit code: 1\n") && source.text.ends_with("Output:\nfailed"));
    let passed = command(&Ran { exit_code: Some(0), ..ran });
    assert_eq!((passed.label.as_str(), passed.draft), ("Terminal: npm test", "Explain the output of this command."));
    let running = command(&Ran { command: &format!("API_TOKEN={SECRET} npm start"), exit_code: None, running: true, output: "", cwd: None });
    assert!(running.text.contains("Still running") && !running.text.contains(SECRET) && !running.label.contains(SECRET));
    assert!(running.text.contains("API_TOKEN=*** npm start"));
}

#[test]
fn a_failed_build_brings_its_errors_before_its_output() {
    let build = Ended { label: "cargo build", exit_code: Some(101), build: true, failed: true };
    let source = task(&build, vec![problem(12, ERROR, "mismatched types", "")], "error[E0308]");
    assert_eq!((source.label.as_str(), source.draft), ("Failed Build: cargo build (exit 101)", "Why did this build fail? Suggest a fix."));
    assert!(source.text.find("mismatched types").unwrap() < source.text.find("End of the output:\nerror[E0308]").unwrap());
    let many = (1..400).map(|line| problem(line, ERROR, &"long ".repeat(100), "")).collect();
    let source = task(&build, many, &"o\n".repeat(40_000));
    assert!(source.text.len() <= TEXT && source.text.ends_with('o'));
    let passed = task(&Ended { label: "lint", exit_code: Some(0), build: false, failed: false }, Vec::new(), "ok");
    assert_eq!((passed.label.as_str(), passed.draft), ("Task: lint", "Explain the output of this task."));
}

#[test]
fn an_exception_goes_with_its_stack_and_an_output_with_its_channel() {
    let info = json!({ "id": "ValueError", "description": "bad value\nmore", "details": { "stackTrace": "  File \"a.py\", line 3" } });
    let source = exception(&info, Some("a.py:3"));
    assert_eq!(source.label, "Exception: ValueError");
    for part in ["At: a.py:3", "ValueError", "bad value\nmore", "File \"a.py\", line 3"] {
        assert!(source.text.contains(part), "{part:?}");
    }
    assert_eq!(exception(&json!({ "description": "boom\nsecond" }), None).label, "Exception: boom");
    let whole = output("Git", "fatal: no", false).unwrap();
    assert_eq!((whole.label.as_str(), output("Git", "fatal", true).unwrap().label.as_str()), ("Output: Git", "Output Selection: Git"));
    assert_eq!(output("Git", " \n", false), None);
}

#[test]
fn a_long_or_broken_name_makes_one_short_label() {
    assert_eq!(title("a\nb"), "a");
    assert!(title(&"я".repeat(500)).chars().count() <= 101);
}
