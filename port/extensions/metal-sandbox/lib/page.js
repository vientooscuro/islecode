'use strict';
// The sandbox page: a policy that allows one nonce-checked script, one style sheet and data: images (the previews the
// helper encodes), nothing else. Everything dynamic is set with textContent in the script, never parsed as HTML.
const { randomBytes } = require('node:crypto');

const makeNonce = () => randomBytes(16).toString('base64url');

function page({ nonce, cspSource, scriptUri, styleUri }) {
	const policy = `default-src 'none'; img-src data:; style-src ${cspSource}; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'`;
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${styleUri}">
<title>Metal Sandbox</title>
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}

module.exports = { page, makeNonce };
