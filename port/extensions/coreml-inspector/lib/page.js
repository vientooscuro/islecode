'use strict';
// The inspector page: a policy that allows the two nonce-checked scripts (the shared formatting, then the view), one
// style sheet and nothing else. The body is static; the script builds the document with textContent, so nothing a
// model says is parsed as HTML.
const { randomBytes } = require('node:crypto');

const makeNonce = () => randomBytes(16).toString('base64url');

function page({ nonce, cspSource, formatUri, scriptUri, styleUri }) {
	const policy = `default-src 'none'; style-src ${cspSource}; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'`;
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${styleUri}">
<title>Core ML Model</title>
</head>
<body>
<main id="app"></main>
<script nonce="${nonce}" src="${formatUri}"></script>
<script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}

module.exports = { page, makeNonce };
