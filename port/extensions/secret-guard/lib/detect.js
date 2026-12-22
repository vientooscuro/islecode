'use strict';
// Secrets in lines of text. Pure, so that other extensions can use it: no `vscode`, no file or process access.
// Every pattern is bounded and free of nested quantifiers: the text is untrusted.

const MAX_LINE = 20_000;
const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const BASE62_LOWER_FIRST = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

const ALLOW = /secret-guard:\s*allow|gitleaks:allow|pragma:\s*allowlist secret/i;
const PLACEHOLDER = /x{4}|\*{3}|\.{3}|…|example|dummy|placeholder|change.?me|replace.?me|your[_-]|redacted|sample|insert|fake|<[^<>]{0,60}>|\{|\$\(|\$[A-Za-z_]|(.)\1{7}|1234567|abcdefg/i;
const COMMON_PASSWORDS = new Set(['password', 'passwd', 'pass', 'secret', 'postgres', 'root', 'admin', 'test', 'guest', 'user', 'mysql', 'redis', 'rabbitmq']);
const STAND_IN = /^(?:[a-z]{0,4}_)?(?:secret|password|passwd|pass|token|pwd){1,3}\d{0,3}$/i;
const LOCAL_HOST = /^(host|hostname|localhost|127\.|0\.0\.0\.0|\[::1\]|host\.docker\.internal$)|(^|\.)(example(\.(com|org|net))?|test|local|invalid|localhost)$/i;
const SECRET_NAME = /secret|token|passw(or)?d|passwd|pwd|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth(?!or)/i;
const PLAIN_NAME = /hash|sha\d*$|digest|checksum|integrity|public|pub[_-]?key|(_|-)id$|[a-z]Id$|name|path|file|dir$|url|uri|endpoint|header|field|type|prefix|suffix|regex|pattern|length|expir|ttl|count|limit|tokeni[sz]|max|min|label|placeholder|example|test/i;

let table;
function crc32(text) {
	table ??= Array.from({ length: 256 }, (_, n) => {
		for (let k = 0; k < 8; k++) {
			n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
		}
		return n >>> 0;
	});
	let crc = 0xffffffff;
	for (const byte of Buffer.from(text)) {
		crc = table[(crc ^ byte) & 0xff] ^ (crc >>> 8);
	}
	return (crc ^ 0xffffffff) >>> 0;
}

/** GitHub's and npm's tokens end in a base 62 CRC32. The published descriptions leave room, so either alphabet order and either span pass, and a mismatch only lowers the confidence. */
function checksum(token) {
	const sum = token.slice(-6);
	const whole = token.slice(0, -6);
	return [whole.slice(whole.indexOf('_') + 1), whole].some(body => [BASE62, BASE62_LOWER_FIRST].some(alphabet => {
		let crc = crc32(body);
		let out = '';
		for (let i = 0; i < 6; i++) {
			out = alphabet[crc % 62] + out;
			crc = Math.floor(crc / 62);
		}
		return out === sum;
	}));
}

function entropy(text) {
	const counts = new Map();
	for (const c of text) {
		counts.set(c, (counts.get(c) ?? 0) + 1);
	}
	let bits = 0;
	for (const n of counts.values()) {
		bits -= (n / text.length) * Math.log2(n / text.length);
	}
	return bits;
}

const real = value => !PLACEHOLDER.test(value) && entropy(value) >= 2.5;

function json(part) {
	try {
		const value = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
		return value && typeof value === 'object' ? value : undefined;
	} catch {
		return undefined;
	}
}

function jwt(token) {
	const [head, body] = token.split('.');
	const header = json(head);
	const payload = json(body);
	// The token of jwt.io and the keys of a local Supabase are published.
	return typeof header?.alg === 'string' && header.alg !== 'none' && payload !== undefined
		&& payload.sub !== '1234567890' && payload.name !== 'John Doe' && payload.iss !== 'supabase-demo';
}

function url(match) {
	const [, , user, password, host] = match;
	return password.length >= 6 && !COMMON_PASSWORDS.has(password.toLowerCase()) && !STAND_IN.test(password) && password !== user && !LOCAL_HOST.test(host) && !PLACEHOLDER.test(password) && !/^[$%]/.test(password);
}

function docker(match) {
	const decoded = Buffer.from(match[0], 'base64').toString('utf8');
	return /^[\x21-\x7e]{1,200}:[\x20-\x7e]{6,}$/.test(decoded) && !PLACEHOLDER.test(decoded);
}

// [id, what, pattern, check, group of the value]
const FORMATS = [
	['aws-access-key', 'AWS access key', /\b(?:AKIA|ASIA)[A-Z2-7]{16}\b/g, m => real(m[0])],
	['github-token', 'GitHub token', /\bgh[pousr]_[A-Za-z0-9]{36}\b/g, m => real(m[0]), 0, m => checksum(m[0])],
	['github-token', 'GitHub token', /\bgithub_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{59}\b/g, m => real(m[0])],
	['npm-token', 'npm token', /\bnpm_[A-Za-z0-9]{36}\b/g, m => real(m[0]), 0, m => checksum(m[0])],
	['gitlab-token', 'GitLab token', /\bglpat-[A-Za-z0-9_-]{20,100}/g, m => real(m[0])],
	['slack-token', 'Slack token', /\bxox[abeoprs]-\d{6,15}-[A-Za-z0-9-]{10,200}/g, m => real(m[0])],
	['slack-webhook', 'Slack webhook', /https:\/\/hooks\.slack\.com\/services\/T[A-Za-z0-9]{6,20}\/B[A-Za-z0-9]{6,20}\/[A-Za-z0-9]{20,40}/g, m => real(m[0])],
	['discord-webhook', 'Discord webhook', /https:\/\/discord(?:app)?\.com\/api\/webhooks\/\d{15,21}\/[A-Za-z0-9_-]{50,100}/g, m => real(m[0])],
	['stripe-key', 'Stripe live key', /\b(?:sk|rk)_live_[A-Za-z0-9]{20,200}\b/g, m => real(m[0])],
	['stripe-webhook', 'Stripe webhook secret', /\bwhsec_[A-Za-z0-9]{32,100}\b/g, m => real(m[0])],
	['telegram-token', 'Telegram bot token', /\b\d{8,10}:AA[A-Za-z0-9_-]{33}(?![A-Za-z0-9_-])/g, m => real(m[0])],
	['discord-token', 'Discord bot token', /\b[MNO][A-Za-z0-9_-]{23,27}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,40}(?![A-Za-z0-9_-])/g, m => /^\d{17,20}$/.test(Buffer.from(m[0].split('.')[0], 'base64url').toString('utf8'))],
	['google-api-key', 'Google API key', /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g, m => real(m[0])],
	['anthropic-key', 'Anthropic API key', /\bsk-ant-[A-Za-z0-9_-]{40,200}/g, m => real(m[0])],
	['openai-key', 'OpenAI API key', /\bsk-(?:(?:proj|svcacct|admin)-[A-Za-z0-9_-]{40,200}|[A-Za-z0-9]{48}\b)/g, m => real(m[0])],
	['sendgrid-key', 'SendGrid API key', /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, m => real(m[0])],
	['huggingface-token', 'Hugging Face token', /\bhf_[A-Za-z0-9]{34}\b/g, m => real(m[0])],
	['pypi-token', 'PyPI token', /\bpypi-AgE[A-Za-z0-9_-]{50,300}/g, m => real(m[0])],
	['jwt', 'JSON Web Token', /\beyJ[A-Za-z0-9_-]{8,2000}\.eyJ[A-Za-z0-9_-]{4,4000}\.[A-Za-z0-9_-]{20,1000}/g, m => jwt(m[0])],
	['connection-password', 'Password in a connection string', /\b([a-z][a-z0-9+.-]{1,20}):\/\/([^\s/:@'"`<>]{0,100}):([^\s/'"`<>@]{1,200})@([A-Za-z0-9._[\]-]{1,200})/g, url, 3],
	['bearer-token', 'Bearer token', /\bBearer ([A-Za-z0-9._~+/-]{24,500}=*)/g, m => real(m[1]) && /\d/.test(m[1]) && /[A-Za-z]/.test(m[1]), 1],
];

const FILE_FORMATS = [
	[/(^|\/)\.?npmrc$/, 'npm-auth', 'npm registry credential', /:_(?:authToken|auth|password)\s*=\s*"?([^\s"$]{8,500})/g, m => real(m[1]), 1],
	[/(^|\/)(\.docker\/config\.json|\.dockercfg|\.dockerconfigjson)$/, 'docker-auth', 'Docker registry credential', /(?<="auth"\s{0,3}:\s{0,3}")[A-Za-z0-9+/]{8,1000}={0,2}(?=")/g, docker],
];

const QUOTED = /(?<![\w.-])([A-Za-z_][\w.-]{0,60})["']?(?:\s*:\s*&?(?:'static\s+)?[A-Za-z_][\w<>[\]]{0,30}|\s+string)?\s*(?::=|=>|=|:)\s*[rbu]?(["'`])((?:(?!\2)[^\\]){8,500})\2/dg;
const BARE = /^\s{0,40}(?:export\s{1,4}|-\s{1,4})?([A-Za-z_][\w.-]{0,60})\s{0,8}[:=]\s{0,8}([^\s"'`#;,()[\]{}]{8,500})\s{0,8}(?:#.*)?$/d;
const BARE_FILES = /(^|\/)(\.env[\w.-]*|[\w.-]*\.(env|ya?ml|toml|ini|cfg|conf|properties|sh|bash|zsh)|Dockerfile)$/;
const NO_ASSIGNMENTS = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|go\.sum|[\w.-]*\.lock)$|\.(min\.js|map|pub|svg)$/;

/** Whether a value under a secret-like name reads as a secret rather than a word, a path or a reference. */
function secretValue(name, value) {
	if (!SECRET_NAME.test(name) || PLAIN_NAME.test(name) || PLACEHOLDER.test(value) || /\s|^[$%/.~]|:\/\/|^(sha\d+|ssh)-|^(sk|pk|rk)_test_/.test(value)) {
		return false;
	}
	if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) || /^[\w-]*[\\/][\w./\\-]*\.\w{1,5}$/.test(value)) {
		return false;
	}
	// Words with separators are names; a secret has digits or punctuation beyond them.
	if (/^[A-Za-z_.:-]+$/.test(value) || /^[a-z]+([_.-][a-z0-9]{1,4})+$|^\d+$|^v?\d+(\.\d+)+/i.test(value)) {
		return false;
	}
	const password = /passw|pwd/i.test(name);
	return value.length >= (password ? 8 : 16) && entropy(value) >= (password ? 2.5 : 3.2);
}

function findInLine(text, path) {
	const found = [];
	const add = (id, what, start, end, name, doubtful) => {
		if (!found.some(other => start < other.end && end > other.start)) {
			found.push({ id, what, start, end, ...(name && { name }), ...(doubtful && { doubtful }) });
		}
	};
	const apply = (id, what, pattern, check, group, sure) => {
		for (const match of text.matchAll(pattern)) {
			if (check(match)) {
				const value = match[group ?? 0];
				const start = match.index + (group ? match[0].lastIndexOf(value) : 0);
				add(id, what, start, start + value.length, undefined, sure && !sure(match));
			}
		}
	};
	FILE_FORMATS.forEach(([file, id, what, pattern, check, group]) => file.test(path) && apply(id, what, pattern, check, group));
	FORMATS.forEach(([id, what, pattern, check, group, sure]) => apply(id, what, pattern, check, group, sure));
	if (!NO_ASSIGNMENTS.test(path)) {
		for (const match of text.matchAll(QUOTED)) {
			if (secretValue(match[1], match[3])) {
				add('assigned-secret', `Secret in ${match[1]}`, ...match.indices[3], match[1]);
			}
		}
		const bare = BARE_FILES.test(path) && BARE.exec(text);
		if (bare && secretValue(bare[1], bare[2])) {
			add('assigned-secret', `Secret in ${bare[1]}`, ...bare.indices[2], bare[1]);
		}
	}
	return found;
}

const BEGIN_KEY = /-----BEGIN (?:[A-Z]{2,10} ){0,2}PRIVATE KEY(?: BLOCK)?-----/;
const KEY_BODY = /^[\s"'+]{0,20}[A-Za-z0-9+/]{40}/;
const INLINE_BODY = /^(?:\\r)?\\n[A-Za-z0-9+/]{40}/;

/** The secrets of `lines`, each `{ line, text }` in order, of the file at `path`: `{ line, start, end, id, what, value }`. */
function scan(lines, path) {
	const found = [];
	lines.forEach(({ line, text }, i) => {
		const cut = text.slice(0, MAX_LINE).replace(/data:[\w/+.-]{1,60};base64,[A-Za-z0-9+/=]+/g, m => ' '.repeat(m.length));
		if (ALLOW.test(cut) || (lines[i - 1]?.line === line - 1 && /^\s*(\/\/|#|--|\/\*|<!--)/.test(lines[i - 1].text) && ALLOW.test(lines[i - 1].text))) {
			return;
		}
		const key = BEGIN_KEY.exec(cut);
		if (key) {
			// A header alone is documentation; a key has a body after it.
			const after = cut.slice(key.index + key[0].length);
			const below = lines.slice(i + 1, i + 4).filter((next, k) => next.line === line + k + 1).map(next => next.text);
			const body = below.some(next => KEY_BODY.test(next));
			if (INLINE_BODY.test(after) || body) {
				found.push({ line, start: key.index, end: key.index + key[0].length, id: 'private-key', what: 'Private key', value: body ? [key[0], ...below].join('\n') : key[0] + after.slice(0, 200) });
				return;
			}
		}
		for (const one of findInLine(cut, path)) {
			found.push({ line, ...one, value: text.slice(one.start, one.end) });
		}
	});
	return found;
}

module.exports = { scan, crc32 };
