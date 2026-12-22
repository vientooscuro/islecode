'use strict';
// Everything shown here comes from files anyone may have written.

// C0 and C1 controls, soft hyphen, zero width and bidi characters, line separators, tags.
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]|\udb40[\udc00-\udc7f]/g;
const NAMED = { '\n': '\\n', '\r': '\\r', '\t': '\\t' };

const visible = value => String(value).replace(HIDDEN, c => NAMED[c] ?? `\\u{${c.codePointAt(0).toString(16)}}`);

function clip(text, max = 2000) {
	return text.length > max ? `${text.slice(0, max)}… (${text.length} characters)` : text;
}

const TOKENS = [
	/\bAKIA[0-9A-Z]{16}\b/g,
	/\b(gh[pousr]_[A-Za-z0-9]{36,}|github_pat_\w{60,})\b/g,
	/\bsk-(ant-|proj-)?[A-Za-z0-9_-]{32,}\b/g,
	/\bxox[abprs]-\d{6,}-[A-Za-z0-9-]{10,}\b/g,
	/\bAIza[0-9A-Za-z_-]{35}\b/g,
	/\beyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{20,}\b/g,
	/(?<=(?:TOKEN|SECRET|PASSWORD|API_KEY|APIKEY)=["']?)[^\s"'$]{8,}/gi,
	/(?<=Bearer )[A-Za-z0-9._~+/-]{16,}/g,
	/(?<=:\/\/[^\s/:@]{0,200}:)[^\s/@$]{6,}(?=@)/g,
];

const redact = text => TOKENS.reduce((result, pattern) => result.replace(pattern, '(secret hidden)'), text);

const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|CREDENTIAL|AUTHORIZATION)(?!_?(HELPER|FILE|PATH|URL|TTL))/i;

/** A literal secret under this name, not a reference to one. */
function looksSecret(name, value) {
	if (typeof value !== 'string' || /\$\{?\w|^\s*$|x{6,}|\.\.\.|…|example|dummy|placeholder|changeme|<[^<>]*>/i.test(value)) {
		return false;
	}
	return redact(value) !== value || (SECRET_NAME.test(name) && value.length >= 8 && !/^(true|false|\d+)$/i.test(value) && !value.startsWith('/'));
}

/** A code block no content can close. */
function codeBlock(text) {
	const longest = (text.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 2);
	const fence = '`'.repeat(longest + 1);
	return `${fence}text\n${text}\n${fence}`;
}

const escapeMarkdown = text => visible(text).replace(/[\\`*_{}[\]()<>#+\-.!|~]/g, '\\$&');

module.exports = { visible, clip, redact, looksSecret, codeBlock, escapeMarkdown };
