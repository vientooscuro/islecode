'use strict';
// Xcode's own tools on a model: validation with `momc`, the compiled model for the migration check, and the mapping of
// momc's messages back to elements of the file.

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { capture, XCRUN } = require('./exec');
const { attrOf } = require('./xml');
const { children } = require('./model');

// `<path>.xcdatamodel:Entity.property: error: text [2]`
const LINE = /^(?<file>.*?\.xcdatamodel):(?:(?<entity>[A-Za-z_]\w*)(?:\.(?<property>[A-Za-z_]\w*))?: )?(?<severity>error|warning|note): (?<text>.*?)(?: \[\d+\])?$/;

function parseDiagnostics(output) {
	const items = [];
	for (const line of output.split('\n')) {
		const found = LINE.exec(line.trim());
		if (found && found.groups.severity !== 'note') {
			const { entity, property, severity, text } = found.groups;
			items.push({ entity, property, severity, text });
		}
	}
	return items;
}

/** Where a message belongs in the file: the property's name, else the entity's, else the root element's tag. */
function locate(parsed, item) {
	const entity = item.entity && parsed.entities.get(item.entity);
	if (entity) {
		const property = item.property && [...children(entity, 'attribute'), ...children(entity, 'relationship'), ...children(entity, 'fetchedProperty')].find(node => attrOf(node, 'name') === item.property);
		const node = property ?? entity;
		const name = node.attrMap.get('name');
		return name ? { start: name.start, end: name.end } : { start: node.start, end: node.openEnd };
	}
	const root = parsed.root;
	return { start: root.start, end: root.openEnd };
}

/** Compile one version folder into a scratch folder that is removed afterwards. Returns the diagnostics and the exit code. */
async function validate(versionFolder, { run = capture } = {}) {
	const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'rscode-momc-'));
	try {
		const result = await run(XCRUN, ['momc', '--', versionFolder, path.join(scratch, 'out.mom')], { timeoutMs: 120000 });
		if (result.error || result.timedOut) {
			throw new Error(result.timedOut ? 'momc took too long.' : `momc could not run: ${result.error}`);
		}
		return { code: result.code, items: parseDiagnostics(`${result.stdout}\n${result.stderr}`), raw: `${result.stdout}${result.stderr}` };
	} finally {
		await fs.rm(scratch, { recursive: true, force: true });
	}
}

/** Compile each of two version folders; the caller runs the check on the two .mom files, inside `use`. */
async function withCompiled(folders, use, { run = capture } = {}) {
	const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'rscode-momc-'));
	try {
		const outputs = [];
		for (const [index, folder] of folders.entries()) {
			const out = path.join(scratch, `v${index}.mom`);
			const result = await run(XCRUN, ['momc', '--', folder, out], { timeoutMs: 120000 });
			if (result.code !== 0) {
				const first = parseDiagnostics(`${result.stdout}\n${result.stderr}`).find(item => item.severity === 'error');
				throw new Error(`momc cannot compile ${path.basename(folder)}${first ? `: ${first.text}` : ''}.`);
			}
			outputs.push(out);
		}
		return await use(outputs);
	} finally {
		await fs.rm(scratch, { recursive: true, force: true });
	}
}

/** Ask Core Data itself (lib/migrate-check.swift, compiled once into `cacheDir`). */
async function migrationCheck(from, to, { cacheDir, source, run = capture }) {
	await fs.mkdir(cacheDir, { recursive: true });
	const stat = await fs.stat(source);
	const binary = path.join(cacheDir, `migrate-check-${Math.round(stat.mtimeMs)}-${stat.size}`);
	try {
		await fs.access(binary);
	} catch {
		const built = await run(XCRUN, ['swiftc', '-O', source, '-o', binary], { timeoutMs: 300000 });
		if (built.code !== 0) {
			throw new Error('The Swift compiler could not build the migration check.');
		}
	}
	const result = await run(binary, [from, to], { timeoutMs: 120000 });
	const fields = Object.fromEntries(result.stdout.split('\n').filter(Boolean).map(line => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 2)]));
	return { result: fields.result ?? 'error', data: fields.data ?? '', message: fields.message ?? '' };
}

module.exports = { parseDiagnostics, locate, validate, withCompiled, migrationCheck };
