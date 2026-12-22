'use strict';
// Rewrites of one secret in a file: a reference to an environment variable, or a placeholder.

const LANGUAGES = [
	[/\.[cm]?[jt]sx?$/, 'js'],
	[/\.pyw?$/, 'python'],
	[/\.go$/, 'go'],
	[/\.rs$/, 'rust'],
	[/\.(rb|rake)$|(^|\/)(Rakefile|Gemfile)$/, 'ruby'],
	[/\.php$/, 'php'],
	[/\.(sh|bash|zsh)$/, 'shell'],
	[/(^|\/)(docker-)?compose(\.[\w-]+)?\.ya?ml$/, 'compose'],
];

const REFERENCE = {
	js: name => `process.env.${name}`,
	python: name => `os.environ["${name}"]`,
	go: name => `os.Getenv("${name}")`,
	rust: name => `std::env::var("${name}").expect("${name} is not set")`,
	ruby: name => `ENV.fetch("${name}")`,
	php: name => `getenv('${name}')`,
};

const language = path => LANGUAGES.find(([pattern]) => pattern.test(path))?.[1];

const PREFIX_NAMES = { 'aws-access-key': 'AWS_ACCESS_KEY_ID', 'connection-password': 'DATABASE_URL', jwt: 'AUTH_TOKEN', 'bearer-token': 'AUTHORIZATION', 'slack-webhook': 'SLACK_WEBHOOK_URL', 'discord-webhook': 'DISCORD_WEBHOOK_URL' };

/** `clientSecret` as `CLIENT_SECRET`. */
const upper = name => name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase().replace(/^(?=\d)/, '_');

/** The name the variable gets: the one the value is assigned to, else one for its kind. */
function variableName(text, finding) {
	const assigned = finding.name ?? /([A-Za-z_][\w-]{0,60})["']?\s*(?::\s*&?[\w<>]+\s*)?(?::=|=>|=|:)\s*[rbuf]?["'`]?$/.exec(text.slice(0, literalAt(text, finding)?.start ?? finding.start))?.[1];
	return (assigned && upper(assigned)) || PREFIX_NAMES[finding.id] || upper(finding.id);
}

/** The string literal around the value: `start` and `end` with its quotes and prefix. */
function literalAt(text, { start, end }) {
	for (let i = 0; i < text.length; i++) {
		const quote = text[i];
		if (quote !== '"' && quote !== "'" && quote !== '`') {
			continue;
		}
		let j = i + 1;
		while (j < text.length && text[j] !== quote) {
			j += text[j] === '\\' ? 2 : 1;
		}
		if (j >= text.length) {
			continue;
		}
		if (i < start && end <= j) {
			const prefix = /(?<![\w])[rbuf]{1,2}$/i.exec(text.slice(0, i))?.[0] ?? '';
			return { start: i - prefix.length, end: j + 1, quote, prefix, content: text.slice(i + 1, j) };
		}
		i = j;
	}
}

const no = reason => ({ reason });

function importEdit(lines, lang) {
	if (lang === 'python') {
		if (lines.some(line => /^import\s+([\w.]+,\s*)*os(\s*,|\s*$)/.test(line))) {
			return undefined;
		}
		const first = lines.findIndex(line => /^(import|from)\s/.test(line) && !line.startsWith('from __future__'));
		return { line: first < 0 ? 0 : first, start: 0, end: 0, text: 'import os\n' };
	}
	if (lang !== 'go' || lines.some(line => /^\s*(import\s+)?"os"\s*$/.test(line))) {
		return undefined;
	}
	const block = lines.findIndex(line => /^import\s*\($/.test(line));
	if (block >= 0) {
		return { line: block + 1, start: 0, end: 0, text: '\t"os"\n' };
	}
	const after = lines.findIndex(line => /^package\s/.test(line));
	return { line: after + 1, start: 0, end: 0, text: '\nimport "os"\n' };
}

/**
 * How to take the value of `finding` out of `lines`: `{ name, value, edits }` with edits `{ line, start, end, text }`,
 * or `{ reason }` when the file's language has no safe rewrite.
 */
function moveToEnv(lines, path, finding, name = variableName(lines[finding.line], finding)) {
	const lang = language(path);
	if (!lang || finding.id === 'private-key') {
		return no('No environment reference is known for this kind of file.');
	}
	const text = lines[finding.line];
	const literal = literalAt(text, finding);
	const edit = (start, end, replacement) => ({ line: finding.line, start, end, text: replacement });
	let value = literal?.content;
	let edits;
	if (lang === 'shell' || lang === 'compose') {
		const [start, end] = literal ? [literal.start, literal.end] : [finding.start, finding.end];
		value ??= text.slice(start, end);
		const braced = `\${${name}}`;
		edits = [edit(start, end, lang === 'shell' ? `"${braced}"` : literal ? `"${braced}"` : braced)];
	} else {
		if (!literal) {
			return no('The value is not inside a string literal.');
		}
		if (literal.quote === '`' && (lang !== 'js' || value.includes('${')) || /f/i.test(literal.prefix) && value.includes('{') || (lang === 'php' || lang === 'ruby') && literal.quote === '"' && /[$#]\{?/.test(value)) {
			return no('The string is built from other values.');
		}
		let { start, end } = literal;
		if (lang === 'rust') {
			if (/^\s*(pub(\([\w ]+\))?\s+)?(const|static)\s/.test(text)) {
				return no('A Rust constant cannot read the environment at run time.');
			}
			end += /^\.(to_string|to_owned|into)\(\)/.exec(text.slice(end))?.[0].length ?? 0;
			const from = /String::from\($/.exec(text.slice(0, start));
			if (from && text[end] === ')') {
				start -= from[0].length;
				end++;
			}
		}
		edits = [edit(start, end, REFERENCE[lang](name))];
		if (lang === 'go') {
			const constant = /^(\s*)const(\s)/.exec(text);
			if (constant) {
				edits.push(edit(constant[1].length, constant[1].length + 5, 'var'));
			} else if (lines.slice(0, finding.line).reverse().find(line => /^\S|^\s*const\s*\($|^\s*\)/.test(line))?.includes('const')) {
				return no('A Go constant block cannot read the environment.');
			}
		}
		const imported = importEdit(lines, lang);
		if (imported) {
			edits.push(imported);
		}
	}
	if (value.includes('\\') || value.includes("'")) {
		return no('The value has characters that a .env file would change.');
	}
	return { name, value, edits };
}

/** The edits that leave an obvious placeholder instead of the value. */
function placeholder(lines, path, finding) {
	const name = variableName(lines[finding.line], finding);
	if (finding.id === 'private-key') {
		const end = lines.findIndex((line, i) => i >= finding.line && /-----END [A-Z ]{0,30}PRIVATE KEY/.test(line));
		const last = end < 0 ? finding.line : end;
		const stop = end < 0 ? lines[last].length : /-----END [A-Z ]{0,30}PRIVATE KEY(?: BLOCK)?-----/.exec(lines[last]).index + /-----END [A-Z ]{0,30}PRIVATE KEY(?: BLOCK)?-----/.exec(lines[last])[0].length;
		return [{ line: finding.line, start: finding.start, endLine: last, end: stop, text: `YOUR_${name}` }];
	}
	return [{ line: finding.line, start: finding.start, end: finding.end, text: `YOUR_${name}` }];
}

module.exports = { moveToEnv, placeholder, variableName, language };
