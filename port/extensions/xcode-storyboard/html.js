'use strict';
// The page of the editor: one nonce-checked script, one style sheet and images from the webview's origin, nothing else.
// The body is static; the script builds the document with textContent, so file content is never parsed as HTML.
const { randomBytes } = require('node:crypto');

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ESCAPES[char]);
const makeNonce = () => randomBytes(16).toString('base64url');

function page({ nonce, cspSource, scriptUris, styleUri, title, body = '' }) {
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
<body data-mac="${process.platform === 'darwin'}">
${body}
${scriptUris.map(uri => `<script nonce="${nonce}" src="${uri}"></script>`).join('\n')}
</body>
</html>`;
}

module.exports = { makeNonce, page, escapeHtml };
