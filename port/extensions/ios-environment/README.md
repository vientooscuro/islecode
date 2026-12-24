# iOS Environment

The Environment view in the Explorer tells an iOS developer what is wrong with the machine or the project before a build fails, and fixes the cheap things. It runs on macOS in a trusted folder with an Xcode project or workspace, `Package.swift`, a `Podfile`, or a `Gemfile` that asks for cocoapods, fastlane or xcodeproj.

## Checks

Each row is ok, a warning or an error, with a one-line reason; expanding it shows the actions, then the details.

| Check | Reports | Actions |
|---|---|---|
| Xcode | The version and build `xcodebuild` reports with the extension host's `DEVELOPER_DIR` (what the Xcode commands use); an error when the developer directory is the Command Line Tools; a warning when the Xcode chosen for the project (`rscode.xcode.projectApplicationPaths`, else `rscode.xcode.applicationPath`) changed since the extension host started; where `xcode-select` points outside the editor | Select Xcode Version (the Xcode extension's command), Restart Extensions |
| Command Line Tools | The `com.apple.pkg.CLTools_Executables` version against macOS (Homebrew requires the tools of the macOS major version) and against Xcode | Open Software Update, Show Install Command (`xcode-select --install`, copied, never run) |
| Simulator Runtimes | `xcrun simctl list runtimes -j` against the project's lowest deployment target (build settings, Podfile `platform`, `Package.swift`) and against the iOS simulator SDK of the selected Xcode | Download iOS Platform (`xcodebuild -downloadPlatform iOS` in a task, after confirmation) |
| Disk Space | Free space on the volumes of DerivedData and of the workspace, against `rscode.environment.disk.warningGB` and `rscode.environment.disk.errorGB` | Clean DerivedData Older Than N Days |
| DerivedData | The total size, this project's folder and its size, the project folders unused for `rscode.environment.derivedData.olderThanDays` | Clean This Project's DerivedData, Clean DerivedData Older Than N Days, Reveal in Finder |
| CocoaPods | `Podfile.lock` against `Pods/Manifest.lock` (the "Check Pods Manifest.lock" build phase), the `PODFILE CHECKSUM` against the Podfile, `bundle exec pod` when the Gemfile lists cocoapods, the CocoaPods version that wrote the lock | Run pod install (through bundler when the Gemfile lists it), Run bundle install |
| Swift Packages | `Package.resolved` of the workspace or project (or of the package), and each pin's checkout in the project's DerivedData (or `.build`) | Resolve Packages (`xcodebuild -resolvePackageDependencies` or `swift package resolve` in a task) |
| Git | Git LFS installed when `.gitattributes` uses it; LFS files still pointers | Run git lfs pull, Show Install Command |
| Worktree | In a linked git worktree, the files `rscode.environment.worktreeSetup` lists that are missing | Set Up Worktree |

Only an error shows in the status bar.

## Worktree setup

A linked worktree (`git rev-parse --git-dir` differs from `--git-common-dir`) lacks the files git does not track: generated frameworks, local configuration, secrets. List them in the repository's settings:

```json
"rscode.environment.worktreeSetup": [
	{ "copy": "Frameworks/opencv2.xcframework" },
	{ "copy": "Config/Local.xcconfig", "to": "Config/Local.xcconfig" },
	{ "run": "bundle exec pod install" }
]
```

`copy` is relative to the main checkout (the first entry of `git worktree list`) and `to`, by default the same, to this worktree. Both must stay inside their checkout. Set Up Worktree shows every copy and command and asks first; it copies with `ditto` (real copies: a symbolic link to an xcframework in another checkout breaks the build), never over a file that exists, then runs the commands joined with `&&` as one task in the worktree.

## Settings

- `rscode.environment.disk.warningGB` (30) and `rscode.environment.disk.errorGB` (10): free space thresholds.
- `rscode.environment.derivedData.olderThanDays` (14): the age for Clean DerivedData Older Than N Days. The open project's folder is never in it, and only project folders (`Name-<28 letters>`) are: shared caches such as `ModuleCache.noindex` stay.
- `rscode.environment.derivedData.useTrash` (true): move cleaned folders to the Trash with `/usr/bin/trash` when it exists, else delete them with `rm -rf`. Trashed folders free their space when the Trash is emptied.
- `rscode.environment.refreshOnFocus` (true): check again when the window gets focus, at most every 30 seconds.
- `rscode.environment.worktreeSetup`: above.

The view also reads `sweetpad.build.xcodeWorkspacePath` and `sweetpad.build.derivedDataPath`, as the Xcode extension does, and Xcode's `IDECustomDerivedDataLocation`.

## How it runs

`lib/probes.js::Probes.gather` starts every probe at once: each is a child process with a timeout (`lib/exec.js::capture`, its own process group, killed on timeout) or a read of a small file. Results are cached for a TTL (a minute for the project files, five to ten minutes for the tools and sizes); Refresh forces them, and a probe still running is joined rather than started again. The view fills in as each probe lands. Sizes come from `du -sk` in a child; the only listing of DerivedData is its top level. Cleaning stops the `du` in flight. Nothing reads a tree or a large file on the extension host thread: the deployment targets come from one `grep` over the project files.

The verdicts are pure functions of the facts (`lib/checks.js`), tested with recorded tool output in `test/fixtures`.

## Design notes

- Flutter's `flutter doctor` (`packages/flutter_tools/lib/src/doctor_validator.dart`): validators start together, each result is success, partial or missing with messages typed error, hint or information. Taken: concurrent checks and three levels with a reason per check. Not taken: the doctor runs once in a terminal; this view caches results and refreshes on demand and on focus.
- Homebrew's `brew doctor` and `Library/Homebrew/os/mac/clt/versions.rb`: from macOS 26 on, the minimum Command Line Tools version is the macOS major version, and the fix is Software Update. Taken: the same rule for the Command Line Tools warning, and Software Update as the action rather than reinstalling.
- React Native's `@react-native-community/cli-doctor` (`src/types.ts`, `HealthCheckInterface`): each health check has `getDiagnostics` and an optional `runAutomaticFix`, or prints manual steps. Taken: a check carries its fixes; a fix that installs software (Command Line Tools, Git LFS, CocoaPods) only shows the command.
- DevCleaner for Xcode: cleans DerivedData per project and treats the folders as regenerable caches. Taken: per-project cleaning by age, keeping the open project. The folder of a project is found from Xcode's naming, the container name and a base-26 MD5 of its path (`lib/derived-data.js::pathHash`), checked against the folders Xcode made on a Mac with Xcode 27.2, instead of reading every folder's `info.plist`.
