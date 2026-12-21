'use strict';
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const { homedir } = require('node:os');
const path = require('node:path');
const { packageName } = require('./pbxproj');
const { absolutePath } = require('./safe');

// Same two base-26 halves as ios-environment/lib/derived-data.js, shipped separately.
function defaultFolder(container) {
	const digest = createHash('md5').update(container).digest();
	let suffix = '';
	for (const offset of [0, 8]) {
		let value = digest.readBigUInt64BE(offset);
		let half = '';
		for (let i = 0; i < 14; i++) {
			half = String.fromCharCode(97 + Number(value % 26n)) + half;
			value /= 26n;
		}
		suffix += half;
	}
	const name = path.parse(container).name.replace(/\s/g, '_');
	return path.join(homedir(), 'Library/Developer/Xcode/DerivedData', `${name}-${suffix}`);
}

async function directory(root, parts) {
	for (const part of parts) {
		root = path.join(root, part);
		if (!(await fs.lstat(root)).isDirectory()) return;
	}
	return root;
}

async function checkout(folder, parts, pkg, identity, repository) {
	const source = await directory(folder, [...parts, 'SourcePackages']);
	if (!source) return;
	const file = path.join(source, 'workspace-state.json');
	const stat = await fs.lstat(file).catch(error => {
		if (error.code !== 'ENOENT') throw error;
	});
	let subpath;
	if (stat) {
		if (!stat.isFile()) return;
		const dependencies = JSON.parse(await fs.readFile(file, 'utf8')).object.dependencies;
		const entry = dependencies.find(dep => dep?.packageRef?.identity?.toLowerCase() === identity);
		const state = entry?.state?.checkoutState;
		if (!state) return;
		if (pkg.revision ? state.revision !== pkg.revision : pkg.version && pkg.version !== state.version && pkg.version !== state.branch) return;
		subpath = entry.subpath;
	} else {
		// Without a state file, accept only the repository's exact directory name.
		const checkouts = await directory(source, ['checkouts']);
		if (!checkouts) return;
		subpath = (await fs.readdir(checkouts)).find(name => name.toLowerCase() === repository);
	}
	if (typeof subpath !== 'string' || !subpath || subpath.startsWith('.') || path.basename(subpath) !== subpath) return;
	return directory(source, ['checkouts', subpath]);
}

async function packageRoot(pkg, container, configured) {
	if (!['remote', 'resolved'].includes(pkg.kind) || !absolutePath(container)) return;
	const repository = packageName({ repositoryURL: pkg.location }).toLowerCase();
	const identity = pkg.identity?.toLowerCase() || repository;
	if (!identity) return;
	for (const folder of new Set([absolutePath(configured), defaultFolder(container)])) {
		if (!folder || !(await fs.lstat(folder).catch(() => undefined))?.isDirectory()) continue;
		for (const parts of [[], ['Index.noindex', 'SweetPad']]) {
			const root = await checkout(folder, parts, pkg, identity, repository).catch(() => undefined);
			if (root) return root;
		}
	}
}

module.exports = { packageRoot };
