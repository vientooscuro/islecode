//! Class and method warnings from an isolated Python AST parser. The editor buffer is data on stdin.
use std::io::Write;
use std::process::{Command, Stdio};
use std::time::Duration;

use gpui::{AppContext, Context, Task};
use serde_json::Value;

use super::Workbench;

const OWNER: &str = "rscode.pythonInspections";
const MAX_BYTES: usize = 2 * 1024 * 1024;

#[derive(Default)]
pub(super) struct Inspections {
    current: Option<(u32, u32, String)>,
    task: Option<Task<()>>,
}

impl Workbench {
    pub(super) fn schedule_python_inspections(&mut self, cx: &mut Context<Self>) {
        let target = self.editors.active().and_then(|editor| {
            let model = editor.text_model();
            let doc = &model.document;
            (doc.language_id == "python" && matches!(doc.scheme.as_str(), "file" | "untitled") && !doc.too_large_for_tokenization)
                .then(|| (editor.model_id, model.version_id, doc.uri_string()))
        });
        if self.python_inspections.current == target {
            return;
        }
        self.python_inspections.task = None;
        if let Some((_, _, old)) = std::mem::replace(&mut self.python_inspections.current, target.clone()) {
            self.remove_workbench_markers(OWNER, &old, cx);
        }
        let Some((id, version, resource)) = target else { return };
        self.python_inspections.task = Some(cx.spawn(async move |workbench, cx| {
            cx.background_executor().timer(Duration::from_millis(500)).await;
            let mut snapshot = Vec::new();
            let mut first = 0;
            loop {
                // Yield between bounded chunks so opening a large module cannot stall input.
                let Ok(Some(done)) = workbench.read_with(cx, |wb, _| {
                    let editor = wb.editors.active()?;
                    let model = editor.text_model();
                    if editor.model_id != id || model.version_id != version {
                        return None;
                    }
                    let lines = &model.document.lines;
                    let start = snapshot.len();
                    while let Some(line) = lines.get(first) {
                        if snapshot.len() + line.len() + 1 > MAX_BYTES || line.len() > 65536 {
                            return None;
                        }
                        snapshot.extend_from_slice(line.as_bytes());
                        snapshot.push(b'\n');
                        first += 1;
                        if snapshot.len() - start >= 65536 || first % 1024 == 0 {
                            break;
                        }
                    }
                    Some(first == lines.len())
                }) else { return };
                if done {
                    break;
                }
                cx.background_executor().timer(Duration::ZERO).await;
            }
            let Some(markers) = cx.background_spawn(async move { inspect(&snapshot) }).await else { return };
            if markers.is_empty() {
                return;
            }
            let _ = workbench.update(cx, |wb, cx| {
                let Some(editor) = wb.editors.active() else { return };
                if editor.model_id != id || editor.text_model().version_id != version || editor.document().language_id != "python" || editor.document().uri_string() != resource {
                    return;
                }
                let uri = editor.document().uri();
                wb.change_workbench_markers(OWNER, uri, &markers, cx);
            });
        }));
    }
}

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

fn inspect(source: &[u8]) -> Option<Vec<Value>> {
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
        let markers: Vec<_> = data.iter().filter_map(|item| crate::markers::Marker::new(OWNER, "file:///example.py", item)).collect();
        assert_eq!(markers.len(), 2);
        assert!(markers.iter().all(|marker| marker.severity == crate::markers::WARNING));
        assert_eq!(data[0]["startColumn"], 7);
        assert_eq!(data[1]["startLineNumber"], 3);
    }
}
