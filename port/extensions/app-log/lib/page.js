'use strict';
// The App Log page: a policy that allows the two nonce-checked scripts (the shared model, then the view), one style
// sheet and nothing else. The body is static; the script builds rows with textContent, so app output is never parsed
// as HTML.
const { randomBytes } = require('node:crypto');

const makeNonce = () => randomBytes(16).toString('base64url');

function page({ nonce, cspSource, coreUri, scriptUri, styleUri }) {
	const policy = `default-src 'none'; style-src ${cspSource}; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'`;
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${styleUri}">
<title>App Log</title>
</head>
<body data-mac="${process.platform === 'darwin'}">
<div id="app"></div>
<script nonce="${nonce}" src="${coreUri}"></script>
<script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}

module.exports = { page, makeNonce };
