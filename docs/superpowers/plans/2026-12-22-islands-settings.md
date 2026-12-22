# Settings Editor in the Islands Design

**Goal:** the Settings editor looks like the rest of the Islands design and is laid out like IntelliJ IDEA's settings dialog. The classic design stays upstream's.

**Approach:** `settings_editor_pane` branches on `rscode.design`. The Islands layout lives in `app/src/workbench/settings_editor_view/islands.rs` and shares the model, the commands, the focus handles and the controls with the classic one.

- [x] Modal frame: the shell with a 40px header and two cards. Left: search and the category tree. Right: the page.
- [x] Tree: 24px inset rows with a filled selection, top level in semibold.
- [x] Page: one category at a time (`app/src/settings_editor.rs::page_rows`). Its path is a breadcrumb with Back and Forward, subgroups are titled dividers, and clearing the search returns to the page.
- [x] Rows: a checkbox beside its title, other controls in a column beside the title (stacked when the page is narrow), descriptions dimmed below.
- [x] Settings still apply at once, so there is no OK, Cancel or Apply.
- [x] Tests for the page rows, the Back and Forward history, the return from a search and the classic look. Screenshots in dark and light themes.
