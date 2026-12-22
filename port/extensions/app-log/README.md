# App Log

The console of the app you run or debug, in a panel next to Output, with event lines (analytics and the like) grouped, counted and filtered by name, so that they no longer bury the rest of the log. It shows in a workspace with an Xcode project or workspace, a Podfile or a Package.swift, and in any other once one of its commands runs or a debugged app prints a line.

## Sources

- **Run**: a simulator Run that the Xcode extension launches itself (`simctl launch --console`), seen through `rscode.xcode`'s API, `observeAppOutput` (`port/extensions/xcode/api.js`). That is Run with diagnostics, and every simulator Run while App Log: Capture Run Output is on (`rscode.appLog.captureRun`, off by default). Otherwise Run stays with SweetPad, whose terminal no extension can read.
- **Debug**: a simulator debug session (F5) of the Xcode extension launches the app with its stdout and stderr redirected to two files (`simctl launch --stdout --stderr`) and follows them (`port/extensions/xcode/lib/app-output.js::OutputTail`). The lines go to the session's Debug Console, as in Xcode, and to App Log. Other debug sessions of type `lldb-dap`, `sweetpad-lldb`, `swift`, `swift-lldb` or `lldb` (a Mac app, a device through SweetPad) reach App Log through their DAP `output` events of category `stdout`, `stderr` or `console`, joined into lines (`lib/sources.js::createTracker`).
- **Log Stream**: App Log: Attach to Simulator Log Stream... picks a booted simulator and one of its apps, then follows `xcrun simctl spawn <udid> log stream --style ndjson --level debug --predicate 'process == "<executable>"'`. Errors and faults count as stderr. App Log: Stop Simulator Log Stream, or a new attach, stops it.

## Events

`rscode.appLog.eventPatterns` lists JavaScript regular expressions with a named group `event` and an optional group `params`. The first pattern that matches a line makes it an event line with that name; other lines are Other Lines. An entry may also have `continuation`, an expression for the lines after an event line that belong to it (its parameters printed as JSON on the following lines, for example): matching lines from the same source and stream join the event until a line does not match, and are counted, filtered, copied and saved with it. The defaults recognize `[Analytics] name {...}` style tags, `Analytics event: name` prefixes, the debug log of Firebase Analytics and JSON lines with an `event`, `eventName`, `event_name` or `name` key. An untrusted workspace's own value of the setting is ignored.

## The view

- Left: the events with their counts over the lines kept, sorted by Count, Name or Last Seen. A box shows or hides an event. Only This shows one event (or, on Other Lines, only the plain lines), Hide All hides every event and Show All shows everything again. After Only This or Hide All, an event that appears later stays hidden until it is checked. The choices are kept per workspace.
- Top: the text filter of the Output view (comma separated, `!` excludes, case ignored), matched against the line, its continuation lines and its event name; All Lines or Events Only; Pause; Clear; Copy Visible and Save As..., which take the lines shown.
- Right: the lines, with time, source, event and text. Only the rows in view are drawn.

## Performance

Lines go into a ring buffer of `rscode.appLog.maxLines` lines (20000 by default). While the view is hidden or paused, receiving a line is a push into that buffer and nothing else: no pattern runs, no timer, no message. A shown view gets the buffer in chunks of 2000 lines between which the extension host does its other work, then new lines in batches at most every 100 ms. Patterns see at most the first 4096 characters of a line and run once per line. The page keeps its own copy of the lines, filters only the new ones as they arrive, draws the rows in view from a pool and updates the event list at most four times a second.

## Design notes

Three open-source log viewers that filter by event or level set the design:

- Android Studio's Logcat: a query of `key:value` terms with `-` for exclusion, and a per-project list of tags to ignore. App Log's per-event boxes and Only This follow its tag list; the text filter stays the one of the Output view (`native/crates/app/src/output/filter.rs`), so that one syntax works in both panels.
- lnav: log formats are JSON files of regular expressions with named groups (`(?<timestamp>...)`, `(?<body>...)`), and a line that matches no format continues the previous message. `rscode.appLog.eventPatterns` uses the same named-group contract, and `continuation` the same idea, but limited to lines that match it, so that a plain line after an event is not taken into it.
- macOS Console: filters by process with predicates and shows the unified log. The log stream source uses the same predicate (`process == "name"`) inside the simulator rather than parsing a whole-system stream.

How a plain Run reaches App Log. SweetPad launches it with `simctl launch --console-pty` in its own task terminal; an extension cannot read that terminal without a proposed API granted in the product file, and SweetPad is not patched. Three ways were weighed: leaving Run to SweetPad (no output for App Log), sending every simulator Run through the Xcode extension's own launch whenever App Log observes (a different Run for every user of an Xcode project, since App Log activates there), or doing that only on request. App Log takes the last: Capture Run Output (`rscode.appLog.captureRun`, off by default) makes a Run on a chosen iOS simulator take the path Run with diagnostics already uses (build, install, `simctl launch --console`, output in the Xcode output and App Log). A device, a Mac and a destination not chosen yet stay with SweetPad. Debugging always captures the output, so that path needs no setting.

Output buffering. Written to a pipe or a file, an app's stdout is block-buffered: `print` lines show up in 4 KB blocks or at exit. A smoke run on a booted simulator printed nothing in 2.6 s without `NSUnbufferedIO` and every line within half a second with it, for both the file and the console launch, so both set `SIMCTL_CHILD_NSUnbufferedIO=YES` as Xcode does, unless the environment already sets it. The files go to the simulator's own tmp folder (`<device>/data/tmp`): the simulator does not create a file in the Mac's temporary folders, and simctl then redirects to nothing.

The filtering runs in the page on its copy of the lines, not in the extension host with a window of rows per scroll: a change of a filter or a scroll then costs no round trip, at the price of a second copy of at most `rscode.appLog.maxLines` lines. The model (`webview/core.js`) is one file both sides load, so the tests cover the code the page runs.
