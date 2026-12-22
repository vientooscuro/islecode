'use strict';
// What a person reads before a command of a file runs: it is shown as it runs, not as the list shows it.
const { resolve } = require('./check');
const { HIDDEN, KNOWN_PREFIX, looksRandom } = require('./secrets');

/** Variables that decide what code runs, whatever the command says. */
const CHANGES_EXECUTION = /^(NODE_OPTIONS|NODE_PATH|LD_.*|DYLD_.*|PATH|PYTHON.*|BUN_.*|DENO_.*|BASH_ENV|ENV|ZDOTDIR|HOME|SHELL|PERL5.*|RUBY.*|_?JAVA_.*OPTIONS|npm_config_.*|UV_.*|PIP_.*|GIT_.*|XDG_.*|CLASSPATH|COREPACK_.*|USERPROFILE|APPDATA|COMSPEC|PATHEXT)$/i;
const SECRET_FLAG = /(token|password|passwd|secret|api[-_]?key)$/i;
/** The argument after one of these is a program. */
const SCRIPT_FLAG = /^(-c|-e|-p|--eval|--print|--command)$/;

const escape = text => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]|(?! )\p{Zs}/gu, c => `\\u${c.codePointAt(0).toString(16).padStart(4, '0')}`);
/** Bare when nothing in it could be read otherwise, quoted and escaped when something could. */
const word = text => (/^(?:[\w\-./:=@,+%\u2022]|\$\{[A-Za-z_][\w]*(?::-[\w\-./:]*)?\})+$/.test(text) ? text : escape(JSON.stringify(text)));

/** One word with no space and nothing a shell reads, that looks like a key by itself or by the name before it. */
function isCredential(value, name) {
	if (!/^[A-Za-z0-9_\-+=.]+$/.test(value) || value.startsWith('-')) {
		return false;
	}
	return value.replace(KNOWN_PREFIX, '') === '' || looksRandom(value) || Boolean(name && SECRET_FLAG.test(name));
}

/** The text with a lone credential in it hidden: the word itself, a flag's value, a header's or a URL's password. */
function hide(text, flag) {
	const assigned = /^(-{0,2}[\w.-]+)=(.*)$/s.exec(text);
	if (assigned && isCredential(assigned[2], assigned[1])) {
		return `${assigned[1]}=${HIDDEN}`;
	}
	const header = /^((?:--header=|-H=)?[\w-]+: (?:(?:Bearer|Token|Basic|ApiKey) )?)(\S+)$/i.exec(text);
	if (header && isCredential(header[2], /authorization|key|token|secret/i.test(header[1]) ? 'token' : undefined)) {
		return header[1] + HIDDEN;
	}
	if (/^[a-z][a-z0-9+.-]*:\/\/[^\s\\]*$/i.test(text)) {
		return text
			.replace(/^([^/]*\/\/[^/?#@:]*:)([\w\-.+=%]+)(?=@)/, `$1${HIDDEN}`)
			.replace(/([?&#][^?&#=]*=)([\w\-.+=]+)/g, (all, name, value) => (isCredential(value) ? name + HIDDEN : all));
	}
	return isCredential(text, flag) ? HIDDEN : text;
}

/** `{ text, host }` for `entry`; `host` is where an HTTP check connects. */
function consent(entry, { env, root }) {
	const { config, source } = entry;
	const lines = [`${escape(entry.name)}, from ${escape(source.label)}${source.scope === 'project' ? ' (a file of this project)' : ''}`];
	let hidden = false;
	const shown = (value, flag) => {
		const result = hide(value, flag);
		hidden ||= result !== value;
		return word(result);
	};
	let host;
	if (config.transport === 'stdio') {
		const args = config.args.map((arg, i) => (SCRIPT_FLAG.test(config.args[i - 1]) ? word(arg) : shown(arg, config.args[i - 1])));
		lines.push(`  Runs ${[word(config.command ?? ''), ...args].join(' ')}`);
		if (config.cwd !== undefined) {
			lines.push(`  In ${word(config.cwd)}`);
		}
		const names = [];
		for (const [name, value] of Object.entries(config.env)) {
			if (CHANGES_EXECUTION.test(name)) {
				lines.push(`  Sets ${escape(name)} to ${shown(value, name)}`);
			} else {
				names.push(escape(name));
			}
		}
		if (names.length) {
			lines.push(`  Sets ${names.join(', ')}`);
		}
	} else {
		let problem;
		try {
			const { url } = resolve(entry, { env, root }).resolved;
			if (/[\\\u0000-\u001f\u007f]/.test(url)) {
				throw new Error('not a valid address');
			}
			host = new URL(url).host;
		} catch (error) {
			problem = error.status ? error.message : 'not a valid address';
		}
		lines.push(`  Connects to ${shown(config.url)}`);
		lines.push(problem ? `  Nothing is sent: ${escape(problem)}` : `  Host: ${escape(host)}`);
		const names = Object.keys(config.headers);
		if (names.length) {
			lines.push(`  Sends the headers ${names.map(escape).join(', ')}`);
		}
	}
	const texts = [config.command, ...config.args, config.url, ...Object.values(config.env), ...Object.values(config.headers)].join('\n');
	const read = [...new Set([...texts.matchAll(/\$\{(?!workspaceFolder\}|input:)([A-Za-z_][A-Za-z0-9_]*)/g)].map(match => match[1]))];
	if (read.length) {
		lines.push(`  Reads from your environment: ${read.join(', ')}`);
	}
	if (hidden) {
		lines.push(`  ${HIDDEN} is a credential hidden here; open ${escape(source.label)} to see it`);
	}
	return { text: lines.join('\n'), host };
}

/** Whether a modal, which does not scroll, can hold the whole text with its buttons still on screen. */
const fitsModal = text => text.split('\n').reduce((rows, line) => rows + Math.max(1, Math.ceil(line.length / 45)), 0) <= 16;

/** The text for an editor, which may not wrap: every character stays, a long line goes on after an arrow. */
const wrapped = (text, width = 72) =>
	text
		.split('\n')
		.map(line => line.match(new RegExp(`.{1,${width}}`, 'gu'))?.join('\n    \u21b3 ') ?? '')
		.join('\n');

module.exports = { consent, escape, fitsModal, wrapped };
