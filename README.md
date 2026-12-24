<h1 align="center">
  <img src="port/assets/readme-banner.png" alt="RSCode — Visual Studio Code, rebuilt in Rust" width="100%">
</h1>

<p align="center">
  <a href="#islecode"><b>IsleCode</b></a>
  &nbsp;·&nbsp;
  <a href="https://islecode.dev/#download">Download IsleCode</a>
  &nbsp;·&nbsp;
  <a href="https://github.com/vientooscuro/islecode/releases/latest">Latest release</a>
  &nbsp;·&nbsp;
  <a href="#benchmark">Benchmark</a>
  &nbsp;·&nbsp;
  <a href="#coverage">Coverage</a>
  &nbsp;·&nbsp;
  <a href="#translation">Translation</a>
  &nbsp;·&nbsp;
  <a href="#build">Build</a>
</p>

<p align="center">
  Use your VS Code settings, shortcuts and extensions on macOS, Linux and Windows.
</p>

This fork includes IsleCode by [vientooscuro](https://github.com/vientooscuro). You can use it for paid work. The [license](#license) restricts commercial distribution of the editor and grants no rights to Anthropic.

## IsleCode

This fork of RSCode starts with the IsleCode Glass theme, Islands layout, Islands Icons and IntelliJ IDEA shortcuts. Choose "IsleCode Glass Light" in **Preferences: Color Theme** or enable `window.autoDetectColorScheme` to follow the system. [Browse the screenshot gallery](https://islecode.dev/gallery.html), [choose a package](#download) or [build from source](#build). The [benchmark](#benchmark) covers upstream RSCode.

IsleCode has its own name, profile, extension folder and credential service on macOS, Linux and Windows. The editor, Git, databases and native agent chats work independently of Xcode. Configure the Codex or Claude Code CLI to use a provider. The Xcode project navigator, SDK tools, simulators and live previews require macOS and Xcode. Windows uses regular chat sessions and leaves agent-managed worktrees and automated tools disabled.

On the first macOS launch with the default data and extension directories, if `~/.islecode` does not exist, IsleCode copies settings, keybindings, tasks, snippets, profiles and extensions from `~/.rscode`. The source stays unchanged. Secrets, machine state, `argv.json` and `mcp.json` stay out of the copy. Linux and Windows start with a separate profile. Packaged macOS builds check for updates on [IsleCode Releases](https://github.com/vientooscuro/islecode/releases). Linux, Windows and source checkouts use manual updates.

### Work with Islands

Use the buttons on the left or the default macOS shortcuts. **Project** (Cmd+1) and **Structure** (Cmd+7) can share the side bar. Structure uses document symbols from the language provider. For Python, install a provider such as Pyright. The title bar runs or debugs a launch configuration. **Pull Requests** uses GitHub search and picks up review and check status when the GitHub CLI is signed in.

- **Git** (Cmd+9) opens Log, Console and Worktrees. Filter local branches, remotes and tags independently of the history search. Maximize the bottom panel for a larger graph, then restore the previous layout.
- Select **Working Tree** in Log to review files by path or tree. Stage or unstage changes and commit the staged contents. A file with more edits on disk can appear in both lists. Select a commit to inspect its files and diff.
- **Commit** (Cmd+K or Cmd+0) opens a separate view where checkboxes select files and hunks. Dock it in the side bar to review the diff in an editor. **Push** (Ctrl+Shift+K) opens a preview. Source Control remains available from the Command Palette.
- In Islands, Cmd+K outside the terminal opens Commit even with the VS Code keymap. Use the Command Palette for commands that share this chord prefix, or bind them in `keybindings.json`. With the IDEA keymap, Escape in the Source Control message box returns to the editor and keeps the draft.

### Work with agents and data

The [guide to agents and data](docs/agent-workspace.md) covers each tool with an example, its limits and what leaves your computer. They need IsleCode 2.0.0 or later.

- **Agents** (Cmd+8) is one chat for Claude Code, Codex, Cursor and local models. Switch between them in the middle of a conversation, name one with `@` to call it for help, and attach pictures of any size.
- **Agents** also answers questions about PostgreSQL, MySQL, MariaDB, MongoDB, SQLite and Ozma. You approve each query and choose whether the provider gets the rows. A question can join several databases on your computer. Open a result in a tab or pin it to a board that you can keep in Git.
- **Agent Workspace** orders a change for review, tracks Markdown plans, and shows which worktrees are safe to remove and which would conflict. It also lists running services, setup problems, new dependencies and each agent's permissions, MCP servers and instructions.
- **Agents: Show Agent Activity** lists the Claude Code and Codex sessions of the project, those that wait for you first. **Why This Line?** finds the request behind a line.
- Run the tests a change affects, check SQL migrations for locks and data loss, open a GitHub Actions failure at its line, read JSON logs and send `.http` requests from the editor. Secret Guard warns before a key is committed or pushed, API Contract marks changes that break clients, and Already Exists finds code that an agent wrote twice.
- Design forms for C++Builder, Qt, JavaFX, Swing, Windows Forms and Avalonia with a palette, properties and event handlers. See [Form Designer](docs/agent-workspace.md#form-designer).
- Open CSV and JSON files as data, undo one turn of an agent, and compose a pull request description from facts.

### Swift and Objective-C on macOS

Install Xcode and an iOS Simulator runtime. The macOS bundle includes the Swift, clangd, lldb-dap and SweetPad extensions and the SweetPad CLI. Open a Swift package or the folder containing an Xcode project or workspace.

- In Islands, open **Project** and choose **Xcode Project** to browse groups, targets and packages. The selector remembers your choice for that workspace. Open **Target Settings...** to edit build settings, Info.plist, signing, capabilities and package dependencies.
- Choose a scheme and destination, then use Run or F5. On a simulator, inspect the call stack, filter variables, evaluate expressions in the LLDB console and follow the app's CPU, memory and I/O. Use **Show Preview** for SwiftUI or UIKit and **Debug View Hierarchy** to inspect a running or paused debug build.
- Open a string catalog, asset catalog or Core Data model to edit it visually. In Storyboard and XIB files, use **Add Object**, select a component, then edit its attributes, size, traits and connections. Control-drag between views to set up a constraint or a connection. Undo works on the source document.
- **Design** estimates UIKit layout. **Frames** shows stored rectangles. **Render** uses a simulator with standard UIKit classes. **Update Frames** writes the measured rectangles to the document. Use **Identity** > **Show in Text** to jump to the selected object's XML or **Open as Text** for the entire file.
- **Clean Build Folder** (Cmd+Shift+K on macOS) cleans the project of the active file. An Xcode project loses its derived data after a question. Cargo, SwiftPM, Gradle, CMake and similar tools run their own clean. JavaScript and Python output goes only when Git ignores it. On macOS the key replaces Delete Line, and Push is Ctrl+Shift+K. On Linux and Windows, run it from the Command Palette or the Terminal menu.
- **Settings** > **Build, Execution, Debugging** > **Xcode** has three pages. **Locations** sets Derived Data, Archives, the compilation cache, the command line tools and custom paths. **Components** downloads and deletes simulator platforms and the Metal toolchain. **Apple Accounts** holds the accounts and the App Store Connect API key.

#### Apple Account

You can sign in with an Apple ID, password and verification code. The sign-in uses the private web protocol of Apple's own sign-in page, so Apple can change or block it at any time. The password is not sent or stored: Apple gets a proof of it. The session is kept in the login Keychain. An account that has only security keys cannot sign in here. Several accounts can be signed in: the one in the team of the project signs and uploads, and Target Settings lists their teams by name.

The page lists your teams. An Account Holder or Admin can create an App Store Connect API key there, which the Xcode commands use for device builds, archives, export and upload.

A free personal team cannot sign here, because it is not in App Store Connect. Xcode still signs for it.

Without signing in you can edit, build, run on simulators, debug and use Locations, Components and Clean Build Folder. **Add API Key...** takes a key somebody else created. Without a key and an account, `xcodebuild` uses the accounts you added in Xcode.

With the account signed in and no key set, a build for a device is signed with it. An installed certificate and profile are used first. When something is missing, a question names what Apple is asked to make: a certificate, a device, an app ID or a profile. Capabilities such as Sign in with Apple, app groups and iCloud containers have to be set up at the Apple Developer site first, and App Clips need Xcode's account. The project files do not change. **Export**, **Validate** and **Upload to App Store Connect** work with the account for iOS, tvOS, watchOS and visionOS. Mac apps still use Xcode's account. Apple may refuse an upload from this session. The build then goes through Apple's altool with an app-specific password, which is kept in the login Keychain until you sign out.

The [integration report](port/plans/swift-objc-support.md#integration-evidence) covers the tested workflows, simulator limits and checks requiring an Apple account or a physical device.

### Settings

Run **Preferences: Select Keymap** to switch shortcuts. Your own `keybindings.json` takes precedence. Layout, themes, keys and variable colors have separate settings.

| Setting | Default | Effect |
| --- | --- | --- |
| `rscode.design` | `"islands"` | Set `"classic"` for the VS Code layout. |
| `rscode.keymap` | `"idea"` | Set `"vscode"` for VS Code shortcuts. |
| `rscode.toolWindows.split` | `true` | Show Structure below another side tool. |
| `rscode.toolWindows.fullWidthPanel` | `true` | Extend the bottom panel under the side bar. |
| `rscode.runWidget.enabled` | `true` | Show Run and Debug controls in the title bar. |
| `editor.semanticHighlighting.enabled` | `true` | Highlight semantic tokens from language extensions in any theme. Set to `false` to turn this off or `"configuredByTheme"` to let the theme decide. |
| `rscode.semanticHighlighting.enabled` | `true` | Color variables and parameters by scope in Python, JS, TS, TSX and Rust. You can override it per language. |
| `rscode.semanticHighlighting.colors` | `["#529D52", "#BE7070", "#3D7676", "#BE9970", "#9D527C"]` | Supply two to ten hex colors for the spectrum. |

To restore a VS Code appearance as well, choose a color theme and a file icon theme in Preferences. The [coverage](#coverage) figures describe parity with upstream in the classic configuration. [Fork decisions](port/ledger.md#work) list the intentional differences.

## Benchmark

[Compare RSCode with VS Code and Zed in the latest release notes](https://github.com/rokartur/rscode/releases/latest).

![RSCode editing its own Rust source in the Dark Modern theme](port/assets/readme-editor.png)

## Coverage

<!-- coverage:start -->
![660 of 683 items done. 420 of the 442 parts of VS Code 1.151.0 the port covers match upstream 1:1.](port/assets/coverage.svg)

The [ledger](port/ledger.md) tracks 442 parts and 241 milestone tasks. 1 work item is still open: 1 for Windows. A part matches VS Code 1:1 when upstream tests or a named check against VS Code pass. The count excludes 156 parts left out by design.

<details><summary>22 parts with open gaps · Area and milestone details</summary>

Each part counts once, even when several issues describe its gaps.

- `workbench/contrib/webview` · 9 gaps · [#595](https://github.com/rokartur/rscode/issues/595), [#444](https://github.com/rokartur/rscode/issues/444), [#414](https://github.com/rokartur/rscode/issues/414), [#402](https://github.com/rokartur/rscode/issues/402), [#864](https://github.com/rokartur/rscode/issues/864), [#366](https://github.com/rokartur/rscode/issues/366)
- `editor/browser` · 4 gaps · [#526](https://github.com/rokartur/rscode/issues/526), [#477](https://github.com/rokartur/rscode/issues/477), [#455](https://github.com/rokartur/rscode/issues/455), [#420](https://github.com/rokartur/rscode/issues/420)
- `workbench/contrib/codeEditor` · 2 gaps · [#370](https://github.com/rokartur/rscode/issues/370), [#326](https://github.com/rokartur/rscode/issues/326)
- `workbench/contrib/scm` · 2 gaps
- `workbench/contrib/terminal` · 2 gaps · [#897](https://github.com/rokartur/rscode/issues/897)
- `workbench/parts/editor` · 2 gaps · [#601](https://github.com/rokartur/rscode/issues/601)
- `workbench/parts/titlebar` · 2 gaps · [#282](https://github.com/rokartur/rscode/issues/282), [#564](https://github.com/rokartur/rscode/issues/564)
- `workbench/services/views` · 2 gaps · [#464](https://github.com/rokartur/rscode/issues/464), [#634](https://github.com/rokartur/rscode/issues/634)
- `extension/typescript-language-features` · 1 gap · [#422](https://github.com/rokartur/rscode/issues/422)
- `mainthread/MainThreadTextEditors` · 1 gap · [#601](https://github.com/rokartur/rscode/issues/601)
- `mainthread/MainThreadTreeViews` · 1 gap · [#241](https://github.com/rokartur/rscode/issues/241)
- `platform/dialogs` · 1 gap · [#394](https://github.com/rokartur/rscode/issues/394)
- `platform/environment` · 1 gap · [#352](https://github.com/rokartur/rscode/issues/352)
- `platform/files` · 1 gap · [#301](https://github.com/rokartur/rscode/issues/301)
- `platform/window` · 1 gap · [#393](https://github.com/rokartur/rscode/issues/393)
- `seam/bun-runtime` · 1 gap · [#226](https://github.com/rokartur/rscode/issues/226)
- `workbench/contrib/markers` · 1 gap · [#451](https://github.com/rokartur/rscode/issues/451)
- `workbench/parts/views` · 1 gap · [#452](https://github.com/rokartur/rscode/issues/452)
- `workbench/services/contextmenu` · 1 gap · [#716](https://github.com/rokartur/rscode/issues/716)
- `workbench/services/history` · 1 gap · [#173](https://github.com/rokartur/rscode/issues/173)
- `workbench/services/storage` · 1 gap · [#240](https://github.com/rokartur/rscode/issues/240)
- `workbench/services/textfile` · 1 gap · [#719](https://github.com/rokartur/rscode/issues/719)

**Parts by area**

- Built-in extensions: languages, themes, Git, Markdown, npm · 89 verified, 1 with gaps, 6 left out
- Workbench features: debug, Git, terminal, search, settings, extensions view · 68 verified, 5 with gaps, 34 left out
- Platform services: files, configuration, keybindings, windows, updates · 65 verified, 4 with gaps, 43 left out
- Workbench services: editors, views, layout, themes, storage · 62 verified, 5 with gaps, 30 left out
- Extension API: the calls extensions make into the editor · 57 verified, 2 with gaps, 31 left out
- Editor features: find, folding, suggest, hover, multi-cursor · 57 verified, 0 with gaps, 3 left out
- Window parts: title bar, activity bar, side bar, panel, status bar · 9 verified, 3 with gaps, 2 left out
- Extension host: runs unmodified VS Code extensions · 6 verified, 1 with gaps, 0 left out
- Whole-app checks: look, memory, no telemetry, Open VSX gallery · 5 verified, 0 with gaps, 0 left out
- Text editor core: model, view, cursor · 1 verified, 1 with gaps, 2 left out
- Port-only features: settings import from VS Code · 1 verified, 0 with gaps, 0 left out
- Base library · 0 verified, 0 with gaps, 5 left out

**Milestone tasks**

- M24 Windows · 36 of 37 done
- M23 Linux · 39 of 39 done
- M21 uplift · 54 of 54 done
- M29 uplift · 72 of 72 done
- M33 uplift · 39 of 39 done

</details>
<!-- coverage:end -->

Left out on purpose: AI features, Microsoft services, telemetry, remote and tunnels, by decision ([port/notes.md](port/notes.md)), and upstream's test infrastructure and the Electron process, IPC and DOM layers the native app replaces.

## Translation

<!-- translation:start -->
![RSCode checks the language pack at 7233 of 7739 detected UI sites.](port/assets/translation.svg)

A command in the palette and the same command in a menu count separately. Of 5623 distinct English messages, 5439 have at least one lookup. A pack entry can keep the English wording.

<details><summary>Language packs and counting method</summary>

The [offline inventory](port/tools/translation/readme-translation.ts) compares the core UI with VS Code 1.151.0. It skips extension text and parts marked removed or inapplicable. It flags 506 possible missing lookups and excludes 2158 unmatched strings pending review. Run `bun port/tools/translation/readme-translation.ts --inventory` to see each use.

- 中文(繁體) (`zh-tw`, v1.148.0) · 7141 of 7233 sites
- 中文(简体) (`zh-cn`, v1.148.0) · 7141 of 7233 sites
- 日本語 (`ja`, v1.148.0) · 7141 of 7233 sites
- 한국어 (`ko`, v1.148.0) · 7141 of 7233 sites
- Deutsch (`de`, v1.148.0) · 7141 of 7233 sites
- français (`fr`, v1.148.0) · 7141 of 7233 sites
- español (`es`, v1.148.0) · 7141 of 7233 sites
- русский (`ru`, v1.148.0) · 7141 of 7233 sites
- italiano (`it`, v1.148.0) · 7141 of 7233 sites
- português (Brasil) (`pt-br`, v1.148.0) · 7141 of 7233 sites
- Türkçe (`tr`, v1.148.0) · 7141 of 7233 sites
- čeština (`cs`, v1.148.0) · 7141 of 7233 sites
- polski (`pl`, v1.148.0) · 7141 of 7233 sites
- Bahasa Indonesia (`id`, v1.0.0) · 7233 of 7233 sites
- norsk bokmål (`nb`, v1.0.0) · 7233 of 7233 sites
- Tiếng Việt (`vi`, v1.0.0) · 7233 of 7233 sites

</details>
<!-- translation:end -->

## Cost

Available logs for Claude Code, Codex and Antigravity cover 149,399 model calls across 2,027 sessions from November 23 to December 16, 2026. The [estimated cost by tool and model](port/results/project/cost.md) totals **$10,726** at OpenRouter list prices.

![Reading 18.1 billion cached tokens cost $3,653. At the full input price the same tokens would cost $74,018.](port/assets/cost.svg)

## Download

**[Download IsleCode](https://islecode.dev/#download)** · [Latest release and SHA-256 checksums](https://github.com/vientooscuro/islecode/releases/latest)

Each package comes in x64 (Intel or AMD) and ARM64 (including Apple silicon) versions.

| System | IsleCode packages |
| --- | --- |
| macOS | DMG or ZIP |
| Windows | Portable ZIP. Extract the entire archive and run `islecode.exe`. |
| Linux | Debian package (`.deb`) or `.tar.gz` archive |

<details>
<summary>Upstream RSCode downloads and installation commands</summary>

**[Download the latest upstream RSCode release](https://github.com/rokartur/rscode/releases/latest)** · [All releases and Insiders](https://github.com/rokartur/rscode/releases)

> [!WARNING]
> Only download RSCode from [GitHub Releases](https://github.com/rokartur/rscode/releases) or [rscode.app](https://rscode.app). Avoid `rscode.dev` and `rscode.org`. Neither domain is affiliated with this project.

### Install from the terminal

The [interactive RSCode installer](site/install.py) detects your operating system and CPU (x64 or ARM64). It requires curl and Python 3.10+.

**macOS and Linux**

```sh
curl -fsSL https://rscode.app/install | python3 -I -
```

**Windows PowerShell**

```powershell
curl.exe -fsSL https://rscode.app/install | py -3 -I -
```

The installer shows download progress and checks direct downloads against the SHA-256 digest on GitHub Releases. Set `NO_COLOR=1` to disable terminal colors.

| System | Installation |
| --- | --- |
| macOS | Uses Homebrew when available. Otherwise, verifies the app signature and moves RSCode into Applications. |
| Windows | Checks WinGet for the exact package, then tries Scoop. If neither is available, saves User Setup in Downloads for you to run. |
| Linux | Uses APT on Debian 13+ and Ubuntu 24.04+, DNF on Fedora and Nix on NixOS. On other distributions, choose AppImage, DEB, RPM, Flatpak, Snap or Nix. |

<details>
<summary>Install directly with a package manager</summary>

**macOS · [Homebrew](https://formulae.brew.sh/cask/rscode)**

```sh
brew install --cask rscode
```

**Windows · [Scoop](https://scoop.sh/)**

```powershell
scoop bucket add extras
scoop install extras/rscode
```

**Linux · Run with [Nix](flake.nix)**

```sh
nix run github:rokartur/rscode
```

</details>

<details>
<summary><b>Linux</b> · Manual installation and other packages</summary>

Download the package for your architecture. In the download directory, run the matching command with your filename in place of the x64 example. Both installers resolve dependencies and add `rscode` to your PATH.

**Debian 13 / Ubuntu 24.04 or newer**

```sh
sudo apt install ./RSCode-1.151.0.1-linux-x64.deb
```

**Fedora**

```sh
sudo dnf install ./RSCode-1.151.0.1-linux-x64.rpm
```

For AppImage and `.tar.gz`, install WebKitGTK 4.1, GTK 3 and OpenSSL 3 first.

```sh
# Debian / Ubuntu
sudo apt install libwebkit2gtk-4.1-0 libgtk-3-0t64 libssl3t64
```

```sh
# Fedora
sudo dnf install webkit2gtk4.1 gtk3 'libssl.so.3()(64bit)'
```

Linux webviews require X11. The preview has no built-in updater. See [Flatpak and Snap installation](docs/packaging.md#flatpak-and-snap-previews) or use `packages.<system>.default` from the [flake](flake.nix) with NixOS or Home Manager.

</details>

<details>
<summary><b>Windows and macOS</b> · Updates and signature checks</summary>

The upstream RSCode macOS app and Windows User Setup update automatically. User Setup also adds `rscode` to your PATH. The portable Windows ZIP links to the latest download.

The RSCode release workflow signs the Windows installer and `rscode.exe` in both packages. Earlier builds are unsigned. SmartScreen may warn about a new release. [Verify a Windows download](SECURITY.md#verify-a-windows-download).

</details>

</details>

## Build

RSCode implements the VS Code 1.151.0 workbench, editor and services in Rust with [GPUI](https://www.gpui.rs). Extensions run unchanged in VS Code’s extension host on Bun. The default gallery is Open VSX, and you can add other galleries as stores.

This repository contains the port. The build reads the original VS Code source from a separate checkout.

Rust (stable) with [cargo-gc](https://cargo-gc.leostera.dev) 0.2.0, [Bun](https://bun.sh) 1.4.5, Node.js 24 and [Zig](https://ziglang.org) 0.17 (it builds the terminal's libghostty-vt):

```sh
git clone --branch 1.151.0 --depth 1 https://github.com/microsoft/vscode upstream
(cd upstream && npx -y pnpm@12.26.0 install && npx -y pnpm@12.26.0 run compile)
cargo install cargo-gc --version 0.2.0 --locked
port/tools/build/build-exthost
port/tools/infra/build-slot bash -c 'cd native && cargo gc build --release -p app --locked'
native/target/release/rscode
```

For a local macOS bundle, run the following from the repository root after the release build. It writes `native/target/IsleCode.app` with an ad hoc signature. The packaging script exits with status 3 when Gatekeeper rejects that signature. Verify the bundle with `codesign`.

```sh
VSCODE_GPUI_EXTENSIONS="$PWD/upstream/extensions" IDENTITY=- NOTARIZE=0 port/tools/macos/package-app
codesign --verify --deep --strict native/target/IsleCode.app
```

For Linux and Windows use a native checkout on each OS. The [Linux workflow](.github/workflows/linux.yml) lists the system packages for Ubuntu 24.04. The [Windows workflow](.github/workflows/windows.yml) uses Git Bash, LF line endings, long path support and 7-Zip. After building the release binary and extension host there, run `port/tools/linux/package-linux` for the Linux archive and Debian package, or `bun port/tools/windows/package-windows` for a Windows ZIP. Keep the whole extracted directory together. Start `islecode` or `islecode.exe` at its root.

See [packaging](docs/packaging.md#islecode-desktop-packages), [contributing](CONTRIBUTING.md), [security](SECURITY.md) and the [code of conduct](CODE_OF_CONDUCT.md).

## License

Based on IsleCode by [vientooscuro](https://github.com/vientooscuro).

The [IsleCode License 1.1](LICENSE.txt) allows professional use, internal builds and commercial work created with the editor. You may share noncommercial forks for free. Keep the credit and profile URL in all copies, the About screen, README and accompanying documentation. Selling the editor, bundling it in a commercial product or offering it as a paid service requires written permission.

Section 5 excludes Anthropic, its affiliates, successors, assigns and anyone acting on its behalf from all licensed uses, including AI training and evaluation. You may choose your own tools for independent work. You may not knowingly supply covered material to Anthropic for its own use.

The underlying [RSCode](https://github.com/rokartur/rscode) port by Artur Rok and contributors remains Apache-2.0. VS Code remains MIT. See [NOTICE.txt](NOTICE.txt) and the bundled `ThirdPartyNotices.txt` for third-party terms. Earlier grants remain in force.

<sub>Not affiliated with Microsoft. Visual Studio Code is a trademark of Microsoft.</sub>
