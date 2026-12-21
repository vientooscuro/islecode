//! An isolated Python AST parser. The editor buffer is data on stdin.
use std::io::Write;
use std::process::{Command, Stdio};

use serde_json::Value;

pub(super) fn interpreter() -> Option<&'static str> {
    // Never search the workspace or a project virtual environment for an executable.
    #[cfg(target_os = "macos")]
    let candidates = ["/Library/Frameworks/Python.framework/Versions/Current/bin/python3", "/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/Library/Developer/CommandLineTools/usr/bin/python3"];
    #[cfg(all(unix, not(target_os = "macos")))]
    let candidates = ["/usr/bin/python3", "/usr/local/bin/python3"];
    #[cfg(windows)]
    let candidates = [r"C:\Program Files\Python314\python.exe", r"C:\Program Files\Python313\python.exe", r"C:\Program Files\Python312\python.exe"];
    candidates.into_iter().find(|path| std::path::Path::new(path).is_file())
}

pub(super) fn inspect(source: &[u8]) -> Option<Vec<Value>> {
    let mut child = Command::new(interpreter()?)
        .args(["-I", "-S", "-c", include_str!("python_inspections/analyze.py")])
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null())
        .spawn().ok()?;
    let sent = child.stdin.take()?.write_all(source);
    let result = child.wait_with_output().ok()?;
    sent.ok()?;
    if !result.status.success() {
        return None;
    }
    serde_json::from_slice(&result.stdout).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn python_inspections_produce_editor_warnings() {
        if interpreter().is_none() {
            return;
        }
        let data = inspect(b"class Signed:\n    amount: int\n    def total(): pass\n").expect("isolated Python parser returned markers");
        let markers: Vec<_> = data.iter().filter_map(|item| crate::markers::Marker::new("test", "file:///example.py", item)).collect();
        assert_eq!(markers.len(), 2);
        assert!(markers.iter().all(|marker| marker.severity == crate::markers::WARNING));
        assert_eq!(data[0]["startColumn"], 7);
        assert_eq!(data[1]["startLineNumber"], 3);
    }
}
