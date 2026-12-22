# Xcode settings pages, Apple account and Clean Build Folder

Goal: the Islands settings of the macOS app get Xcode's Apple Accounts, Locations and Components pages, and Cmd+Shift+K cleans the build folder of any project.

Decisions of the owner (2026-12-22): the app has its own sign-in with Apple ID and password and App Store Connect API keys, and does not send the user to Xcode to sign in. Cmd+Shift+K is Clean Build Folder everywhere on macOS, and Push moves to Ctrl+Shift+K.

Decisions of the director:

- The sign-in is a native form over `idmsa.apple.com` with SRP, as fastlane's spaceship and Xcodes do. The password never leaves the process: Apple gets a proof. This replaces the first idea, Apple's page in a WKWebView. It is a private protocol, so Apple can break it, and the API key form stays as the documented way in.
- Rejected: GrandSlam, Xcode's own sign-in, which also serves free personal teams. It needs device headers (anisette). macOS refuses them to an app without Apple's entitlement (AOSKit, error -45070, tried on 2026-12-22), and the other sources are a third party's server or an emulated Apple library.
- Signing must work without an API key (owner, 2026-12-22): an invited member often may not create one. After the sign-in RSCode does what Xcode's automatic signing does, over the developer portal's web services as fastlane's cert and sigh do: certificate, app id, device, profile. `xcodebuild` then signs with them locally. The API key is the second way, for whoever may create one.
- A free personal team is not on the portal and has no API keys. The page says so.
- The pages are native GPUI, macOS only, and in the Islands design only. Every process and file read runs on the background executor, and starts when the page opens.
- A value RSCode cannot read or change through a documented tool shows without a control. No button does nothing.

## Task 1: Clean Build Folder (branch `xcode-clean`)

Files: new `native/crates/app/src/clean_build.rs` (pure: detection and plan), new `native/crates/app/src/workbench/clean_build.rs` (command, confirmation, run), `app/src/workbench/commit_view.rs` (Push key), `port/extensions/xcode` (`package.json`, `commands.js`, new `lib/derived-data.js`), `port/tools/generate/idea-keymap`, menus and palette.

1. Command `rscode.cleanBuildFolder`, title `Clean Build Folder`, in the palette and beside the build entries of the menu bar.
2. The project is the nearest ancestor of the active file, inside its workspace folder, that has a marker; without an active file, the workspace folder. Several projects at one level run in turn.
3. Xcode project or workspace: the extension's `rscode.xcode.cleanBuildFolder` waits for running builds and removes the project's own DerivedData folder. The folder is the one whose `info.plist` has `WorkspacePath` equal to the container, or the configured `derivedDataPath`. A configured path is removed only when it holds that `info.plist` or Xcode's `Build` and `Index.noindex` layout, and never when it is the workspace, an ancestor of it, the home folder or the DerivedData root. `rscode.xcode.clean` keeps `xcodebuild clean`.
4. Others run the tool's own clean in the project folder: `cargo clean`; `swift package clean`; `./gradlew clean` (else `gradle clean`); `./mvnw clean` (else `mvn clean`); `dotnet clean`; `go clean`; `flutter clean`; `mix clean`; `zig` removes `zig-out` and `.zig-cache`; CMake `cmake --build <dir> --target clean` for a folder with `CMakeCache.txt`; `ninja -t clean`; `make clean` only when the makefile has that target.
5. JavaScript and Python have no such command. Candidates (`dist`, `build`, `out`, `.next`, `.nuxt`, `.svelte-kit`, `.turbo`, `.parcel-cache`, `coverage`, `*.tsbuildinfo`; `__pycache__`, `.pytest_cache`, `.mypy_cache`, `.ruff_cache`, `*.egg-info`, `build`, `dist`) are removed only when git ignores them and tracks nothing beneath them. `node_modules` and virtual environments stay. Without git nothing is removed.
6. A symbolic link is never followed. Removal of a folder asks first and lists the paths; a tool's own clean runs without a question. An untrusted workspace runs nothing.
7. Keys on macOS: `cmd-shift-k` is the new command over Delete Line, Push, `rscode.xcode.clean` and the IDEA keymap, not in a terminal; `ctrl-shift-k` is Push. Linux and Windows do not change. A key the user set still wins.

Checks: unit tests of detection, order, the git filter, symlinks and every refusal of item 3; a workbench test of the key in both keymaps; bun tests of `lib/derived-data.js` in temp folders. No test touches the real DerivedData.

## Task 2: page scaffold, Locations and Components (branch `xcode-settings`)

Files: `app/src/settings_editor/islands.rs` (node `xcode` with three pages, macOS only), new `native/crates/app/src/xcode_settings.rs` and `xcode_settings/{locations,components}.rs` (pure parsing and arguments), new `app/src/workbench/settings_editor_view/xcode.rs` and `xcode/{locations,components}.rs` (cards after the owner's screenshots: rounded card, title, grey second line, control on the right).

1. Categories without settings must survive the tree builder, the search and Back and Forward.
2. Locations: Derived Data, Archives, Compilation Cache, Command Line Tools, Custom Paths. Each location shows Default or Custom, the path and an arrow that reveals it in Finder. Values are Xcode's own preferences (`com.apple.dt.Xcode`). Confirm each key in the installed Xcode's frameworks; a key that is not confirmed is read-only or left out, and the report names it.
3. Command Line Tools lists the installed Xcodes with version and build. The change is `xcode-select --switch` through the system's administrator prompt, only on the user's choice. RSCode never sees that password.
4. Components: platforms of the selected Xcode with size and last use (`simctl runtime list -j`, `xcodebuild -showsdks -json`), Metal Toolchain (`-showComponent metalToolchain -json`), other installed runtimes. Get runs `-downloadPlatform` or `-downloadComponent` with progress and Cancel. Delete asks first and names the size. No size shows for what is not installed unless a tool reports it.
5. Predictive Code Completion, Codex, Claude Agent and Developer Documentation have no documented command: one row, `Manage in Xcode`, opens Xcode.
6. States: loading, no Xcode, tool failed (with its message and Retry).

Checks: parser tests on recorded, redacted output; workbench tests that open each page with a fake runner and press each control. No test or manual check downloads, deletes, switches Xcode or writes its preferences.

## Task 3a: sign-in core (branch `xcode-accounts`)

Files: new crate `native/crates/apple_id`, no `unsafe`, no GPUI, HTTP behind a trait.

1. Service key, hashcash (`X-Apple-HC`), SRP-6a 2048 with SHA-256 and the `s2k` and `s2k_fo` password derivations, `signin/init`, `signin/complete`.
2. Two-factor: code from a trusted device, SMS or call to a chosen trusted number, resend, wrong code, too many codes, trust of this browser. An account that has only security keys gets a clear refusal.
3. Session: `olympus/v1/session` gives name, email and teams (name, id, roles); switch of the team; check; sign-out.
4. Team API key: list, create with a name and the Developer or App Manager role, download the private key once, issuer id. Never a revoke.
5. Errors as an enum with a sentence for the user: wrong password, locked account, terms to accept, no App Store Connect access, rate limit, protocol changed, offline.
6. Secrets: the password and derived values are zeroized and never in `Debug`, logs, errors, arguments or files. Cookies serialize only for the Keychain. Requests go to `idmsa.apple.com` and `appstoreconnect.apple.com` over https only, and a redirect elsewhere fails. No automatic retry of a sign-in.

Checks: SRP and derivation vectors from an independent implementation, hashcash vectors, every flow against a scripted transport, a test that no secret shows in `Debug` or errors. Against Apple's servers only the reads without an account.

## Task 3c: signing without an API key

Part 1, branch `xcode-accounts`, module `portal` of `apple_id`: over `https://developer.apple.com/services-account/QH65B2/` with the same session. Portal teams with the member's role and rights; list and create a development certificate from a CSR; list and register a device; list, find and create an explicit app id and its capabilities; list, create and download a development profile. A right the member lacks is its own error and names who can grant it. Never a revoke, a delete or a change of an existing object.

Part 2, branch `xcode-settings`, after 2, 3a and part 1:

1. The private key is made on this Mac and stays in the login Keychain, usable by `codesign`. An identity of the team that is already in the Keychain is used first.
2. Before a build for a device, the app reads team, bundle id and entitlements of every signed target of the scheme, reuses an installed profile that fits (team, bundle id, device, certificate, entitlements, not expired) and creates only what is missing. The first creation of each kind asks and names it: certificate, device, app id.
3. `xcodebuild` gets the result for this build only, by an xcconfig outside the project (`CODE_SIGN_STYLE = Manual`, team, identity, and a profile per target), so package and framework targets get no profile. The project files do not change.
4. Order: a complete API key; else the signed-in account; else Xcode's own account as today. The build log names the one used. A project that is already on manual signing stays as it is.
5. Distribution is Task 3d.

Checks: scripted transport for each call and refusal; profile matching on synthetic profiles; an xcconfig test on a sample project with an app, an extension, a framework and a package through `-showBuildSettings`, no device or account needed.

## Task 3d: Export and Upload with the signed-in account (owner, 2026-12-22)

Part 1, branch `xcode-accounts`:

1. `portal`: distribution certificate from a CSR, App Store, ad hoc and Developer ID profiles (list, create, download), with the same rules: ask first, never revoke, a typed error for a missing right or a reached certificate limit.
2. Module `upload`: find the app by bundle id, then `buildUploads` and `buildUploadFiles` (reserve, send the parts by `uploadOperations`, commit with the checksum, read the state and its errors), after Apple's documented App Store Connect API, over the web session's `iris/v1`. The file is read in parts, with progress and cancel. The upload hosts come from Apple's answer: https and an `apple.com` host only, and session cookies never go to them.
3. That `iris/v1` takes these writes from a web session has no proof in open source. An answer that refuses the method is its own error, `UploadNotAvailable`.

Part 2, branch `xcode-settings`, `port/extensions/xcode/distribution.js` and `lib/archive.js`:

1. Export with the account: `ExportOptions.plist` with `signingStyle` manual, the team, the distribution identity of the Keychain and `provisioningProfiles` for every bundle id in the archive, extensions included. Without a distribution identity: ask, then create one; when the limit is reached or the right is missing, say who can help. Methods follow the member's rights.
2. Upload with the account: export to a file, then the `upload` module. On `UploadNotAvailable`: `xcrun altool --upload-package` with the Apple ID and an app-specific password, which the user makes at account.apple.com and types once. It goes to the Keychain and reaches `altool` by stdin, never by an argument.
3. The confirmation before an upload stays and names the app, version, build, team, account and way. After it, the state (processing, failed with Apple's messages, done) shows, and a second upload of the same build is not started by itself.
4. Validate with the account uses `altool --validate-app` when an app-specific password is there, else says what it needs.
5. Order as in Task 3c: API key, signed-in account, Xcode's account.

Checks: scripted transport for reserve, parts, commit, refusal, cancel and a foreign upload host; the options plist for an app with two extensions; the arguments and stdin of `altool`. No agent uploads anything.

## Task 3b: Apple Accounts page (branch `xcode-settings`, after 2 and 3a)

Files: `app/src/workbench/settings_editor_view/xcode/accounts.rs`, `app/src/xcode_settings/accounts.rs`, `port/extensions/xcode/build.js` and the other callers of `xcodebuild`.

1. Empty state after the owner's screenshot: Apple logo, `Sign in to your Apple Account`, second line, `Sign In...`; under it `Add API Key...`.
2. The form: Apple ID, password (masked, no undo history, no accessibility value, cleared when it is sent or closed), then the code with `Resend Code` and `Text Me`. Errors show in the form.
3. Signed in: name, email, teams with roles, `Create API Key...` (asks first: names the team, the key and its role), `Sign Out`. The session lives in the Keychain. A refused session shows `Session expired` and `Sign In Again...`.
4. A created key goes to `~/.appstoreconnect/private_keys/AuthKey_<id>.p8` (folder 0700, file 0600, never over an existing file).
5. The key form takes the file, key id (from the file name) and issuer id, checks shape, then verifies with `xcrun altool --list-providers --api-key --api-issuer --p8-file-path`. Both ways write the user's settings `rscode.xcode.distribution.apiKeyPath`, `apiKeyId` and `apiKeyIssuerId`.
6. Build, run, test and archive pass the three `-authenticationKey*` arguments whenever they pass `-allowProvisioningUpdates` and the key is complete, through `lib/archive.js` `authArgs`. An incomplete key names what is missing.
7. The messages that send the user to Xcode's Accounts name the new page first.

Checks: workbench tests of each state with a scripted transport; file permissions; `authArgs` in each caller; a security review of the diff. The owner signs in: no agent enters a credential.

## Task 4: land

Merge `xcode-clean` and `xcode-accounts` into `xcode-settings`; `docs/workbench.md`, `docs/extensions.md`, `docs/debug.md`, `port/notes.md` (decisions, traps); `cargo gc clippy --workspace --all-targets --locked -- -D warnings`, `cargo-test -p app`, `bun test port/tools port/extensions`, `ledger-check`, `docs-check`; open the built app and look at the three pages, the sign-in form and the clean of a sample project.
