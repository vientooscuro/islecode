// Called by SweetPad's buildApp after a successful xcodebuild, before SweetPad restarts SourceKit.
'use strict';
const { randomUUID } = require('node:crypto');
const { constants, promises: fs } = require('node:fs');
const { basename, dirname, extname, isAbsolute, join, resolve } = require('node:path');
const indexFolder = require('./sweetpad-index.js');

const OWNER = '.rscode-project';

async function text(path) {
	const stat = await fs.lstat(path);
	if (stat.isFile() && stat.size < 1024 * 1024) {
		return fs.readFile(path, 'utf8');
	}
}

async function owns(folder, project, allowMarker = false) {
	const plist = await text(join(folder, 'info.plist')).catch(error => {
		if (error.code !== 'ENOENT') throw error;
		return null;
	});
	if (!plist) {
		return allowMarker && plist === null && await text(join(folder, OWNER)) === project;
	}
	const value = /<key>WorkspacePath<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1];
	return value === project.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

// Never follow symlinks inside either build tree. mkdir without recursive also lets us claim only a new index.
async function directory(folder, create = false, owner) {
	if (create) {
		try {
			await fs.mkdir(folder);
			if (owner) await fs.writeFile(join(folder, OWNER), owner, { flag: 'wx' });
		} catch (error) {
			if (error.code !== 'EEXIST') throw error;
		}
	}
	return (await fs.lstat(folder)).isDirectory();
}

async function products(folder, platform, create) {
	for (const part of ['Build', 'Products', platform]) {
		folder = join(folder, part);
		if (!await directory(folder, create)) return;
	}
	return folder;
}

// Seed only Swift compiler outputs. The BSP still prepares its targets in its own database. Replacing each file
// atomically avoids publishing a partial module to an already running SourceKit or writing through a hard link.
async function seed(from, to) {
	for (const entry of await fs.readdir(from, { withFileTypes: true })) {
		if (!entry.isDirectory() || !entry.name.endsWith('.swiftmodule')) continue;
		const source = join(from, entry.name);
		const dest = join(to, entry.name);
		if (!await directory(dest, true)) continue;
		for (const file of await fs.readdir(source, { withFileTypes: true })) {
			if (!file.isFile() || !/\.(swiftmodule|swiftdoc)$/.test(file.name)) continue;
			const path = join(source, file.name);
			const target = join(dest, file.name);
			const previous = await fs.lstat(target).catch(error => {
				if (error.code !== 'ENOENT') throw error;
			});
			if (previous && (!previous.isFile() || previous.mtimeMs > (await fs.lstat(path)).mtimeMs)) continue;
			const temp = join(dest, '.' + randomUUID());
			try {
				await fs.copyFile(path, temp, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
				await fs.rename(temp, target);
			} finally {
				await fs.rm(temp, { force: true });
			}
		}
	}
}

async function sync(build, derived) {
	const { workspaceRoot: root, xcworkspace, shouldClean, configuration, sdk } = build;
	let project = resolve(root, xcworkspace);
	if (basename(project) === 'project.xcworkspace') project = dirname(project);
	if (!['.xcodeproj', '.xcworkspace'].includes(extname(project))) return;
	const configPath = join(root, '.sweetpad', 'bsp.json');
	const server = JSON.parse(await text(join(root, 'buildServer.json')));
	if (server.name !== 'sweetpad' || !Array.isArray(server.argv) || server.argv.at(-2) !== '--config' || server.argv.at(-1) !== configPath) return;
	const config = JSON.parse(await text(configPath));
	const index = indexFolder(derived, project);
	if (config.workspacePath !== root || config.projectPath !== project || config.derivedDataPath !== index) return;
	const base = dirname(dirname(index));
	if (!isAbsolute(base) || !await directory(base) || !await owns(base, project)) return;
	// Native Mac and Catalyst use the same SDK, with distinct module ABIs and product directories.
	const suffix = sdk === 'macosx' ? (build.catalyst ? '-maccatalyst' : '') : '-' + sdk;
	const platform = configuration + suffix;
	if (!shouldClean && (!configuration || !sdk || basename(platform) !== platform || ['.', '..'].includes(platform))) return;
	const from = !shouldClean && await products(base, platform, false);
	if (!shouldClean && !from) return;
	if (!await directory(dirname(index), !shouldClean) || !await directory(index, !shouldClean, project)) return;
	if (!await owns(index, project, true)) return;
	if (shouldClean) {
		// A later prepare may recreate the directory while its old contents are still being removed.
		const old = join(dirname(index), '.SweetPad-' + randomUUID());
		await fs.rename(index, old);
		await fs.rm(old, { recursive: true, force: true });
		return;
	}
	const to = await products(index, platform, true);
	if (to) await seed(from, to);
}

module.exports = async (build, derived, trusted) => {
	if (!trusted) return;
	try {
		await sync(build, derived);
	} catch (error) {
		// A missing config or build directory is normal before the first prepare. Preserve the build result and restart.
		if (error.code !== 'ENOENT') console.warn('SweetPad: unable to update the index', error);
	}
};
