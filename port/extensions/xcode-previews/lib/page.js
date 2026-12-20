'use strict';
// A page whose policy allows one nonce-checked script, one style sheet, images from the extension and data: URLs
// (frames). Everything dynamic is set with textContent in the script, never parsed as HTML.
const { randomBytes } = require('node:crypto');

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ESCAPES[char]);
const makeNonce = () => randomBytes(16).toString('base64url');

function page({ nonce, cspSource, scriptUri, styleUri, title }) {
	const policy = `default-src 'none'; img-src ${cspSource} data:; style-src ${cspSource}; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'`;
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

module.exports = { page, makeNonce, escapeHtml };
