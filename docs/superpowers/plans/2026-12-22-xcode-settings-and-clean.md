# Xcode settings pages, Apple account and Clean Build Folder

Goal: the Islands settings of the macOS app get Xcode's Apple Accounts, Locations and Components pages, and Cmd+Shift+K cleans the build folder of any project.

Decisions of the owner (2026-12-22): the app has its own sign-in window and App Store Connect API keys, and does not send the user to Xcode to sign in. Cmd+Shift+K is Clean Build Folder everywhere on macOS, and Push moves to Ctrl+Shift+K.

Decisions of the director:

- The sign-in window shows Apple's own page in a WKWebView. Apple handles the password, two-factor codes and passkeys. RSCode never reads a field, a cookie or a password. Rejected: a form of our own over Apple's private SRP protocol.
- `xcodebuild` takes an account of Xcode or an API key, so the web session signs nothing. The page says so, and the API key is what signs builds. The window helps to create the key.
- The pages are native GPUI, macOS only, and in the Islands design only. Every process and file read runs on the background executor, and starts when the page opens.
- A value RSCode cannot read or change through a documented tool shows without a control. No button does nothing.

## Task 1: Clean Build Folder (branch `xcode-clean`)

Files: new `native/crates/app/src/clean_build.rs` (pure: detection and plan), new `native/crates/app/src/workbench/clean_build.rs` (command, confirmation, run), `workbench/commit_view.rs` (Push key), `port/extensions/xcode` (`package.json`, `commands.js`, new `lib/derived-data.js`), `port/tools/generate/idea-keymap`, menus and palette.

1. Command `rscode.cleanBuildFolder`, title `Clean Build Folder`, in the palette and beside the build entries of the menu bar.
2. The project is the nearest ancestor of the active file, inside its workspace folder, that has a marker; without an active file, the workspace folder. Several projects at one level run in turn.
3. Xcode project or workspace: the extension's `rscode.xcode.cleanBuildFolder` waits for running builds and removes the project's own DerivedData folder. The folder is the one whose `info.plist` has `WorkspacePath` equal to the container, or the configured `derivedDataPath`. A configured path is removed only when it holds that `info.plist` or Xcode's `Build` and `Index.noindex` layout, and never when it is the workspace, an ancestor of it, the home folder or the DerivedData root. `rscode.xcode.clean` keeps `xcodebuild clean`.
4. Others run the tool's own clean in the project folder: `cargo clean`; `swift package clean`; `./gradlew clean` (else `gradle clean`); `./mvnw clean` (else `mvn clean`); `dotnet clean`; `go clean`; `flutter clean`; `mix clean`; `zig` removes `zig-out` and `.zig-cache`; CMake `cmake --build <dir> --target clean` for a folder with `CMakeCache.txt`; `ninja -t clean`; `make clean` only when the makefile has that target.
5. JavaScript and Python have no such command. Candidates (`dist`, `build`, `out`, `.next`, `.nuxt`, `.svelte-kit`, `.turbo`, `.parcel-cache`, `coverage`, `*.tsbuildinfo`; `__pycache__`, `.pytest_cache`, `.mypy_cache`, `.ruff_cache`, `*.egg-info`, `build`, `dist`) are removed only when git ignores them and tracks nothing beneath them. `node_modules` and virtual environments stay. Without git nothing is removed.
6. A symbolic link is never followed. Removal of a folder asks first and lists the paths; a tool's own clean runs without a question. An untrusted workspace runs nothing.
7. Keys on macOS: `cmd-shift-k` is the new command over Delete Line, Push, `rscode.xcode.clean` and the IDEA keymap, not in a terminal; `ctrl-shift-k` is Push. Linux and Windows do not change. A key the user set still wins.

Checks: unit tests of detection, order, the git filter, symlinks and every refusal of item 3; a workbench test of the key in both keymaps; bun tests of `lib/derived-data.js` in temp folders. No test touches the real DerivedData.

## Task 2: page scaffold, Locations and Components (branch `xcode-settings`)

Files: `settings_editor/islands.rs` (node `xcode` with three pages, macOS only), new `native/crates/app/src/xcode_settings.rs` and `xcode_settings/{locations,components}.rs` (pure parsing and arguments), new `workbench/settings_editor_view/xcode.rs` and `xcode/{locations,components}.rs` (cards after the owner's screenshots: rounded card, title, grey second line, control on the right).

1. Categories without settings must survive the tree builder, the search and Back and Forward.
2. Locations: Derived Data, Archives, Compilation Cache, Command Line Tools, Custom Paths. Each location shows Default or Custom, the path and an arrow that reveals it in Finder. Values are Xcode's own preferences (`com.apple.dt.Xcode`). Confirm each key in the installed Xcode's frameworks; a key that is not confirmed is read-only or left out, and the report names it.
3. Command Line Tools lists the installed Xcodes with version and build. The change is `xcode-select --switch` through the system's administrator prompt, only on the user's choice. RSCode never sees that password.
4. Components: platforms of the selected Xcode with size and last use (`simctl runtime list -j`, `xcodebuild -showsdks -json`), Metal Toolchain (`-showComponent metalToolchain -json`), other installed runtimes. Get runs `-downloadPlatform` or `-downloadComponent` with progress and Cancel. Delete asks first and names the size. No size shows for what is not installed unless a tool reports it.
5. Predictive Code Completion, Codex, Claude Agent and Developer Documentation have no documented command: one row, `Manage in Xcode`, opens Xcode.
6. States: loading, no Xcode, tool failed (with its message and Retry).

Checks: parser tests on recorded, redacted output; workbench tests that open each page with a fake runner and press each control. No test or manual check downloads, deletes, switches Xcode or writes its preferences.

## Task 3: Apple Accounts (branch `xcode-settings`, after task 2)

Files: new `xcode_settings/accounts.rs`, new `native/crates/app/src/apple_sign_in.rs` (portable part) and `apple_sign_in/macos.rs` (the window, `unsafe`), `workbench/settings_editor_view/xcode/accounts.rs`, `port/extensions/xcode/build.js` and the other callers of `xcodebuild`, `docs/memory-safety.md`.

1. Empty state after the owner's screenshot: Apple logo, `Sign in to your Apple Account`, second line, `Sign In...`; under it `Add API Key...`.
2. The window is a titled NSWindow with a WKWebView on `https://appstoreconnect.apple.com/login`, its own persistent data store, none of the webview bridges or scheme handlers. The host of the main frame shows in the title. Top-level navigation stays on `https` and `apple.com`; another link opens in the browser. The page does not draw its form in a window that is not visible: the spike showed an empty frame until the window was on screen.
3. Signed in means `GET /olympus/v1/session` answers 200 inside the page (401 without a session), asked after a navigation ends. Keep only name, email and teams (name, id, role) for the page, in profile storage, never in logs. A 401 later shows `Session expired`. Sign Out clears the data store and the stored account.
4. `Create API Key...` opens `https://appstoreconnect.apple.com/access/integrations/api` in the same window. A downloaded `AuthKey_<id>.p8` goes to `~/.appstoreconnect/private_keys` (folder 0700, file 0600, never over an existing file) and fills the key form.
5. The key form takes the file, key id (from the file name) and issuer id, checks shape, then verifies with `xcrun altool --list-providers --api-key --api-issuer --p8-file-path`. It writes the existing settings `rscode.xcode.distribution.apiKeyPath`, `apiKeyId` and `apiKeyIssuerId` of the user. RSCode never reads the key.
6. Build, run, test and archive pass the three `-authenticationKey*` arguments whenever they pass `-allowProvisioningUpdates` and the key is complete, through `lib/archive.js` `authArgs`. An incomplete key names what is missing.
7. The messages that send the user to Xcode's Accounts name the new page too.

Checks: tests of the navigation rule (`apple.com.evil.example`, `http`, `data`), session parsing, the file name and permissions, `authArgs` in each caller; a security review of the diff. The owner signs in: no agent enters a credential.

## Task 4: land

Merge `xcode-clean` into `xcode-settings`; `docs/workbench.md`, `docs/extensions.md`, `docs/debug.md`, `port/notes.md` (decisions, traps); `cargo gc clippy --workspace --all-targets --locked -- -D warnings`, `cargo-test -p app`, `bun test port/tools port/extensions`, `ledger-check`, `docs-check`; open the built app and look at the three pages, the sign-in window and the clean of a sample project.
