# Frame Budget

A panel next to Output that shows the stage times of each frame of a running app against a per-frame budget (33.3 ms at 30 fps by default), with a baseline to compare a change against and a Markdown report of a run. It shows in a workspace with an Xcode project or workspace, a Podfile or a Package.swift, and in any other once one of its commands runs or an app's output has a frame time.

## Sources

Every source turns into samples `{ t, frame?, stage, ms }`; the samples of one frame make one bar.

- **App output**: the lines a simulator Run or debug session of the Xcode extension prints, through `rscode.xcode`'s `observeAppOutput` (`port/extensions/xcode/api.js`), and the program output of other debug sessions of type `lldb-dap`, `sweetpad-lldb`, `swift`, `swift-lldb` or `lldb` (a Mac app, or a device app debugged through SweetPad), joined into lines from their DAP `output` events (`lib/dap.js::createTracker`). A plain Run reaches it only while App Log's Capture Run Output is on, as in App Log. `rscode.frameBudget.patterns` finds the times in those lines.
- **Simulator signposts**: Frame Budget: Attach to Simulator Signposts... picks a booted simulator and one of its apps (or Any App), then follows `xcrun simctl spawn <udid> log stream --style ndjson --level info --signpost --predicate 'process == "<executable>" AND subsystem == "..." AND category == "..."'`. Each os_signpost interval, its begin and end paired, is a sample named after the signpost; a log message goes through the patterns, so an app's `os_log` timing lines work too.
- **Device console**: Frame Budget: Launch on Device with Console... picks a paired device and one of your apps on it, then relaunches it with `xcrun devicectl device process launch --console --terminate-existing --device <id> <bundle id> -- <rscode.frameBudget.launchArguments>`. Its stdout and stderr go through the patterns as they arrive. `DEVICECTL_CHILD_NSUnbufferedIO=YES` keeps `print` lines from arriving in 4 KB blocks.
- **Device recording**: Frame Budget: Record Device Signposts... attaches `xcrun xctrace record --device <udid> --instrument os_signpost --instrument os_log --attach <process>` to a running app until Stop, then exports the `os-signpost` and `os-log` tables (`xctrace export --xpath`) and imports them.
- **Import Trace or Log...**: an `.trace` bundle (both tables are exported first), the XML of `xctrace export` (an `os-signpost` table, an interval table such as `OSSignpostIntervals`, or an `os-log` table), NDJSON of `log show` or `log stream --style ndjson`, or any text log, a JSON-lines file of the app's own included, whose lines go through the patterns. A line that starts with a `log`-style timestamp keeps its time; a line without one gives no frame rate.

What a device allows live. `log stream` has no device option and `log collect --device` makes an archive after the fact, so os_log and signposts of a device cannot be read live with the tools Xcode ships. The live device sources are the app's stdout and stderr: devicectl's console (a launch through Frame Budget) or a debug session's output (SweetPad). Some iOS versions end a devicectl console session after a while; a debug session has no such limit. Signposts and os_log of a device come from a recording, read when it stops, or from a saved trace.

## Patterns

`rscode.frameBudget.patterns` lists JavaScript regular expressions with named groups. The first pattern that matches a line gives its samples; patterns see at most the first 4096 characters of a line.

- One stage per line: groups `stage` and `ms`. The default, `Tagged stage time`, reads `[perf] detector: 10.2 ms` and `[timing] frame=12 inference=9.8ms`.
- Several stages per line: `stages` lists group names, each holding the time of the stage it is named after: `{ "pattern": "STATS(?=(?:.*?\\bdet=(?<det>[\\d.]+))?)(?=(?:.*?\\binf=(?<inf>[\\d.]+))?)", "stages": ["det", "inf"] }`. A lookahead with an optional group per stage takes the keys in any order and leaves out a stage the line lacks.
- `frame`: the group with a frame id (a group named `frame` is used without it). Samples with the same id make one frame; up to four frames stay open, so a pipelined stage can arrive after the next frame began.
- `unit`: `ms` (default), `us`, `s` or `ns`.

A line with several stages and no frame id is one frame. Single stages without an id join one frame until a stage repeats, which starts the next; a frame with no new sample for 300 ms is complete. A signpost's frame id is `frame <n>` (or `frame=<n>`) in its begin message.

A configuration extension can contribute the patterns, and the other settings, for one app with `configurationDefaults`: the settings are window-scoped and allow it. A user or workspace value replaces the contributed list. An untrusted workspace's own value of `patterns` and `launchArguments` is ignored.

Other settings: `budgetMs`; `frameStage`, a stage that is the whole frame's time rather than a part (the other stages are drawn inside it, the rest grey); `windowFrames`, the frames the chart and the statistics cover (300); `signpostSubsystem`, `signpostCategory` and `signpostNames`, which signposts and log messages count.

## The panel

- The chart: the last `windowFrames` frames as stacked bars, one color per stage, with the budget as a dashed line. The part of a frame over the budget is tinted and marked on top.
- The table: p50, p90, p99 and max of each stage and of the frame, and the stage's share of the budget (its mean time per frame divided by the budget).
- FPS (over the last 60 frames), frames, frames over budget, and the verdict: Within Budget when the p90 frame time is at or under the budget.
- Pause stops taking frames, to look at these. Clear empties the window.
- Save Baseline... keeps the frames of the window as JSON in the workspace's storage or a chosen file. Compare with Baseline... shows per stage the median before and now, the change in ms and percent, a 95% interval of the change, p and a hint.
- Export Report... writes a Markdown report: date, device, source, budget, frames, frame rate, over-budget count, the verdict, the stage table and, after a comparison, the comparison table.

The comparison. The change is the median of this run minus that of the baseline. The interval is a percentile bootstrap of that difference: 1000 resamples of each run with a seeded generator, so that one comparison always gives the same interval, of at most 2000 values taken at an even stride from a longer run. p is the two-sided Mann-Whitney U test by the normal approximation with the tie and continuity corrections. The hint says Faster or Slower only when p < 0.05 and the interval leaves out 0, else No Clear Change. Frame times follow each other in time, which the test assumes they do not, so p reads as a hint: compare runs of the same scene, device and thermal state.

## Performance

Taking a sample is a push into the frame assembler and, when a frame is complete, into a ring of `windowFrames` frames and one sorted series per stage (`lib/stats.js::SortedSeries`, a binary search and a move of at most `windowFrames` numbers per frame in and per frame out), so the percentiles of the window are read, not computed. While the view is hidden or paused nothing is sent; shown, new frames go to the page at most every 100 ms with the statistics, and the page redraws the canvas at most once per animation frame and only after a change, not while the page is hidden. Imports, NDJSON and XML yield to the extension host between chunks; files are read without blocking I/O.

## Design notes

Projects read before writing this, and what was taken:

- Android's FrameTimeline in Perfetto (perfetto.dev, `data-sources/frametimeline`): an expected and an actual slice per frame, a frame judged against its deadline, a frame identified by a token that every slice of it carries. Frame Budget takes the deadline as one budget and the token as the optional `frame` group or the `frame <n>` of a signpost's message; it has no expected timeline, since an iOS app's output carries no vsync prediction.
- Flutter DevTools' frames chart (docs.flutter.dev, `tools/devtools/performance`): one bar per frame split by thread, frames over the target in red, a Pause that freezes the chart. Frame Budget splits the bar by stage instead of thread, draws the target as a line and tints only the part over it, so that which stage pushed a frame over is visible.
- Google Benchmark's comparison (`tools/gbench/report.py`, `calc_utest`): the two-sided Mann-Whitney U test with alpha 0.05 between two sets of repetitions. Frame Budget uses the same test between two runs of frame times and adds the bootstrap interval of the median change, which says how big the change is in milliseconds, not only whether there is one.
- Instruments' os_signpost track pairs a begin and an end by process, signpost id and name. `lib/signpost.js::SignpostPairer` keys intervals the same way and reads the 64-bit `signpostID` from the NDJSON text, because `JSON.parse` rounds ids above 2^53 and two exclusive ids would merge.

A rolling window of exact sorted values rather than a histogram (HdrHistogram): the window is at most 10000 frames, so a sorted insert and remove cost microseconds, and the percentiles in a self-test report are then the exact nearest-rank values, which a reader can check against the frames.
