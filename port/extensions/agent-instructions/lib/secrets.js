'use strict';

const PATTERNS = [
	['an AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
	['a GitHub token', /\b(gh[pousr]_[A-Za-z0-9]{36,}|github_pat_\w{60,})\b/],
	['an API key', /\bsk-(ant-|proj-)?[A-Za-z0-9_-]{32,}\b/],
	['a Slack token', /\bxox[abprs]-\d{6,}-[A-Za-z0-9-]{10,}\b/],
	['a Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
	['a private key', /-----BEGIN (RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/],
	['a signed token', /\beyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{20,}\b/],
	['a password in a URL', /\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s/:@'"`<>{}$]+:(?!password@|pass@|secret@|\*)[^\s/@'"`<>{}$*]{6,}@(?!localhost|127\.|example)/i],
];

const FAKE = /x{6,}|\.\.\.|…|example|dummy|placeholder|0{8,}|1234567/i;

// The message never repeats the value.
function findSecrets(lines) {
	const found = [];
	lines.forEach((line, i) => {
		for (const [what, pattern] of PATTERNS) {
			const match = pattern.exec(line);
			if (match && !FAKE.test(match[0])) {
				found.push({ line: i, start: match.index, end: match.index + match[0].length, what });
				break;
			}
		}
	});
	return found;
}

module.exports = { findSecrets };
