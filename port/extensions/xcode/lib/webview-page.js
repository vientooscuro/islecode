'use strict';
// The page of the Target Settings editor: a policy that allows one nonce-checked script, one style sheet and nothing
// else. The body is static; the script builds the document with textContent, so values from project files are never
// parsed as HTML (test/webview-page.test.ts).
const { randomBytes } = require('node:crypto');

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ESCAPES[char]);
const makeNonce = () => randomBytes(16).toString('base64url');

function page({ nonce, cspSource, scriptUri, styleUri, title }) {
	const policy = `default-src 'none'; img-src ${cspSource}; style-src ${cspSource}; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'`;
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${styleUri}">
<title>${escapeHtml(title)}</title>
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}

module.exports = { makeNonce, page, escapeHtml };
