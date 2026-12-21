'use strict';
// The Frame Budget page: a policy that allows one nonce-checked script, one style sheet and nothing else. The body is
// static; the script draws the chart on a canvas and writes stage names with textContent, never as HTML.
const { randomBytes } = require('node:crypto');

const makeNonce = () => randomBytes(16).toString('base64url');

function page({ nonce, cspSource, scriptUri, styleUri }) {
	const policy = `default-src 'none'; style-src ${cspSource}; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'`;
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${styleUri}">
<title>Frame Budget</title>
</head>
<body data-mac="${process.platform === 'darwin'}">
<div id="app"></div>
<script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}

module.exports = { page, makeNonce };
