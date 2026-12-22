'use strict';
// The .env of a repository: written only when Git ignores it, so that a moved secret cannot be committed from there.
const fs = require('fs');
const path = require('path');
const { run } = require('../../agent-workspace/lib/git');

const read = async file => {
	try {
		const stat = await fs.promises.lstat(file);
		if (!stat.isFile() || stat.size > 1024 * 1024) {
			throw new Error(`${path.basename(file)} is not a regular file of a usual size.`);
		}
		return await fs.promises.readFile(file, 'utf8');
	} catch (error) {
		if (error.code === 'ENOENT') {
			return '';
		}
		throw error;
	}
};

const line = (text, addition) => `${text}${text && !text.endsWith('\n') ? '\n' : ''}${addition}\n`;

function entry(text, name) {
	const match = new RegExp(`^(?:export )?${name}=(.*)$`, 'm').exec(text);
	return match?.[1].replace(/^(["'])(.*)\1$/, '$2');
}

async function ignoreEnv(root) {
	if ((await run(root, ['ls-files', '--error-unmatch', '--', '.env'])).code === 0) {
		throw new Error('The .env file is tracked by Git, so a secret moved there would still be committed.');
	}
	const ignored = async () => (await run(root, ['check-ignore', '-q', '--', '.env'])).code === 0;
	if (!await ignored()) {
		const file = path.join(root, '.gitignore');
		await fs.promises.writeFile(file, line(await read(file), '.env'));
		if (!await ignored()) {
			throw new Error('Git still does not ignore .env; check the negated rules of .gitignore.');
		}
	}
}

/** Adds the value to `.env` under `name`, or a numbered one when the name holds another value, and returns the name. */
async function addToEnv(root, name, value) {
	await ignoreEnv(root);
	const file = path.join(root, '.env');
	const text = await read(file);
	let used = name;
	for (let i = 2; entry(text, used) !== undefined && entry(text, used) !== value; i++) {
		used = `${name}_${i}`;
	}
	if (entry(text, used) === undefined) {
		const quoted = /^[\w.:/@+=?&%-]*$/.test(value) ? value : `'${value}'`;
		await fs.promises.writeFile(file, line(text, `${used}=${quoted}`), { mode: 0o600 });
	}
	const example = path.join(root, '.env.example');
	const known = await read(example);
	if (entry(known, used) === undefined) {
		await fs.promises.writeFile(example, line(known, `${used}=`));
	}
	return used;
}

module.exports = { addToEnv };
