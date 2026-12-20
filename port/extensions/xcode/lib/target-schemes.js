'use strict';
// The scheme files a new or deleted target changes, as { path, content } (content undefined: delete the file).
const path = require('node:path');
const xcscheme = require('./xcscheme');

const posix = path.posix;

/** `read(file)` gives a file's text or undefined. A test bundle joins its host's scheme; any other target gets its own. */
async function forNewTarget({ project, scheme, hostProduct, read }) {
	const dir = posix.join(project.path, 'xcshareddata', 'xcschemes');
	const container = `${project.name}.xcodeproj`;
	const target = { id: scheme.targetId, name: scheme.name, product: scheme.product };
	if (scheme.kind === 'test' && scheme.hostId) {
		if (typeof scheme.hostName !== 'string' || posix.basename(scheme.hostName) !== scheme.hostName) {
			throw new Error('The target name cannot be used as a scheme file name.');
		}
		const file = posix.join(dir, `${scheme.hostName}.xcscheme`);
		const host = { id: scheme.hostId, name: scheme.hostName, product: hostProduct };
		const text = await read(file);
		if (text === undefined) {
			return [{ path: file, content: xcscheme.create({ container, targets: [host], testTargets: [target], runnable: hostProduct?.endsWith('.app') === true }) }];
		}
		return [{ path: file, expected: text, content: xcscheme.addTestable(text, target, container) }];
	}
	const file = posix.join(dir, `${scheme.name}.xcscheme`);
	return (await read(file)) === undefined ? [{ path: file, content: xcscheme.create({ container, targets: [target], testTargets: scheme.kind === 'test' ? [target] : [], runnable: scheme.runnable }) }] : [];
}

/** `schemes` is [{ path, text }]. */
function forDeletedTarget({ schemes, targetId, targetName }) {
	const changes = [];
	for (const { path: file, text } of schemes) {
		const model = xcscheme.read(text);
		const next = xcscheme.removeTarget(text, targetId);
		if (next === text) continue;
		const only = model.buildTargets.length === 1 && model.buildTargets[0].id === targetId && model.testTargets.every(item => item.id === targetId);
		changes.push({ path: file, content: only && posix.basename(file, '.xcscheme') === targetName ? undefined : next });
	}
	return changes;
}

module.exports = { forNewTarget, forDeletedTarget };
