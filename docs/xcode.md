# Xcode: Clean Build Folder, link errors, binary size, settings pages, Apple Account

What the app itself does around Xcode. The extension `port/extensions/xcode` (project tree, build, run, archive) is in [debug.md](debug.md) and [extensions.md](extensions.md), except for its two parts below: Link errors and Analyze Binary Size. The decisions and their sources are in `port/notes.md`, "Clean Build Folder, Xcode settings and the Apple Account".

## What is where

| Code | What it does |
|---|---|
| `app/src/clean_build.rs` | Finds the project of a file and plans its clean. Reads the disk and asks git, changes nothing until `remove`. |
| `app/src/workbench/clean_build.rs` | The command `rscode.cleanBuildFolder`, its key, the question and the run. |
| `port/extensions/xcode/lib/derived-data.js` | Which derived data folder belongs to an Xcode project, and why one must stay. |
| `port/extensions/xcode/lib/link-errors.js`, `port/extensions/xcode/lib/link-source.js` | What the linker's failure says, and which source it comes from. |
| `port/extensions/xcode/size.js`, `port/extensions/xcode/lib/link-map.js` | Analyze Binary Size: the build, the link maps and the page. |
| `port/extensions/xcode/lib/scheme-list.js`, `port/extensions/xcode/lib/scheme-picker.js` | The scheme menu: the schemes of every workspace, hidden and ordered as in Xcode, and Recent. |
| `port/extensions/xcode/lib/shared-run.js` | One `xcodebuild -list` for everybody who asks at the same time (`ui.js::listContainer`). |
| `port/extensions/xcode/manage-schemes.js`, `port/extensions/schemes/scheme-editor.js` | The Manage Schemes and Edit Scheme sheets. |
| `app/src/xcode_settings.rs`, `app/src/xcode_settings` | What the settings pages read and every call they make, without drawing. |
| `app/src/workbench/settings_editor_view/xcode.rs` and its folder | The three pages: Apple Accounts, Locations, Components. |
| `app/src/apple_account.rs` | The one Apple account of the app: its state, its session, the Keychain item. |
| `apple_id` | The protocol: sign-in, second factor, session, team API keys. No GPUI, no `unsafe`, HTTP behind a trait. |

The settings pages, `apple_account` and the key exist on macOS only. The command Clean Build Folder exists on every platform, in the Command Palette and the Terminal menu.

## Clean Build Folder

`app/src/clean_build.rs::plan` takes the nearest folder with a marker, from the active file up to its workspace folder, or the workspace folder without a file. A workspace with several folders and no active file gets a message, not a guess. Every project of that one folder is cleaned, in this order: folders that need a question, Xcode projects, the tools' own cleans.

| Project | What happens |
|---|---|
| SwiftPM, Cargo, Gradle, Maven, .NET, Go, Flutter, Mix, CMake, Ninja | The tool's own clean runs as a task in the terminal, without a question, except when Cargo's target is not surely its own. Gradle and Maven use the project's wrapper when there is one. CMake cleans only build folders whose cache names this project. |
| Make | `make clean`, only when the makefile itself has that target. |
| Xcode | The extension's `rscode.xcode.cleanBuildFolder` asks, waits for running builds, then deletes the project's derived data. macOS only. |
| JavaScript, Python | Known output folders and files are deleted after a question. `node_modules` and virtual environments stay. |
| Zig | `zig-out` and `.zig-cache` are deleted after a question. |

The command refuses, and says why, when it cannot know that a folder is build output:

- JavaScript and Python output goes only when git ignores all of it and tracks nothing in it. Without a repository it stays, and it stays when git ignores the project's own marker file. Zig's two names go without a repository, but never when git tracks something in them.
- A folder that holds another git repository, or that cannot be read to its end, stays.
- A symbolic link is not followed and not deleted. A tool whose output folder is a link, in the project or in a module right below it, does not run: it would empty the target.
- `cargo clean` runs without a question only when its folder is `target` in the root of a cargo workspace inside the workspace folder, and no link. Every other folder needs a question that names its real path. Without an answer from `cargo metadata` nothing runs. The clean gets the checked folders as `--target-dir` and `build.build-dir`, because the terminal can have other variables than the app, and `app/src/clean_build.rs::changed` looks again right before it runs.
- A project whose path has `${` runs no tool: a task would read it as a variable.
- git runs with `core.fsmonitor=false`, because the repository can name a program there.
- A file name that a shell could read as code is not passed to a tool.
- An untrusted workspace runs nothing. Trust, git's answer and the derived data are checked again after the question, because the question takes time.
- A derived data folder stays when its `info.plist` names another project or cannot be read, when it holds a project or a repository, or when it is or contains the workspace, the project, the home folder or the DerivedData folder of every project. A folder the user configured without an `info.plist` needs both `Build` and `Index.noindex`.

`rscode.xcode.clean` is still `xcodebuild clean` of the scheme. It has no key any more.

### Keys

| Platform | Clean Build Folder | Push |
|---|---|---|
| macOS | Cmd+Shift+K in every design and keymap, not in a terminal | Ctrl+Shift+K in Islands and in the IDEA keymap |
| Linux, Windows | none | Ctrl+Shift+K, as before |

`app/src/workbench/clean_build.rs::keybindings` comes after every extension's keys and before the user's, so a key in `keybindings.json` still wins. Delete Line loses Cmd+Shift+K on macOS, also in the LLDB prompt.

## The Dock menu

The Dock menu opens Xcode, Simulator, Device Hub and Instruments, and under More Developer Tools the rest of Xcode's tools, Activity Monitor, Console, Derived Data and the archives. An item shows only when its tool or folder exists: Xcode 27 has Device Hub instead of Simulator, and an older Xcode beside it still gives its Simulator.

The menu has two sources, because the Dock asks a running app for its menu and loads a plug-in for one that does not run. `app/src/workbench/menubar/dock.rs` is the first and also has New Window and New Terminal, `port/macos/dock-menu/DockMenu.m` the second. Change both together: `port/tools/macos/dock-menu.test.ts` compares their tools.

- The running app takes a tool from the Xcode of the frontmost window's project, then the one of `xcode-select`, then any that has it. It looks for the installed tools once, after the start and in the background, so a new Xcode shows after a restart.
- The plug-in knows no project. It looks at every opening of the menu, in a system process of macOS, and leaves out what that process cannot see.

**Trap:** macOS loads the plug-in when the app gets its place in the Dock or at login, so an updated plug-in can need `killall Dock`. Only the packaged app has it, not `cargo run`.

## The settings pages

The category is Settings > Build, Execution, Debugging > Xcode, in the Islands design. Its pages have no settings: `app/src/settings_editor/islands.rs::Page::stands_alone` keeps them in the tree and `app/src/settings_editor/islands.rs::matching_pages` lets a search find them. A new control is a variant of `app/src/workbench/settings_editor_view/xcode.rs::Control` and an entry in the page's `controls`, or the keyboard does not reach it.

- **Locations** shows and changes Derived Data, its build location, Archives, the Compilation Cache with its size limit, the Command Line Tools and Custom Paths. The values are Xcode's own preferences, so Xcode and `xcodebuild` follow them. The Custom build location shows, but only Xcode edits its paths. Changing the Command Line Tools asks first and then runs `xcode-select --switch` behind the system's administrator prompt. The app never sees that password.
- **Components** shows the platforms of the Xcode in use, the Metal Toolchain and the simulator runtimes no SDK of that Xcode uses. Get downloads a missing platform or the toolchain with `xcodebuild`, and Cancel or closing the window ends the download. Delete asks first and names the size. Predictive Code Completion, Codex, Claude Agent and Developer Documentation have no tool, so their row opens Xcode.
- **Apple Accounts** is below.

Each project can have its own Xcode: **Select Xcode Version** saves it in the user setting `rscode.xcode.projectApplicationPaths` under the path of the window's first folder. Other projects use `rscode.xcode.applicationPath`. `app/src/extension_host_start.rs::xcode_environment` gives the choice to the extension host, and from there to SweetPad, sourcekit-lsp, terminals and tasks. It never reads workspace settings, or a repository could choose an executable.

Components belong to the project's Xcode, else to the inherited one. Command Line Tools is always the choice of `xcode-select`.

**Invariant:** a page reaches the system only through `app/src/xcode_settings.rs::Tools`, on the background executor. A test replaces it, so no test runs a tool, downloads, deletes or writes a preference.

**Trap:** `xcode-select -p` answers with `DEVELOPER_DIR` when that is set. Ask with `app/src/xcode_settings.rs::Developer::Selected`, which removes the variable, to learn what `xcode-select` chose.

**Trap:** the preference domain `com.apple.dt.Xcode` also holds accounts. Read single keys, never the domain.

## The path of a sign-in

The sign-in is the web protocol of Apple's own sign-in page. It is private: Apple can change it without notice. An answer the crate does not know is `apple_id/src/error.rs::Error::ProtocolChanged`, never a guess. An API key is the documented way and needs no sign-in.

1. The form gives the password away with `app/src/input_box.rs::InputBox::take`, so no copy stays in the input. `app/src/apple_account.rs::AppleAccount::sign_in` runs on the background executor.
2. `apple_id/src/sign_in.rs::SignIn::start` reads the public key of App Store Connect's sign-in page, then a challenge, and computes the proof of work Apple asks for (`apple_id/src/hashcash.rs::mint`).
3. SRP-6a (`apple_id/src/srp.rs`) turns the password into a proof. Apple gets the Apple ID, a public number and two proofs. The derived key is wiped after use.
4. If Apple asks for a second factor, `apple_id/src/second_factor.rs::SecondFactor` takes a code from a trusted device, a text message or a call, then asks Apple to trust this browser. An account that has only security keys, or the old two-step verification, is refused with a sentence that names the API key.
5. `apple_id/src/session.rs::Session` reads the name, the email and the teams from App Store Connect. The state becomes `SignedIn` and the session goes to the Keychain.

Several accounts can be signed in. `app/src/apple_account/accounts.rs::AppleAccounts` holds ten places, each an `AppleAccount` with a session and a Keychain item of its own, and the page shows the cards of the selected one. The first item has the name that 1.151.0.7 gave its only one. A sign-in takes the first free place, and an expired account signs in again where it was. Only Apple's answer tells that an Apple ID is here twice, because it can be typed as an alias: `AppleAccounts::settle` then keeps the new session.

Later calls go through `app/src/apple_account.rs::AppleAccount::with_session` or `run`, one at a time. Each saves the session again, because Apple renews its cookies. A refused session becomes `Expired`, and no later call asks Apple until the next sign-in. `state` never waits, so a render may call it.

An account without a team of the Apple Developer Program, such as a free personal team, has no App Store Connect session, so it cannot sign in here. Xcode still signs for it.

## What is stored where

| What | Where |
|---|---|
| Password, derived key, SRP secret | Memory only, wiped after use. |
| Session: cookies, name, email, teams | The login Keychain, one item for each account that no extension can name. No other place has the name or the email. |
| App-specific password for `altool` | The login Keychain, one for each Apple ID under a service of its own. Sign Out deletes the one of the account, and the last Sign Out all of them. |
| A signing key | The login Keychain. Nobody can export it. |
| A created API key | `~/.appstoreconnect/private_keys/AuthKey_<id>.p8`, folder 0700, file 0600. A taken name gets a number, never an overwrite. |
| Path, key ID and issuer ID of the key in use | The user settings `rscode.xcode.distribution.apiKeyPath`, `apiKeyId` and `apiKeyIssuerId`. |

**Invariant:** the password never leaves the process, and no secret is in an argument, a log, an error or a `Debug` text. `apple_id/src/secret.rs::Secret` and the hand-written `Debug` of requests, sessions and states keep that. curl gets the whole request, cookies included, on stdin, because other users of the machine can read a command line.

Sign Out deletes the app-specific password of the account, forgets the session here and then ends it at Apple. When the Keychain keeps a password, the account stays signed in and the page says why. API keys, signing keys, certificates and profiles stay.

## Host rules

- `apple_id/src/client.rs::HOSTS` lists the only hosts that get a request with cookies: `idmsa.apple.com`, `appstoreconnect.apple.com` and `developer.apple.com`, over https.
- No redirect is followed. Sign-out reads the address App Store Connect gives and calls it only when it is Apple's sign-out page.
- A cookie for a domain outside `apple.com` is dropped (`apple_id/src/cookies.rs`).
- `apple_id/src/curl.rs::curl` ignores `~/.curlrc` and removes `SSLKEYLOGFILE`, `CURL_CA_BUNDLE`, `SSL_CERT_FILE` and `SSL_CERT_DIR`. A proxy that opens TLS works only when its root is in the system's trust store. The proxy itself is the one the app uses elsewhere.

## Traps

- Never repeat a password check: Apple locks an account after several wrong ones. The one repeat in `SignIn::start` comes before any proof of the password was sent.
- Without the proof of work Apple locks the account. A missing challenge ends the sign-in before the account is named.
- The trusted-browser cookies (names that start with `DES`) count only with the quotes Apple sent. Keep a cookie's value as it came.
- The verification code counts once. After a lost connection `submit` goes on behind it.
- App Store Connect names the roles of the selected team only, and another copy of the session may have switched the team. `Session::confirm_team` asks again before anything is created.
- Apple serves a new private key once. It is written to disk before anything else can fail, and `apple_id/src/error.rs::Error::KeyLost` tells the user to revoke a key that did not arrive.
- An extension can bind any key, let it through with `^` and so record what is typed. `app/src/workbench/keyboard.rs::private_key` takes the keys of a password or a code before any keybinding resolves. A new input for a secret goes into `app/src/workbench/input_box_view.rs::keys_are_private`.
- Secure event input counts for the whole system. `app/src/secure_input.rs::SecureInput` holds it only while the password has the keyboard of the active window.

## Signing, export and upload with the account

A build for a device or an export takes the first of these: a complete API key, a signed-in Apple Account, Xcode's own account. Of several accounts the one in the team of the project signs, an Admin before the others (`app/src/apple_account/accounts.rs::Members::choose`). An account that did not answer counts only when no other one fits: it may be the right one, so the user is told. An incomplete key stops with the names of the missing settings. The output channel names the one in use. Without a key and an account the arguments are the same as before, and a project on manual signing stays as it is.

A build for a simulator and a clean use none of them, so they neither ask nor read the Keychain. A build or an archive for the Mac or Catalyst takes the key or Xcode's account. So does a build whose targets have several teams, whose team is no account's, or that embeds an app or an extension of another project: the output channel says which. `port/extensions/xcode/signing-source.js::platformOf` decides by the destination of the picker, because the arguments do not tell a simulator from a device.

### A build for a device

1. `port/extensions/xcode/signing-source.js::signBuild` prints the build settings of the scheme and of the targets it depends on, and picks the ones that need a profile (`port/extensions/xcode/lib/signing-build.js::signedTargets`). The call keeps its action: `archive` builds another configuration, with other bundle IDs and entitlements.
2. `app/src/workbench/xcode_signing.rs::Job::sign` looks at the identities of the Keychain and the installed profiles first (`apple_id/src/portal.rs::choose_profile`). When they fit, Apple is not asked.
3. Only what is missing is made: a private key with its certificate, the device, the app ID, the profiles. Each has its own question. Nothing of a team is revoked, deleted or changed.
4. `app/src/xcode_signing.rs::check_entitlements` runs before the first question. An app ID that lacks a capability, a new one that needs an app group, an iCloud container or a merchant ID, and a capability whose id at the portal is not known end there, with what to do at the developer site. A profile that turned out to lack an entitlement is not made a second time.
5. The extension gets the team, the hash of the certificate and the profile UUIDs, and writes an xcconfig outside the project (`port/extensions/xcode/lib/signing-build.js::xcconfig`). Each target looks its profile up by its bundle ID, so frameworks and packages get none.

After a failure one more question offers Xcode's account for this build.

**Trap:** `xcodebuild` takes one `-xcconfig`. The user's own is included in ours. `XCODE_XCCONFIG_FILE` stands over it, so when that is set it names our file, which includes the user's.

**Trap:** `xcodebuild` refuses a profile with `IsXcodeManaged` for manual signing. `app/src/xcode_signing/profile.rs::installed` keeps these apart.

**Trap:** only a scheme takes `-derivedDataPath`. Any other call of `xcodebuild`, also one that prints settings, writes to the user's DerivedData. A test always uses a scheme and a temporary folder.

### Export, validate and upload

`_rscode.xcode.distribute` does all of it in the app. The extension names the archive and shows the progress.

1. The archive is cloned into a folder of `app/src/xcode_signing/staging.rs::Staging`, mode 0700 with a random name. From then on only the copy is read. The folder goes with the request, and `sweep` removes what a crash left.
2. The profiles are found or made as above, and `xcodebuild -exportArchive` signs with them. It exports the apps of iOS, tvOS, watchOS and visionOS. A Mac app, an Enterprise export and an archive outside the workspace and Xcode's Archives folder go to Xcode's account.
3. `app/src/xcode_signing/ipa.rs::info_plist` reads what the build is. The question shows that, the team, the account and the way.
4. The upload goes through the session. When Apple takes none from it, `altool` sends the build with an app-specific password. Validate always uses `altool`. Each use of the password has a question, and Cancel ends `altool` with its children. `altool` and `xcodebuild` run with the Xcode the user chose, never with an inherited `DEVELOPER_DIR`.
5. Apple's state of the build shows for half an hour. A build number that App Store Connect already has is not sent again.

**Invariant:** the commit is repeated only when it never left, and only after Try Again. When its answer is lost, App Store Connect is asked and nothing is sent twice.

### The team of a target

The Team field of Target Settings opens a list: the teams of the accounts with their kind and ID, the ones only the project names, None and Add Account (`port/extensions/xcode/webview/target-settings.js`). Its search also takes the ID of a team outside the accounts. It writes the ID to `DEVELOPMENT_TEAM`, as the text field before it did. The teams come after the page, and again when the page gets the focus back.

### Who may call these commands

The app cannot tell which extension calls a command (`port/notes.md`), so any may:

| Command | Answers |
|---|---|
| `_rscode.xcode.signingSource` | `account` or `none` |
| `_rscode.xcode.teams` | IDs, names and kinds of the active developer teams, the number of accounts, and whether all answered. Never an Apple ID. The answer is kept for five minutes, one with a failure for one minute, or until the accounts change. All who ask meanwhile share one read. |
| `_rscode.xcode.openAccounts` | Nothing. It opens the Apple Accounts page. |
| Any of the next two after an error | That it failed. The app shows why, as the reason can name teams and what Apple said. |
| `_rscode.xcode.prepareSigning` | Team, certificate hash and profile UUIDs, after the questions |
| `_rscode.xcode.distribute` | That it is done, with the folder of a kept export |
| `_rscode.xcode.distributionProgress` | Bytes and the output of the export, without the private path |
| `_rscode.xcode.cancelDistribution` | Nothing |

**Invariant:** a request needs a trusted workspace, one runs at a time, and a No ends it. A question says only what the app read or checked itself, with foreign names in quotes, and Return answers Cancel. No tool's output gets into a question. After a No further requests rest for one to eight seconds. What was read before a question is not read again after it. All calls of one request use the account that was chosen for its team, with the same Apple ID. So does the creation of an API key: its question names the account.

## Link errors

Apple's ld prints a failure in blocks without `error:` in them: a symbol, then who uses it. `port/extensions/xcode/lib/link-errors.js::createLinkParser` makes one issue of each, for undefined and duplicate symbols and a missing library or framework. Two architectures with the same failure give one issue. `port/extensions/xcode/lib/report-log.js::createLog` feeds it every line of a build.

ld names object files, never sources. After the lines are read, `port/extensions/xcode/lib/link-source.js::locate` looks for the one source of that name in the workspace and the line that uses the symbol. When there is none, or two, Problems shows the issue at the project file instead, and a click in Issues opens the report. An answer that comes after a new build began is dropped.

## Analyze Binary Size

Xcode: Analyze Binary Size... (also in the Product menu) builds the scheme with a link map and shows which target, library, file and symbol the bytes of each binary come from. It asks for the configuration when Archive uses another one than Build.

- The build passes `LD_GENERATE_MAP_FILE=YES` and `ENABLE_DEBUG_DYLIB=NO`. They only link again, and so does the next ordinary build, which also deletes the map.
- **Trap:** a Debug app is a stub that loads `<app>.debug.dylib`. Both links write the same map file, so without the second setting the page would show the stub.
- Sizes are bytes of the binary file for one architecture, before the App Store's compression. Resources are not in them, nor is zero-fill memory such as `__bss`.
- The text of string literals is never shown, only their size.
- The list has the binaries of the scheme's targets and those inside its products. The folder also keeps maps of other schemes. A Swift package linked into the app is one row: Xcode merges its objects into one file first.

## Check a change

- `bun test port/extensions/xcode/test/link-errors.test.ts port/extensions/xcode/test/link-source.test.ts` for the linker's messages, recorded from Xcode 27.3, and their places.
- `bun test port/extensions/xcode/test/link-map.test.ts port/extensions/xcode/test/size.test.ts` for the link map and the command.
- `port/tools/checks/cargo-test -p app clean_build` for the plan, every refusal, the key and the question.
- `bun test port/extensions/xcode/test/derived-data.test.ts` for the derived data rules, in temporary folders.
- `port/tools/checks/cargo-test -p app xcode` for the parsers and the pages with recorded output.
- `port/tools/checks/cargo-test -p app signing` for the questions, the private copy, the reader of a build and the key, over a portal in memory and a temporary keychain file.
- `RSCODE_XCODE_BUILD=1 bun test --timeout 600000 port/extensions/xcode/test/signing-build.test.ts` for the xcconfig with a real Xcode, without a device or an account.
- `port/tools/checks/cargo-test -p app apple_account` and `port/tools/checks/cargo-test -p apple_id` for the account and the protocol against a scripted transport. An ignored test asks Apple's servers for the three reads that need no account. No test signs in.
