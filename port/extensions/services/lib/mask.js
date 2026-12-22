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

function maskWord(word) {
	let text = word.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s?#]*@/gi, `$1${MASK}@`);
	text = text.replace(/([?&#;]([^=&#;?]+)=)[^&#;]+/g, (all, head, name) => (SENSITIVE.test(name) ? head + MASK : all));
	for (const shape of SHAPES) {
		text = text.replace(shape, MASK);
	}
	// A long run of letters and digits that is not a path or a file name is taken for a key.
	return /^[A-Za-z0-9+_=-]{32,}$/.test(text) && /\d/.test(text) && /[A-Za-z]/.test(text) && !/^--?[a-z]+(-[a-z0-9]+)*$/.test(text) ? MASK : text;
}

/**
 * `ps` joins the arguments with spaces, so a quoted value cannot be told from the next argument:
 * after a sensitive name everything is hidden up to the next flag.
 */
function maskCommand(command) {
	const words = command.split(/\s+/).filter(Boolean);
	const program = words[0]?.split('/').pop() ?? '';
	const out = [];
	let hiding = false;
	for (let index = 0; index < words.length; index++) {
		const word = words[index];
		if (hiding) {
			if (!word.startsWith('-')) {
				if (out.at(-1) !== MASK) {
					out.push(MASK);
				}
				continue;
			}
			hiding = false;
		}
		const assigned = /^(-{0,2}[A-Za-z_][A-Za-z0-9_.:-]*)=(.*)$/.exec(word);
		if (assigned && !assigned[1].includes('://')) {
			const [, name, value] = assigned;
			// Every environment-style assignment is hidden: the value of any of them may be a secret.
			if (SENSITIVE.test(name) || /^[A-Z_][A-Z0-9_]*$/.test(name)) {
				out.push(`${name}=${value ? MASK : ''}`);
				hiding = SENSITIVE.test(name);
				continue;
			}
			out.push(`${name}=${maskWord(value)}`);
			continue;
		}
		if ((word.startsWith('-') && SENSITIVE.test(word)) || /^(authorization|cookie|x-[a-z-]*(key|token)):$/i.test(word)) {
			out.push(word);
			hiding = true;
		} else if (/^bearer$/i.test(word)) {
			out.push(word);
			hiding = true;
		} else if ((word === '-u' || word === '--user') && words[index + 1]?.includes(':')) {
			out.push(word, MASK);
			index++;
		} else if (/^(mysql|mysqldump|mariadb)$/.test(program) && /^-p./.test(word)) {
			out.push(`-p${MASK}`);
		} else {
			out.push(maskWord(word));
		}
	}
	return out.join(' ');
}

module.exports = { maskCommand, MASK };
