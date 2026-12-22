'use strict';

const { basename, join } = require('node:path');
const { failure, EDIT_SCHEME } = require('../errors');

const MAX_SOURCES = 2000;

// As entryPoint of port/debug-plugins/jvm.js.
function entryPoint(file, text) {
	const kotlin = file.endsWith('.kt');
	const name = basename(file).slice(0, kotlin ? -3 : -5);
	const pkg = text.match(/^\s*package\s+([\p{L}_$][\p{L}\p{N}_$.]*)/mu)?.[1];
	let owner = name;
	if (kotlin) {
		const main = /^\s*(@JvmStatic\s+)?(?:(?:public|private|internal|suspend)\s+)*fun\s+main\s*\(/m.exec(text);
		if (!main) return;
		const before = text.slice(0, main.index);
		owner = main[1] || /@JvmStatic\s*$/.test(before)
			? [...before.matchAll(/\b(?:object|class)\s+(\w+)/g)].at(-1)?.[1] || name
			: text.match(/@file:JvmName\s*\(\s*"([^"]+)"\s*\)/)?.[1] || name[0].toUpperCase() + name.slice(1) + 'Kt';
	} else if (!/\bvoid\s+main\s*\(/.test(text)) return;
	return pkg ? pkg + '.' + owner : owner;
}

/** The class to start under `src/main`: the Spring application, else the only one, else asked. */
async function mainClass(ctx) {
	const items = [];
	let sources = 0;
	const walk = async dir => {
		for (const entry of await ctx.fs.list(dir)) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) await walk(path);
			else if (/\.(java|kt)$/.test(entry.name) && sources++ < MAX_SOURCES) {
				const text = await ctx.fs.read(path);
				const label = entryPoint(path, text);
				if (label) items.push({ label, spring: text.includes('@SpringBootApplication'), active: path === ctx.file });
			}
		}
	};
	await walk(join(ctx.dir, 'src', 'main'));
	if (!items.length) throw failure(`${ctx.name} has no main class under src/main.`, ...EDIT_SCHEME);
	const obvious = items.find(item => item.active) ?? items.find(item => item.spring);
	return (obvious ?? await ctx.pick('class', items, 'Select Main Class')).label;
}

/** The build's wrapper, here or above up to the workspace folder. */
async function wrapper(ctx, tool, name) {
	const file = ctx.platform === 'win32' ? (name === 'gradlew' ? 'gradlew.bat' : 'mvnw.cmd') : name;
	for (let dir = ctx.dir; ; dir = join(dir, '..')) {
		if (await ctx.fs.stat(join(dir, file))) return join(dir, file);
		if (dir === ctx.folder || dir === join(dir, '..') || !dir.startsWith(ctx.folder)) return tool;
	}
}

/** The launch of an already built class, for `isle-jvm` and `java`. */
async function launch(ctx) {
	const config = { mainClass: await mainClass(ctx), cwd: ctx.dir };
	return ctx.type === 'isle-jvm' ? { ...config, projectRoot: ctx.dir, build: false } : config;
}

module.exports = { entryPoint, mainClass, wrapper, launch };
