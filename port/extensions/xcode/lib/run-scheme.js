'use strict';
const { constants, promises: fs } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { insideWorkspace } = require('./safe');
const { projectsOf } = require('./xcworkspace');
const xcscheme = require('./xcscheme');
const diagnostics = require('./diagnostics');

// Only the selected scheme and its workspace index. Never follow a scheme to another workspace or read other users' data.
async function read(file, folders) {
	try {
		if (!(await fs.lstat(file)).isFile() || !await insideWorkspace(file, folders)) {
			throw new Error('Run needs a regular scheme file inside the workspace.');
		}
		const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const stat = await handle.stat();
			if (!stat.isFile() || stat.size > 2 * 1024 * 1024) {
				throw new Error('Cannot read Run options from this scheme or workspace file.');
			}
			return await handle.readFile('utf8');
		} finally {
			await handle.close();
		}
	} catch (error) {
		if (error.code !== 'ENOENT') throw error;
	}
}

async function selectedScheme(container, name, folders) {
	if (!name || !container || typeof name !== 'string' || path.basename(name) !== name || name.includes('\0')) {
		return undefined;
	}
	const fileName = name + '.xcscheme';
	const user = os.userInfo().username + '.xcuserdatad';
	const schemeOf = async dir => await read(path.join(dir, 'xcuserdata', user, 'xcschemes', fileName), folders)
		?? await read(path.join(dir, 'xcshareddata', 'xcschemes', fileName), folders);
	const own = await schemeOf(container.path);
	if (own !== undefined || container.kind !== 'workspace') return own;
	const workspace = await read(path.join(container.path, 'contents.xcworkspacedata'), folders);
	let selected;
	for (const project of new Set(projectsOf(workspace ?? '', container.path))) {
		if (!await insideWorkspace(project, folders)) continue;
		const scheme = await schemeOf(project);
		if (scheme === undefined) continue;
		if (selected !== undefined) {
			throw new Error('Several projects share this scheme name. Select a project before running with diagnostics.');
		}
		selected = scheme;
	}
	return selected;
}

function withScheme(settings, text) {
	if (!text) return settings;
	const xml = text.replace(/<!--[\s\S]*?-->/g, '');
	const tag = /<LaunchAction\b[^>]*>/.exec(xml)?.[0];
	if (!tag) return settings;
	const attributes = Object.fromEntries([...tag.matchAll(/\b(\w+)\s*=\s*"([^"]*)"/g)].map(([, name, value]) => [name, value]));
	const model = xcscheme.read(xml);
	const values = {
		addressSanitizer: attributes.enableAddressSanitizer === 'YES',
		threadSanitizer: attributes.enableThreadSanitizer === 'YES',
		undefinedBehaviorSanitizer: attributes.enableUBSanitizer === 'YES' || attributes.enableUndefinedBehaviorSanitizer === 'YES',
		mainThreadChecker: attributes.disableMainThreadChecker === 'NO' || attributes.enableMainThreadChecker === 'YES',
		mallocScribble: attributes.enableMallocScribble === 'YES',
		mallocGuardEdges: attributes.enableMallocGuardEdges === 'YES',
		mallocStackLogging: attributes.enableMallocStackLogging === 'YES',
		zombieObjects: attributes.enableZombieObjects === 'YES',
		launchArguments: [...model.arguments.filter(item => item.enabled).map(item => item.argument), ...settings.launchArguments],
		environment: { ...Object.fromEntries(model.environment.filter(item => item.enabled).map(item => [item.key, item.value])), ...settings.environment },
	};
	return diagnostics.fromSettings(name => values[name] || settings[name]);
}

module.exports = { selectedScheme, withScheme };
