'use strict';
// The Render Compare page: a policy that allows the two nonce-checked scripts (the shared model, then the viewer),
// one style sheet, and pictures the page makes itself from the helper's PNG data (blob: for createImageBitmap).
// The body is static; the script builds every element with textContent, so a file name is never parsed as HTML.
const { randomBytes } = require('node:crypto');

const makeNonce = () => randomBytes(16).toString('base64url');

function page({ nonce, cspSource, coreUri, scriptUri, styleUri, title = 'Render Compare' }) {
	const policy = `default-src 'none'; img-src blob: data:; style-src ${cspSource}; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'`;
	const safeTitle = String(title).replace(/[<>&"]/g, ch => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[ch]);
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${styleUri}">
<title>${safeTitle}</title>
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${coreUri}"></script>
<script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}

module.exports = { page, makeNonce };
