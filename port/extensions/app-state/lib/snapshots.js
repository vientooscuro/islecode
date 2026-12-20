'use strict';
// QA snapshots of one app's data: Save Snapshot copies its data container and app group containers (ditto in a child)
// to the extension's storage; Restore Snapshot quits the app and puts them back; Reset App Data empties them. Only the
// containers simctl names for that bundle id on that device are touched, and each is checked to be a container folder
// of the device first. UserDefaults go through the simulator's cfprefsd (defaults delete, then import), which would
// otherwise write its cached copy over a restored preferences file.
const { join, resolve, sep, basename, relative } = require('node:path');
const { METADATA } = require('./files');
const { failure } = require('./exec');

const safeName = text => String(text).replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120) || '_';
const stamp = date => date.toISOString().replace(/[:.]/g, '-');

/** The folder of an app's snapshots in the extension's storage. */
const snapshotRoot = (storage, bundleId) => join(storage, 'snapshots', safeName(bundleId));

/** What Save Snapshot copies: { id, dir, items: [{ kind: 'data' | 'group', id?, source, folder }] }. */
function savePlan(app, root, now = new Date()) {
	const id = stamp(now);
	const dir = join(root, id);
	const items = [];
	if (app.data) items.push({ kind: 'data', source: app.data, folder: 'data' });
	for (const group of app.groups ?? []) items.push({ kind: 'group', id: group.id, source: group.path, folder: join('groups', safeName(group.id)) });
	return { id, dir, items };
}

/** Throws unless `path` is a container folder of the device: <data>/Containers/(Data/Application|Shared/AppGroup)/<id>. */
function assertContainer(path, dataPath) {
	if (!dataPath) throw new Error('The simulator\u2019s data folder is unknown');
	const rel = relative(resolve(dataPath, 'Containers'), resolve(path ?? ''));
	const parts = rel.split(sep);
	const ok = !rel.startsWith('..') && parts.length === 3 && ((parts[0] === 'Data' && parts[1] === 'Application') || (parts[0] === 'Shared' && parts[1] === 'AppGroup')) && /^[0-9A-F-]{36}$/i.test(parts[2]);
	if (!ok) throw new Error(`${path} is not an app container of this simulator`);
}

/**
 * Where each snapshot item goes back to for `app` on this device, and what is left out: { steps, skipped }. A group
 * the app no longer has is skipped.
 */
function restorePlan(meta, dir, app) {
	const steps = [];
	const skipped = [];
	for (const item of meta.items ?? []) {
		const target = item.kind === 'data' ? app.data : app.groups?.find(group => group.id === item.id)?.path;
		if (target) steps.push({ ...item, from: join(dir, item.folder), target });
		else skipped.push(item.kind === 'data' ? 'the data container' : item.id);
	}
	return { steps, skipped };
}

/** The preferences files in a container's Library/Preferences. */
async function preferenceFiles(container, fs) {
	const folder = join(container, 'Library', 'Preferences');
	try {
		return (await fs.readdir(folder)).filter(name => name.endsWith('.plist') && !name.startsWith('.')).map(name => join(folder, name));
	} catch (error) {
		if (error.code !== 'ENOENT') throw error;
		return [];
	}
}

/** The folders a container keeps after an empty: its top-level folders and the folders in Library. */
async function skeleton(container, fs) {
	const keep = [];
	const dirs = async folder => (await fs.readdir(folder, { withFileTypes: true }).catch(() => [])).filter(entry => entry.isDirectory()).map(entry => entry.name);
	for (const name of await dirs(container)) {
		keep.push(name);
		if (name === 'Library') for (const inner of await dirs(join(container, 'Library'))) keep.push(join('Library', inner));
	}
	return keep;
}

/** Empties a container: every entry but the container manager's metadata, then the skeleton folders made again on reset. */
async function emptyContainer(container, dataPath, fs, { reset = false } = {}) {
	assertContainer(container, dataPath);
	const keep = reset ? await skeleton(container, fs) : [];
	for (const name of await fs.readdir(container)) {
		if (name === METADATA) continue;
		await fs.rm(join(container, name), { recursive: true, force: true });
	}
	for (const folder of keep) await fs.mkdir(join(container, folder), { recursive: true });
}

class Snapshots {
	/** `capture` is exec.capture, `fs` node:fs/promises, `simctl` a lib/simctl.js Simctl, `storage` the extension's folder. */
	constructor({ capture, fs, simctl, storage }) {
		this.capture = capture;
		this.fs = fs;
		this.simctl = simctl;
		this.storage = storage;
	}

	async list(bundleId) {
		const root = snapshotRoot(this.storage, bundleId);
		const names = await this.fs.readdir(root).catch(() => []);
		const list = [];
		for (const name of names) {
			try {
				const meta = JSON.parse(await this.fs.readFile(join(root, name, 'meta.json'), 'utf8'));
				if (meta?.bundleId === bundleId) list.push({ ...meta, id: name });
			} catch {}
		}
		return list.sort((a, b) => String(b.created).localeCompare(String(a.created)));
	}

	async ditto(from, to) {
		const result = await this.capture('ditto', [from, to], { timeoutMs: 600000 });
		if (result.code !== 0) throw new Error(`ditto: ${failure(result)}`);
	}

	/** Copies the app's containers; returns the snapshot's meta. A failed copy leaves no partial snapshot behind. */
	async save({ app, device, name, size, now = new Date() }) {
		const plan = savePlan(app, snapshotRoot(this.storage, app.bundleId), now);
		for (const item of plan.items) assertContainer(item.source, device.dataPath);
		await this.fs.mkdir(plan.dir, { recursive: true });
		try {
			for (const item of plan.items) {
				const target = join(plan.dir, item.folder);
				await this.ditto(item.source, target);
				await this.fs.rm(join(target, METADATA), { force: true });
				// The files may lag what the app wrote; cfprefsd's copy is the current one.
				for (const file of await preferenceFiles(item.source, this.fs)) {
					await this.simctl.defaultsExport(device.udid, file, join(target, relative(item.source, file))).catch(() => {});
				}
			}
			const meta = {
				version: 1, bundleId: app.bundleId, appName: app.name, name: name || undefined, created: now.toISOString(), size,
				device: { udid: device.udid, name: device.name, runtime: device.runtime },
				items: plan.items.map(({ kind, id, folder }) => ({ kind, id, folder })),
			};
			await this.fs.writeFile(join(plan.dir, 'meta.json'), JSON.stringify(meta, null, '\t'));
			return { ...meta, id: plan.id };
		} catch (error) {
			await this.fs.rm(plan.dir, { recursive: true, force: true }).catch(() => {});
			throw error;
		}
	}

	snapshotDir(bundleId, id) {
		const root = snapshotRoot(this.storage, bundleId);
		const dir = join(root, safeName(id));
		if (basename(dir) !== id) throw new Error('Unknown snapshot');
		return dir;
	}

	/** Forgets cfprefsd's copy of every preferences file of these containers (they are about to change). */
	async dropPreferences(udid, containers) {
		for (const container of containers) {
			for (const file of await preferenceFiles(container, this.fs)) await this.simctl.defaultsDelete(udid, file);
		}
	}

	/** Quits the app and puts the snapshot's containers back; returns what was skipped. */
	async restore({ app, device, id }) {
		const dir = this.snapshotDir(app.bundleId, id);
		const meta = JSON.parse(await this.fs.readFile(join(dir, 'meta.json'), 'utf8'));
		if (meta.bundleId !== app.bundleId) throw new Error(`The snapshot is of ${meta.bundleId}`);
		const { steps, skipped } = restorePlan(meta, dir, app);
		for (const step of steps) assertContainer(step.target, device.dataPath);
		const work = await this.fs.mkdtemp(join(this.storage, 'restore-'));
		let keepBackup = false;
		try {
			await this.fs.mkdir(join(work, 'incoming'));
			await this.fs.mkdir(join(work, 'original'));
			// Check every source, including shared groups, before touching any live container.
			for (const [index, step] of steps.entries()) {
				step.staged = join(work, 'incoming', String(index));
				step.backup = join(work, 'original', String(index));
				if (!(await this.fs.lstat(step.from)).isDirectory()) throw new Error('Missing snapshot container');
				await this.ditto(step.from, step.staged);
				await this.fs.rm(join(step.staged, METADATA), { force: true });
			}
			await this.simctl.terminate(device.udid, app.bundleId);
			for (const step of steps) {
				await this.ditto(step.target, step.backup);
				await this.fs.rm(join(step.backup, METADATA), { force: true });
				for (const file of await preferenceFiles(step.target, this.fs)) {
					await this.simctl.defaultsExport(device.udid, file, join(step.backup, relative(step.target, file)));
				}
			}
			const changed = [];
			try {
				for (const step of steps) {
					changed.push(step);
					await this.dropPreferences(device.udid, [step.target]);
					await this.replaceContainer(device, step.target, step.staged);
				}
			} catch (error) {
				await this.fs.rm(join(work, 'incoming'), { recursive: true, force: true }).catch(() => {});
				const failures = [];
				for (const step of changed.reverse()) {
					try {
						await this.dropPreferences(device.udid, [step.target]).catch(failure => failures.push(failure.message));
						await this.replaceContainer(device, step.target, step.backup);
					} catch (rollback) {
						failures.push(rollback.message);
					}
				}
				if (failures.length) {
					keepBackup = true;
					throw new Error(`${error.message}. Rollback incomplete (${failures.join(', ')}). Recovery files: ${work}`);
				}
				throw error;
			}
			return { skipped };
		} finally {
			if (!keepBackup) await this.fs.rm(work, { recursive: true, force: true });
		}
	}

	async replaceContainer(device, target, source) {
		await emptyContainer(target, device.dataPath, this.fs);
		await this.ditto(source, target);
		for (const file of await preferenceFiles(source, this.fs)) {
			await this.simctl.defaultsImport(device.udid, join(target, relative(source, file)), file);
		}
	}

	/** Quits the app and empties its containers. */
	async reset({ app, device }) {
		const containers = [app.data, ...(app.groups ?? []).map(group => group.path)].filter(Boolean);
		for (const container of containers) assertContainer(container, device.dataPath);
		await this.simctl.terminate(device.udid, app.bundleId);
		await this.dropPreferences(device.udid, containers);
		for (const container of containers) await emptyContainer(container, device.dataPath, this.fs, { reset: true });
	}

	async remove(bundleId, id) {
		await this.fs.rm(this.snapshotDir(bundleId, id), { recursive: true, force: true });
	}
}

module.exports = { safeName, snapshotRoot, savePlan, assertContainer, restorePlan, preferenceFiles, skeleton, emptyContainer, Snapshots };
