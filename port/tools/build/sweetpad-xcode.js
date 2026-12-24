// The Xcode the user selected in the app (rscode.xcode.applicationPath). SweetPad runs its tools in the environment of a
// login shell, where that choice is missing, and takes the developer folder of its build server from there. Then
// sourcekit-lsp came from the selected Xcode and the SDK and modules from the system's, and each request for Swift
// failed with "Loading the standard library failed". fetch-builtin-extensions passes the shell's environment through this.
'use strict';

module.exports = env => (process.env.RSCODE_XCODE_APP && process.env.DEVELOPER_DIR ? { ...env, DEVELOPER_DIR: process.env.DEVELOPER_DIR } : env);
