# Native Databases pages

Goal: the pages of the Databases extension (connection form, query workspace, object and result tabs) are drawn by GPUI. No WKWebView, WebKitGTK or WebView2 is created for them. Ozma also signs in with a user name and a password.

## Approach

The extension keeps `createWebviewPanel` as the owner of the tab: title, icon, group, reveal, disposal and view states stay as they are. `webview_panels.rs` draws a panel natively when its extension is `rscode.databases` or `rscode.ozma` and its view type is one of the two the extension uses (`rscode.databases.tab` and the one in `extension.js::reveal`). For such a panel:

- no `Webview` is ever made and `panel.html` is ignored;
- `$postMessage` gives the JSON message to the page's `receive`, also while the tab is hidden, and answers true;
- the page sends JSON back with `host.send("ExtHostWebviews", "$onMessage", [handle, <JSON text>, <empty buffers>])`, the same call as the `onmessage` channel;
- the page posts `{type:"ready"}` once, when its panel is made.

The JSON messages are those of the removed pages `panel.js` and `tab.js` of the Databases extension, as of commit 9c8a62378cf, plus `setup`. They are the specification of the behavior. Do not change a message without changing the extension in the same commit.

## Modules, all under `native/crates/app/src/workbench/database_page/`

| File | Owner | Content |
|---|---|---|
| `database_page.rs`, beside the folder | Core | `Page` (state of one tab), `Pages`, the hooks in `webview_panels.rs`, inputs, focus, `post`, `receive` |
| `home.rs` | Core | Connected and saved lists, the connection form |
| `logic.rs` | Grid | Pure port of `grid.js`, with its tests |
| `grid.rs` | Grid | `DataGrid`, a GPUI entity of its own, plus the cell inspector's text |
| `state.rs` | State | Pure port of the workspace state of `panel.js` and `tab.js`, no GPUI |
| `work.rs`, `object_tab.rs` | View | Drawing of the workspace and of the object and result tabs, after the three above are merged |

Interfaces:

```rust
// logic.rs
pub(super) type Cell = Option<Box<str>>;                 // None is NULL
pub(super) struct Table { pub columns: Vec<String>, pub types: Vec<Option<String>>, pub rows: Vec<Vec<Cell>> }
impl Table { pub fn parse(result: &serde_json::Value) -> Self }
#[derive(Clone, Copy, PartialEq, Eq)] pub(super) struct Sort { pub column: usize, pub descending: bool }
pub(super) fn arrange(table: &Table, filter: &str, sort: Option<Sort>) -> Vec<u32>;
pub(super) fn to_csv / to_markdown / to_json(table: &Table, order: &[u32]) -> String;
pub(super) fn pretty(value: &Cell) -> String;
pub(super) fn find_reference(items: &[serde_json::Value], reference: &str) -> Option<usize>;
pub(super) enum AskKind { Results, Error, Structure }
pub(super) fn ask_draft(kind: AskKind, object: &str, query: &str, hint: Option<&str>) -> String;

// grid.rs
pub(super) struct GridColors { /* gpui::Rgba fields, filled by the workbench from the theme */ }
pub(super) enum GridEvent { Sorted(Option<Sort>), Selected(Option<Selected>), Open, Copy(String) }
pub(super) struct Selected { pub row: usize, pub column: usize }   // indices into Table
pub(super) struct DataGrid { /* Entity: Render + Focusable + EventEmitter<GridEvent> */ }
impl DataGrid {
    pub fn new(table: Rc<Table>, colors: GridColors, font: SharedString, cx: &mut Context<Self>) -> Self;
    pub fn set_filter(&mut self, filter: &str, cx: &mut Context<Self>) -> usize;   // rows shown
    pub fn set_colors(&mut self, colors: GridColors, cx: &mut Context<Self>);
    pub fn order(&self) -> &[u32];
    pub fn table(&self) -> &Rc<Table>;
}
```

Rules for the whole change: only rows and columns in view are laid out; no work in proportion to the rows in a render; no new `unsafe`; all four theme kinds; roles and labels as in `docs/accessibility.md`; Islands and Classic designs with the shared radius helpers; UI labels in title-style capitalization, as they are in the pages today.

## Tasks

1. Extension (JS): tests of the user name login; the three secrets never reach a log, a project file or an agent. The form message of Ozma is `{type:"connect", profile:{engine,name,host,database,user,username,remember}, save, secret, password}`. After the native pages land: remove `panel.html`, `panel.css`, `panel.js`, `results.js`, `tab.html`, `tab.js`, `grid.js` where nothing else uses them, the page builders, the `design` messages and the names in `port/tools/package/database-extensions.js`.
2. Grid: `logic.rs` and `grid.rs`.
3. State: `state.rs`.
4. Core and home: the hooks and the form with Client ID, Client Secret, User Name, Password for Ozma.
5. View: `work.rs` and `object_tab.rs`.
6. Notes and documents: the paragraph in `port/notes.md` that begins "Databases and Ozma are IsleCode additions", `docs/agent-workspace.md`.

## Checks

`port/tools/checks/cargo-test -p app database_page`, `port/tools/checks/cargo-test -p app webview`, `cargo gc clippy --workspace --all-targets --locked -- -D warnings`, `node --test port/extensions/{databases,ozma}/test/*.test.js`, `bun port/tools/ci/docs-check.ts`, and the installed app against SQLite.
