'use strict';
const path = require('node:path');

// Files, because *.xcodeproj and *.xcworkspace are folders and a glob naming them may match nothing.
const ACTIVATION_GLOBS = ['**/project.pbxproj', '**/contents.xcworkspacedata'];
const SKIPPED = /(^|\/)(Pods|\.build|\.swiftpm|Carthage|DerivedData|SourcePackages|node_modules)\//;

function containersFrom(markers) {
	const found = new Map();
	for (const marker of markers) {
		if (SKIPPED.test(marker)) {
			continue;
		}
		const folder = path.dirname(marker);
		const extension = path.extname(folder);
		// An .xcodeproj carries its own project.xcworkspace: not a workspace of its own.
		if (extension === '.xcworkspace' && path.extname(path.dirname(folder)) === '.xcodeproj') {
			continue;
		}
		const kind = extension === '.xcworkspace' ? 'workspace' : extension === '.xcodeproj' ? 'project' : undefined;
		if (kind) {
			found.set(folder, { kind, path: folder, name: path.basename(folder, extension) });
		}
	}
	const depth = container => container.path.split('/').length;
	return [...found.values()].sort((a, b) => depth(a) - depth(b) || (a.kind === b.kind ? 0 : a.kind === 'workspace' ? -1 : 1) || a.path.localeCompare(b.path));
}

function preferred(containers, configured, root) {
	if (configured) {
		const absolute = path.resolve(root, configured);
		const match = containers.find(container => container.path === absolute);
		if (match) {
			return match;
		}
	}
	return containers[0];
}

module.exports = { ACTIVATION_GLOBS, containersFrom, preferred };
