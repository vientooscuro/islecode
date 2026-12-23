//! What the server offers: the tools with their descriptions, and which of them a project's grants open.
//!
//! A description is fixed text. Nothing of a project may get into one, because an agent reads it as instructions.

use serde_json::{Value, json};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Tool {
    RequestAccess,
    EditorState,
    ReadOpenFile,
    Problems,
    TestResults,
    Symbols,
    DebuggerState,
    QueryDatabase,
    OpenFile,
    RunTests,
}

/// What the user has to allow for a tool.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Grant {
    Nothing,
    Read,
    /// The second switch of the same question: the debugger and the databases.
    Inspect,
    Act,
}

/// What the grants of one project open. The default is nothing.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Access {
    pub read: bool,
    pub inspect: bool,
    /// The project has a database that its user opened to agents.
    pub data: bool,
    pub act: bool,
}

const ALL: [Tool; 10] = [
    Tool::RequestAccess,
    Tool::EditorState,
    Tool::ReadOpenFile,
    Tool::Problems,
    Tool::TestResults,
    Tool::Symbols,
    Tool::DebuggerState,
    Tool::QueryDatabase,
    Tool::OpenFile,
    Tool::RunTests,
];

impl Access {
    pub fn allows(self, tool: Tool) -> bool {
        let granted = match tool.grant() {
            Grant::Nothing => true,
            Grant::Read => self.read,
            Grant::Inspect => self.inspect && (tool != Tool::QueryDatabase || self.data),
            Grant::Act => self.act,
        };
        granted && tool.works_here()
    }

    /// The way to ask is there only while there is something to ask for.
    pub fn tools(self) -> impl Iterator<Item = Tool> {
        ALL.into_iter().filter(move |tool| if *tool == Tool::RequestAccess { !self.read } else { self.allows(*tool) })
    }

    pub fn names(self) -> String {
        self.tools().map(Tool::name).collect::<Vec<_>>().join(", ")
    }

    pub fn definitions(self) -> Vec<Value> {
        self.tools().map(Tool::definition).collect()
    }
}

impl Tool {
    pub fn named(name: &str) -> Option<Tool> {
        ALL.into_iter().find(|tool| tool.name() == name)
    }

    pub fn name(self) -> &'static str {
        match self {
            Tool::RequestAccess => "request_access",
            Tool::EditorState => "editor_state",
            Tool::ReadOpenFile => "read_open_file",
            Tool::Problems => "problems",
            Tool::TestResults => "test_results",
            Tool::Symbols => "symbols",
            Tool::DebuggerState => "debugger_state",
            Tool::QueryDatabase => "query_database",
            Tool::OpenFile => "open_file",
            Tool::RunTests => "run_tests",
        }
    }

    pub fn grant(self) -> Grant {
        match self {
            Tool::RequestAccess => Grant::Nothing,
            Tool::EditorState | Tool::ReadOpenFile | Tool::Problems | Tool::TestResults | Tool::Symbols => Grant::Read,
            Tool::DebuggerState | Tool::QueryDatabase => Grant::Inspect,
            Tool::OpenFile | Tool::RunTests => Grant::Act,
        }
    }

    /// Every path is checked against links, which only Unix can do for now (`agent_tree::checked_file`), so elsewhere
    /// the tools whose answers name files do not exist.
    pub fn works_here(self) -> bool {
        cfg!(unix) || matches!(self, Tool::RequestAccess | Tool::QueryDatabase)
    }

    fn definition(self) -> Value {
        let text = |description: &str| json!({ "type": "string", "description": description });
        let line = |description: &str| json!({ "type": "integer", "minimum": 1, "description": description });
        let path = || text("An absolute path, or one relative to the project folder.");
        let (title, description, properties, required): (_, _, Value, &[&str]) = match self {
            Tool::RequestAccess => (
                "Ask for Access",
                "IsleCode, the user's code editor, runs with the MCP server on, but the user has not opened this project to agents outside of it. Call this once when the state of the editor would help: unsaved text, the selection, problems, test results, the debugger. The user answers in IsleCode, and the tools appear after that.",
                json!({}),
                &[],
            ),
            Tool::EditorState => (
                "Editor State",
                "What the user has open in IsleCode: the project folder, the active file with the cursor and the selected text, and the open files with whether each has unsaved changes.",
                json!({}),
                &[],
            ),
            Tool::ReadOpenFile => (
                "Read Open File",
                "The text of a file as it is in the editor, with changes that are not on the disk yet. For a file without unsaved changes read the file itself.",
                json!({ "path": path(), "start_line": line("The first line to return, 1 without it.") }),
                &["path"],
            ),
            Tool::Problems => (
                "Problems",
                "The errors and warnings that language servers, linters and builds reported in IsleCode, of one file or of the whole project.",
                json!({ "path": path(), "severity": { "type": "string", "enum": ["error", "warning", "info", "hint"], "description": "The least severe kind to return, warning without it." } }),
                &[],
            ),
            Tool::TestResults => ("Test Results", "The last test run in IsleCode: its state, the counts, and each failed test with its message and place.", json!({}), &[]),
            Tool::Symbols => ("Symbols", "The outline of an open file from its language server: classes, functions and so on with their lines.", json!({ "path": path() }), &["path"]),
            Tool::DebuggerState => (
                "Debugger State",
                "The debug sessions in IsleCode: where each thread stopped and why, its call stack, the type and message of an exception, and the names and types of the variables in view. Values of variables are never included.",
                json!({}),
                &[],
            ),
            Tool::QueryDatabase => (
                "Query Database",
                "Runs one query that only reads on a database of the project the user opened to agents, and returns up to 100 rows. Without a source it names the databases.",
                json!({
                    "source": text("The name of the database, as this tool lists it."),
                    "query": text("One read-only statement in the dialect of the database, or an EJSON filter for MongoDB."),
                    "collection": text("The collection of a MongoDB filter."),
                }),
                &[],
            ),
            Tool::OpenFile => (
                "Open File",
                "Shows a file of the project to the user in IsleCode, at a line. It does not take the keyboard from the user.",
                json!({ "path": path(), "line": line("The line to show."), "column": line("The column of that line.") }),
                &["path"],
            ),
            Tool::RunTests => (
                "Run Tests",
                "Asks the user to run tests in IsleCode's test explorer. The user sees which tests and decides each time. Read test_results for the outcome. Without a path and a name it means all tests.",
                json!({ "path": text("Run the tests of this file only."), "name": text("Run the tests with this name only, as the test explorer shows it.") }),
                &[],
            ),
        };
        json!({
            "name": self.name(),
            "title": title,
            "description": description,
            "inputSchema": { "type": "object", "properties": properties, "required": required, "additionalProperties": false },
            "annotations": { "title": title, "readOnlyHint": self.grant() != Grant::Act, "destructiveHint": false, "openWorldHint": false },
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(access: Access) -> Vec<&'static str> {
        access.tools().map(Tool::name).collect()
    }

    #[cfg(unix)]
    #[test]
    fn only_what_is_granted_is_named() {
        assert_eq!(names(Access::default()), ["request_access"]);
        let read = Access { read: true, ..Default::default() };
        assert_eq!(names(read), ["editor_state", "read_open_file", "problems", "test_results", "symbols"]);
        assert!(!names(Access { data: true, ..read }).contains(&"query_database"), "a database needs the second switch too");
        let inspect = Access { inspect: true, ..read };
        assert_eq!(names(inspect)[5..], ["debugger_state"], "no database is open to agents");
        assert_eq!(names(Access { data: true, ..inspect })[5..], ["debugger_state", "query_database"]);
        assert_eq!(names(Access { act: true, ..Default::default() }), ["request_access", "open_file", "run_tests"]);
    }

    #[test]
    fn each_tool_has_a_name_and_a_strict_schema() {
        for tool in ALL {
            let definition = tool.definition();
            assert_eq!(Tool::named(tool.name()), Some(tool));
            assert_eq!(definition["inputSchema"]["additionalProperties"], false);
            assert!(definition["description"].as_str().unwrap().len() < 500);
            assert_eq!(definition["annotations"]["readOnlyHint"], tool.grant() != Grant::Act);
        }
        assert_eq!(Tool::named("run_command"), None);
    }
}
