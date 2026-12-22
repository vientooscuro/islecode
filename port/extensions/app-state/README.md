# App State

What an app on a booted iOS simulator holds right now, in a panel next to Output: its UserDefaults (edited live while it runs), its keychain items, the files of its data and app group containers with a read-only SQLite browser, and snapshots of all of it for QA. macOS only. It shows in a workspace with an Xcode project or workspace, a Podfile or a Package.swift, and in any other once one of its commands runs.

## The app

The toolbar picks a booted simulator (`xcrun simctl list devices booted -j`) and one of its user apps (`xcrun simctl listapps`, converted with `plutil -convert json` from stdin). Without a choice yet, App State takes the app of the Xcode extension's last simulator Run (`port/extensions/xcode/api.js::observeAppOutput` reports its `udid` and `bundleId`), else the destination of its current selection (`selection({ ask: false })`) and the installed app whose executable or name is the scheme's. App State never activates the Xcode extension; it reads it only when it is already active. The choice is kept per workspace. App State: Choose App... lists every booted simulator's apps in one quick pick.

## UserDefaults

One domain per preferences file in `Library/Preferences` of the data container and of each app group container, the app's own (`<bundle id>.plist`, `<group id>.plist`) first. A domain is read and written only through `defaults` inside the simulator (`xcrun simctl spawn <udid> defaults export|write|delete <file path without .plist>`): cfprefsd keeps its own copy of a domain, writes the file seconds later and overwrites a file changed behind its back. Addressing the domain by its file path reaches exactly that container; a bundle id as the domain names the simulator user's own preferences instead.

- The table: key, type and a one-line value, sorted by any column, filtered by words found in the key, the value or the text inside an array or dictionary. Arrays and dictionaries expand into rows. Only the rows in view are drawn.
- The editor: a scalar is typed by its type (an integer up to 64 bits, a real, true or false, an ISO 8601 date, data as hexadecimal); an array or dictionary is edited as JSON, checked as you type, where a date is `{"$date": "..."}`, data `{"$data": "base64"}`, an integer beyond 2^53 `{"$int": "..."}` and a real without a fraction `{"$real": 2}`, so a value comes back with the types it had. The type can change. Save writes the value as one exact plist element (`defaults write <domain> <key> '<dict>...</dict>'`), so no `-int` or `-date` flag parsing is involved; a change inside an array or dictionary rewrites its top-level key from a fresh read. Delete Key asks first. `defaults` cannot write a key that starts with `-`, so such a key is read-only.
- Copy as JSON copies one value or the whole domain as plain JSON (a date as its ISO text, data as base64).
- While the view is visible on this tab, the shown file's modification time is checked every `rscode.appState.refreshInterval` seconds (3 by default); when it moves, the domain is read again and the keys added or changed since the previous read are colored, the removed ones listed.

## Keychain

The simulator keeps one keychain database for the device (`<device>/data/Library/Keychains/keychain-2-debug.db`, `keychain-2.db` on older runtimes). App State copies it with its `-wal` and `-shm` to a scratch folder and reads the copy with `sqlite3`: the generic (`genp`) and internet (`inet`) passwords whose access group is one of the app's (its entitlements, read from the executable's `__TEXT,__entitlements` section that Xcode links into simulator builds and from the code signature, plus its app groups, plus any `<team>.<bundle id>`), with the access group, the accessibility, synchronizable, and the creation and modification times.

On current runtimes (checked on iOS 26.4) the database keeps each item's secret and attributes encrypted under the simulated keybag, and stores service, account and server only as SHA-1 hashes. So a value cannot be revealed from outside the app, and a name shows only when a string hashes to it: the bundle id, the app's name, its access groups, the keys and string values of its defaults, and the names typed into Match Names (kept per app) are tried. A runtime that stores names as text shows them as text. The view says so above the table.

App State does not change keychain items: the simulator runtime has no `security` tool, and `simctl keychain reset` clears the keychain of every app on the device. Reset App Data leaves keychain items in place, as deleting an app on a device does.

## Files

A tree of the data container and each app group container with sizes and modification times. A folder is listed when it is expanded (at most 2000 entries, the rest counted); the sizes of its subfolders come from one `du -k -d 1` in a child. While visible on this tab, the expanded folders are listed again every refresh interval and a folder is sent to the page only when something in it changed. For the selected entry: Open, Reveal in Finder, Copy Path and Move to Trash... (after a confirmation; when the Trash cannot take it, a second confirmation deletes it). The container manager's metadata file is never deleted. Every path the page sends back is checked to be inside one of the app's containers first.

SQLite and Core Data stores (`.sqlite`, `.sqlite3`, `.db`, `.store`) open in Browse Tables: the tables and views with their row counts (a Core Data store is named as one), then a table's first `rscode.appState.sqliteRowLimit` rows (200 by default) with paging, sorting by a column and a filter over all columns or one. Reads run `sqlite3 -safe -readonly -json` on a `mode=ro` URI in a child; every table and column name is a quoted identifier and the filter a quoted literal with `%`, `_` and `\` escaped, so no text from the store or the page ends the statement. A blob shows as its size, a long text is cut at 1000 characters. A store that cannot be opened read-only (the app holds it locked, or a WAL store without its `-shm`) is read from a scratch copy. A Realm file shows Open in Realm Studio when Realm Studio is in `/Applications` or `~/Applications`.

## Snapshots

- Save Snapshot... shows the size of the data container and app group containers and the free disk space, asks for an optional name, then copies them with `ditto` to App State's storage (`<global storage>/snapshots/<bundle id>/<time>`), the preferences files exported from cfprefsd rather than copied (the files may lag what the app wrote). A failed copy leaves no partial snapshot.
- Restore Snapshot... stages every applicable container before quitting the app. It backs up current files and live preferences, replaces the contents while keeping container manager metadata, then imports preferences and offers to launch the app. Allow temporary space for both the staged snapshot and the backup. If replacement fails, App State restores the affected containers in reverse order. If rollback fails, the error includes the recovery folder with the original files. You can restore to another simulator. App groups the app no longer has are skipped and listed.
- Restore and Reset both stop before changing data if the app cannot be terminated. An already stopped app needs no further action.
- Reset App Data... (after a confirmation) quits the app, drops cfprefsd's copies and empties its containers, keeping their top folders and the folders in `Library` as a fresh install has them, then offers to launch the app.

Only the containers simctl lists for that bundle id on that simulator are touched, and each must be `<device data>/Containers/Data/Application/<uuid>` or `<device data>/Containers/Shared/AppGroup/<uuid>`.

## Performance

Nothing runs while the view is hidden: no timer, no child. Visible, the UserDefaults tab costs one `stat` per interval and reads the domain only when the file changed; the Files tab lists only the expanded folders; the Keychain and Snapshots tabs do not poll. Every tool runs in a child with an argument array (never a shell) and a timeout, and all file access is `fs.promises`: nothing blocks the extension host. Long lists draw only the rows in view from a pool.

## Design notes

Open-source tools that show a simulator app's state set the design:

- Control Room (twostraws/ControlRoom) wraps `simctl` for the installed apps: open the data folder, edit UserDefaults, uninstall. App State uses the same `simctl` route for the apps and their containers, and writes defaults through `defaults` in the simulator, because writing the plist file directly loses to cfprefsd.
- FLEX (FLEXTool/FLEX) runs inside the app: its defaults editor parses edits as JSON and keeps types such as dates view-only, its file browser shows sizes and deletes files, and its database browser lists the tables of `.db`, `.sqlite` and Realm files and sorts by a column. App State has the same table browser and JSON editing from outside the app, and keeps dates, data and 64-bit integers editable through the `$date`, `$data` and `$int` forms. FLEX reads the keychain with the app's own entitlements; from outside, the simulator's keychain database holds only hashes and ciphertext, so App State shows what the file holds and names hashes that match a known string.
- SimSim (dsmelov/simsim) opens an app's folders in Finder and Terminal from the menu bar. App State's Files tab keeps that (Reveal in Finder) and adds the tree, sizes and the store browser.

Reading a property list. `plutil -convert json` fails on a date or data value, which UserDefaults hold often, so App State reads `defaults export`'s XML (or `plutil -convert xml1` for a file no simulator holds) with a small parser that keeps every type (`lib/plist.js`).
