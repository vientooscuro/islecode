# Xcode: Clean Build Folder, settings pages, Apple Account

What the app itself does around Xcode. The extension `port/extensions/xcode` (project tree, build, run, archive) is in [debug.md](debug.md) and [extensions.md](extensions.md). The decisions and their sources are in `port/notes.md`, "Clean Build Folder, Xcode settings and the Apple Account".

## What is where

| Code | What it does |
|---|---|
| `app/src/clean_build.rs` | Finds the project of a file and plans its clean. Reads the disk and asks git, changes nothing until `remove`. |
| `app/src/workbench/clean_build.rs` | The command `rscode.cleanBuildFolder`, its key, the question and the run. |
| `port/extensions/xcode/lib/derived-data.js` | Which derived data folder belongs to an Xcode project, and why one must stay. |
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

## The settings pages

The category is Settings > Build, Execution, Debugging > Xcode, in the Islands design. Its pages have no settings: `app/src/settings_editor/islands.rs::Page::stands_alone` keeps them in the tree and `app/src/settings_editor/islands.rs::matching_pages` lets a search find them. A new control is a variant of `app/src/workbench/settings_editor_view/xcode.rs::Control` and an entry in the page's `controls`, or the keyboard does not reach it.

- **Locations** shows and changes Derived Data, its build location, Archives, the Compilation Cache with its size limit, the Command Line Tools and Custom Paths. The values are Xcode's own preferences, so Xcode and `xcodebuild` follow them. The Custom build location shows, but only Xcode edits its paths. Changing the Command Line Tools asks first and then runs `xcode-select --switch` behind the system's administrator prompt. The app never sees that password.
- **Components** shows the platforms of the Xcode in use, the Metal Toolchain and the simulator runtimes no SDK of that Xcode uses. Get downloads a missing platform or the toolchain with `xcodebuild`, and Cancel or closing the window ends the download. Delete asks first and names the size. Predictive Code Completion, Codex, Claude Agent and Developer Documentation have no tool, so their row opens Xcode.
- **Apple Accounts** is below.

Components belong to the Xcode of `rscode.xcode.applicationPath`, else to the inherited one. Command Line Tools is always the choice of `xcode-select`.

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

Later calls go through `app/src/apple_account.rs::AppleAccount::with_session` or `run`, one at a time. Each saves the session again, because Apple renews its cookies. A refused session becomes `Expired`, and no later call asks Apple until the next sign-in. `state` never waits, so a render may call it.

An account without a team of the Apple Developer Program, such as a free personal team, has no App Store Connect session, so it cannot sign in here. Xcode still signs for it.

## What is stored where

| What | Where |
|---|---|
| Password, derived key, SRP secret | Memory only, wiped after use. |
| Session: cookies, name, email, teams | The login Keychain, an item of its own that no extension can name. No other place has the name or the email. |
| A created API key | `~/.appstoreconnect/private_keys/AuthKey_<id>.p8`, folder 0700, file 0600. A taken name gets a number, never an overwrite. |
| Path, key ID and issuer ID of the key in use | The user settings `rscode.xcode.distribution.apiKeyPath`, `apiKeyId` and `apiKeyIssuerId`. |

**Invariant:** the password never leaves the process, and no secret is in an argument, a log, an error or a `Debug` text. `apple_id/src/secret.rs::Secret` and the hand-written `Debug` of requests, sessions and states keep that. curl gets the whole request, cookies included, on stdin, because other users of the machine can read a command line.

Sign Out forgets the session here first and then ends it at Apple. API keys and certificates stay.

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

<!-- PLACEHOLDER: signing, export and upload with the signed-in account. Write this section with the change that adds them. -->

## Check a change

- `port/tools/checks/cargo-test -p app clean_build` for the plan, every refusal, the key and the question.
- `bun test port/extensions/xcode/test/derived-data.test.ts` for the derived data rules, in temporary folders.
- `port/tools/checks/cargo-test -p app xcode` for the parsers and the pages with recorded output.
- `port/tools/checks/cargo-test -p app apple_account` and `port/tools/checks/cargo-test -p apple_id` for the account and the protocol against a scripted transport. An ignored test asks Apple's servers for the three reads that need no account. No test signs in.
