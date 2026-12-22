'use strict';
// Every string from a repository or a tool goes through here: secrets are blanked, then Markdown is made inert.

const MAX = 300;
const HIDDEN = '[redacted]';
const TOKENS = /AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]{0,40}PRIVATE KEY[^\n]*|\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{40,}|\bsk-[A-Za-z0-9_-]{20,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\bAIza[0-9A-Za-z_-]{35}|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|\bglpat-[A-Za-z0-9_-]{20,}|\bnpm_[A-Za-z0-9]{30,}/g;
const URL_USER = /(\b[a-z][a-z0-9+.-]{1,20}:\/\/)[^\s/@]{1,200}@/gi;
const ASSIGNED = /((?:secret|passw(?:or)?d|token|api[_-]?key|access[_-]?key|client[_-]?secret|authorization)["']?\s{0,3}(?:=|:)\s{0,3}(?:bearer\s{1,3}|basic\s{1,3})?["']?)[^\s"'&,;]{6,200}/gi;

const redact = text => String(text).replace(URL_USER, `$1${HIDDEN}@`).replace(TOKENS, HIDDEN).replace(ASSIGNED, `$1${HIDDEN}`);

/** One line, no control or direction characters, bounded. Redacted before it is cut, so no half of a secret stays. */
function flat(value, max = MAX) {
	const line = redact(value).replace(/[\x00-\x1f\x7f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ');
	return line.length > max ? `${line.slice(0, max)}...` : line;
}

/** A code span with a fence longer than any run of backticks inside: no mention, link or closing keyword acts in it. */
function code(value) {
	const line = flat(value);
	const fence = '`'.repeat(Math.max(0, ...(line.match(/`+/g) ?? []).map(run => run.length)) + 1);
	const pad = /^`|`$/.test(line) ? ' ' : '';
	return `${fence}${pad}${line}${pad}${fence}`;
}

/** Plain prose of a tool's finding. */
const text = value => flat(value).replace(/[\\`*_[\]<>#|~&]/g, '\\$&').replace(/@/g, '@<!-- -->');

module.exports = { redact, code, text, flat };
