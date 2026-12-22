'use strict';
// Hides secrets in a command line before any of it is shown. It errs on the side of hiding.

const MASK = '***';
const SENSITIVE = /pass(word|wd|phrase)?$|pass(word|wd)|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|client[-_]?key$|credential|cookie|auth(orization)?$|^-*key$|session[-_]?(id|key)/i;
const SHAPES = [
	/\b(sk|rk|pk)[-_](?:live|test|proj|ant)?[-_]?[A-Za-z0-9_-]{16,}/g,
	/\bgh[pousr]_[A-Za-z0-9]{20,}/g,
	/\bgithub_pat_[A-Za-z0-9_]{20,}/g,
	/\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
	/\b(AKIA|ASIA)[A-Z0-9]{16}\b/g,
	/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g,
];

// Longer command lines are cut at a word: every pattern below then works on bounded input.
const LIMIT = 4000;
// A password may hold `/` or `?`, so with `user:` the userinfo runs to the last `@`, unless what follows the colon is a port.
const URL_USERINFO = /([a-z][a-z0-9+.-]{0,30}:\/\/)(?:[^/\s?#@:]*:(?!\d+(?:\/|$))\S*@|[^/\s?#]*@)/gi;
const BARE_USERINFO = /^[\w.-]+:[^@/\s]+@(?=[\w.-])/;
const PAIR = /([A-Za-z0-9_.-]+)["']?:/g;
const QUOTED_NAME = /^[{,]*["']([\w.-]+)["']$/;

function maskWord(word) {
	let text = word.replace(/([?&#;]([^=&#;?]+)=)[^&#;]+/g, (all, head, name) => (SENSITIVE.test(name) ? head + MASK : all));
	for (const shape of SHAPES) {
		text = text.replace(shape, MASK);
	}
	// A long run of letters and digits that is not a path or a file name is taken for a key.
	return /^[A-Za-z0-9+_=-]{32,}$/.test(text) && /\d/.test(text) && /[A-Za-z]/.test(text) && !/^--?[a-z][a-z0-9-]*$/.test(text) ? MASK : text;
}

/** `password:value` or `"password":"value"`: where the value starts, when the name is sensitive. */
function pairEnd(word) {
	for (const match of word.matchAll(PAIR)) {
		if (SENSITIVE.test(match[1])) {
			return match.index + match[0].length;
		}
	}
	return undefined;
}

function words(command) {
	const cut = command.length > LIMIT;
	const out = (cut ? command.slice(0, LIMIT) : command).split(/\s+/).filter(Boolean);
	if (cut) {
		out.pop();
	}
	return out;
}

/**
 * `ps` joins the arguments with spaces, so a quoted value cannot be told from the next argument:
 * after a sensitive name the next word and everything up to the next flag are hidden.
 */
function maskCommand(command) {
	const list = words(command);
	const program = list[0]?.split('/').pop() ?? '';
	const out = [];
	// `value`: the next word is a secret whatever it looks like. `rest`: words up to the next flag are. `user`: only the next word.
	let hiding;
	const hide = () => {
		if (out.at(-1) !== MASK) {
			out.push(MASK);
		}
	};
	for (let index = 0; index < list.length; index++) {
		const word = list[index].replace(URL_USERINFO, `$1${MASK}@`).replace(BARE_USERINFO, `${MASK}@`);
		if (hiding === 'value' || (hiding === 'rest' && !word.startsWith('-'))) {
			hide();
			hiding = 'rest';
			continue;
		}
		if (hiding === 'user') {
			hide();
			hiding = undefined;
			continue;
		}
		hiding = undefined;
		const user = /^(--(?:proxy-)?user=|-u(?=.))(.*)$/.exec(word);
		if (user) {
			out.push(user[2] ? user[1] + MASK : user[1]);
			hiding = user[2] ? undefined : 'user';
			continue;
		}
		const end = pairEnd(word);
		if (end !== undefined) {
			out.push(end < word.length ? word.slice(0, end) + MASK : word);
			hiding = end < word.length ? 'rest' : 'value';
			continue;
		}
		const assigned = /^(-{0,2}[A-Za-z_][A-Za-z0-9_.-]*)=(.*)$/.exec(word);
		if (assigned) {
			const [, name, value] = assigned;
			// Every environment-style assignment is hidden: the value of any of them may be a secret.
			if (SENSITIVE.test(name) || /^[A-Z_][A-Z0-9_]*$/.test(name)) {
				out.push(`${name}=${value ? MASK : ''}`);
				hiding = SENSITIVE.test(name) ? (value ? 'rest' : 'value') : undefined;
				continue;
			}
			out.push(`${name}=${maskWord(value)}`);
			continue;
		}
		const quoted = QUOTED_NAME.exec(word);
		if ((word.startsWith('-') && SENSITIVE.test(word)) || (quoted && SENSITIVE.test(quoted[1])) || /^bearer$/i.test(word) || word === '--proxy-user') {
			out.push(word);
			hiding = 'value';
		} else if ((word === '-u' || word === '-U' || word === '--user') && list[index + 1]?.includes(':')) {
			out.push(word);
			hiding = 'user';
		} else if (/^(mysql|mysqldump|mariadb)$/.test(program) && /^-p./.test(word)) {
			out.push(`-p${MASK}`);
		} else {
			out.push(maskWord(word));
		}
	}
	return out.join(' ');
}

// Notifications turn `[text](command:id)` into a link, and control or bidi characters can disguise a line.
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g;
const LOOKALIKE = { '[': '\uff3b', ']': '\uff3d', '(': '\uff08', ')': '\uff09' };

/** Text from a process, a container or a repository, made safe to show. */
const plain = text => text?.replace(UNSAFE, ' ').replace(/[[\]()]/g, mark => LOOKALIKE[mark]);

module.exports = { maskCommand, plain, MASK };
