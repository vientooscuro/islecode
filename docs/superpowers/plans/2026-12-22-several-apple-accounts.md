# Several Apple Accounts

Goal: sign in to more than one Apple Account, as in Xcode, sign and upload with the one that is in the team of the project, and choose that team by its name in Target Settings.

1. `app/src/apple_account/accounts.rs::AppleAccounts` holds up to ten `AppleAccount`, each with a session and a Keychain item of its own. The first keeps the item of 1.151.0.7, so nobody signs in again. A second sign-in with the same Apple ID replaces the first.
2. Sign Out deletes the app-specific password of that Apple ID only. The last sign-out deletes all of them.
3. `app/src/workbench/xcode_signing.rs::Job` asks every account for its developer teams and takes the one in the team of the project, an Admin first. All later calls of the request stay with it. An expired account counts only when no other one fits.
4. The Apple Accounts page lists the accounts. The cards below belong to the selected one. Add Account opens the sign-in form.
5. `_rscode.xcode.teams` gives the names and IDs of the active teams to Target Settings, never an Apple ID. The Team field is a list: the teams of the accounts, the ones the project names, another ID, Add Account.

Checks: `cargo-test -p app apple_account`, `xcode`, `signing`, `bun test port/extensions/xcode/test`, clippy, docs-check.
