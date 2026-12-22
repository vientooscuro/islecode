'use strict';
// Nothing that may be a credential is ever shown: header and env values, URL userinfo, token-like query parameters,
// path parts and arguments. `${NAME}` references are names, not values, and stay.

const HIDDEN = '\u2022\u2022\u2022\u2022';
const SECRET_NAME = /token|key|secret|passw|passwd|pwd|auth|credential|cookie|session|signature|(^|[_-])(sig|pat|code|dsn|jwt)($|[_-])|connection.?string/i;
const KNOWN_PREFIX = /(?:sk|pk|rk)[-_][A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[abposr]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*|(?:ntn|secret|lin_api|figd|npm|hf)_[A-Za-z0-9]{16,}/g;
const REFERENCE = /\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$\{(?:env|input):[^}:]+\}|\$\{workspaceFolder\}/g;
const SAFE_HEADERS = new Set(['accept', 'content-type', 'user-agent', 'mcp-protocol-version']);

/** Whether a word reads as a random key rather than a package or a path. */
function looksRandom(word) {
	if (word.length < 20 || !/^[A-Za-z0-9_\-+=]+$/.test(word)) {
		return false;
	}
	const digits = word.replace(/\D/g, '').length;
	return (digits >= 3 && /[a-z]/.test(word) && /[A-Z]/.test(word)) || (word.length >= 32 && digits >= 8 && !word.includes('-')) || /^[0-9a-f-]{32,}$/i.test(word);
}

function looksSecret(value) {
	KNOWN_PREFIX.lastIndex = 0;
	return KNOWN_PREFIX.test(value) || /^[a-z][a-z0-9+.-]*:\/\/[^/@\s]*:[^/@\s]*@/i.test(value) || value.split(/[\s/:=,;&?]+/).some(looksRandom);
}

/** `${NAME:-default}` keeps the name; a default may be a secret. */
const hideDefaults = value => value.replace(/(\$\{[A-Za-z_][A-Za-z0-9_]*:-)([^}]*)(\}|$)/g, (all, head, rest, end) => (rest ? head + HIDDEN + end : all));

/** A header or env value: what is left of it besides references and an authorization scheme. */
function literalPart(value) {
	return value.replace(REFERENCE, '').replace(/\$\{[A-Za-z_][A-Za-z0-9_]*:-\}/g, '').replace(/^\s*(Bearer|Token|Basic|ApiKey)\b/i, '').trim();
}

function maskValue(value) {
	const text = String(value);
	if (/\$\{[A-Za-z_][A-Za-z0-9_]*:-[^}]+(?:\}|$)/.test(text)) {
		return hideDefaults(text);
	}
	if (!literalPart(text)) {
		return text;
	}
	const scheme = /^(Bearer|Token|Basic|ApiKey) /i.exec(text)?.[0] ?? '';
	return scheme + HIDDEN;
}

const isLiteralSecretEnv = (name, value) => Boolean(literalPart(String(value))) && (SECRET_NAME.test(name) || looksSecret(String(value)));
const isLiteralSecretHeader = (name, value) => Boolean(literalPart(String(value))) && !SAFE_HEADERS.has(name.toLowerCase());

/** A URL the client and a reader could take for different addresses. */
const isAmbiguousUrl = url => /[\\\u0000-\u001f\u007f-\u009f]/.test(url);

/** The parts of a URL that are secret, as `{ start, end, kind, name }` over the raw string, which may hold references. */
function urlSecrets(url) {
	const found = [];
	const add = (start, raw, kind, name) => {
		if (literalPart(raw)) {
			found.push({ start, end: start + raw.length, kind, name });
		}
	};
	// Without a written authority, a "${BASE}/path" or a relative address, the rest is read all the same.
	const authority = /^((?:[a-z][a-z0-9+.-]*|\$\{[^}]*\}):\/\/)([^/?#]*)/i.exec(url);
	const at = authority ? authority[2].lastIndexOf('@') : -1;
	if (at >= 0) {
		add(authority[1].length, authority[2].slice(0, at), 'userinfo', 'userinfo');
	}
	const from = authority ? authority[0].length : 0;
	const rest = url.slice(from);
	const part = /([?&#])([^?&#=]*)=([^&#]*)|\/([^/?#]+)/g;
	for (let match; (match = part.exec(rest)); ) {
		const offset = from + match.index;
		if (match[4] !== undefined) {
			if (looksSecret(match[4])) {
				add(offset + 1, match[4], 'path', 'path');
			}
		} else if (SECRET_NAME.test(match[2]) || match[1] === '#' || looksSecret(match[3])) {
			add(offset + match[2].length + 2, match[3], 'query', match[2]);
		}
	}
	return found;
}

function maskUrl(url) {
	let result = String(url);
	// A drive letter is one character, a scheme more.
	if (/^\s*[a-z][a-z0-9+.-]+:/i.test(result) && isAmbiguousUrl(result)) {
		return 'not a valid address';
	}
	for (const { start, end } of urlSecrets(result).reverse()) {
		result = result.slice(0, start) + HIDDEN + result.slice(end);
	}
	return hideDefaults(result);
}

/** Which arguments carry a secret, as `{ index, start }`: the argument from `start` on is secret. */
function argSecrets(args) {
	const found = [];
	let next = false;
	args.forEach((raw, index) => {
		const arg = String(raw);
		const flag = /^(-{1,2}[A-Za-z0-9_.-]+|[A-Z][A-Z0-9_]*)=/.exec(arg);
		const header = /^[A-Za-z0-9-]+:\s*(?=\S)/.exec(arg);
		const joined = /^(?:--header|-H)=([A-Za-z0-9-]+:\s*)(?=\S)/.exec(arg);
		if (joined) {
			next = false;
			if (literalPart(arg.slice(joined[0].length))) {
				found.push({ index, start: joined[0].length });
			}
			return;
		}
		if (next && !arg.startsWith('-')) {
			next = false;
			if (/^[A-Za-z0-9-]+:\s/.test(arg)) {
				if (literalPart(arg.slice(header[0].length))) {
					found.push({ index, start: header[0].length });
				}
			} else if (literalPart(arg)) {
				found.push({ index, start: 0 });
			}
			return;
		}
		next = false;
		if (arg.includes('://')) {
			const start = arg.search(/[a-z][a-z0-9+.-]{0,30}:\/\//i);
			for (const part of urlSecrets(arg.slice(start))) {
				found.push({ index, start: start + part.start, end: start + part.end });
			}
		} else if (flag) {
			const value = arg.slice(flag[0].length);
			if (literalPart(value) && (SECRET_NAME.test(flag[1]) || looksSecret(value))) {
				found.push({ index, start: flag[0].length });
			}
		} else if (header && /^(authorization|cookie)$|key|token|secret/i.test(arg.slice(0, arg.indexOf(':')))) {
			if (literalPart(arg.slice(header[0].length))) {
				found.push({ index, start: header[0].length });
			}
		} else if (/^-{1,2}[A-Za-z0-9_.-]+$/.test(arg)) {
			next = SECRET_NAME.test(arg) || /^(-H|--header)$/.test(arg);
		} else if (literalPart(arg) && looksSecret(arg)) {
			found.push({ index, start: 0 });
		}
	});
	return found;
}

function maskArgs(args) {
	const result = args.map(String);
	for (const { index, start, end } of argSecrets(result).reverse()) {
		const arg = result[index];
		const scheme = /^(Bearer|Token|Basic|ApiKey) /i.exec(arg.slice(start))?.[0] ?? '';
		result[index] = arg.slice(0, start) + scheme + HIDDEN + (end === undefined ? '' : arg.slice(end));
	}
	return result.map(hideDefaults);
}

/** A replacer for text a server wrote (errors, tool descriptions): every known value and every token-shaped word. */
function redactor(values) {
	const known = new Set();
	for (const value of values) {
		const text = String(value ?? '');
		for (const candidate of [text, text.replace(/^(Bearer|Token|Basic|ApiKey)\s+/i, '')]) {
			if (candidate.length >= 4) {
				known.add(candidate);
			}
		}
	}
	const sorted = [...known].sort((a, b) => b.length - a.length);
	return text => {
		let result = String(text);
		for (const value of sorted) {
			result = result.split(value).join(HIDDEN);
		}
		return result
			.replace(KNOWN_PREFIX, HIDDEN)
			.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, `$1 ${HIDDEN}`)
			.replace(/[a-z][a-z0-9+.-]{0,30}:\/\/[^\s"'<>]+/gi, maskUrl)
			.replace(/[A-Za-z0-9_+=-]{20,}/g, word => (looksRandom(word) ? HIDDEN : word));
	};
}

module.exports = { KNOWN_PREFIX, looksRandom, isAmbiguousUrl, HIDDEN, SECRET_NAME, looksSecret, literalPart, maskValue, maskUrl, maskArgs, argSecrets, urlSecrets, isLiteralSecretEnv, isLiteralSecretHeader, redactor };
