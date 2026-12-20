'use strict';
// App State's model: the chosen simulator and app, and what each tab shows. It answers the page's messages and polls
// only while the view is visible. Everything it touches goes through its dependencies (tools in a child, fs.promises,
// the vscode UI), so the tests drive it with fakes.
const { join } = require('node:path');
const core = require('../webview/core');
const { toXml } = require('./plist');
const defaults = require('./defaults');
const files = require('./files');
const { readKeychain } = require('./keychain');
const { accessGroups } = require('./entitlements');
const { Poller } = require('./poller');
const { keyError } = require('./simctl');

const TABS = new Set(['defaults', 'keychain', 'files', 'snapshots']);
const SELECTED_KEY = 'rscode.appState.selected';
const NAMES_KEY = 'rscode.appState.keychainNames';
const MAX_NAMES = 500;
const MAX_TEXT = 64 * 1024 * 1024;

const describe = error => String(error?.message ?? error);

class Controller {
	/**
	 * deps: { capture, fs, simctl, snapshots, sqlite, post, ui, xcode, state, settings, scratch } — see extension.js.
	 * `ui` has confirm(message, detail, button) → boolean, choose(message, buttons) → button, input(options) → text,
	 * error(text), info(text), copy(text), open(path), reveal(path), trash(path), realmStudio() → path | undefined.
	 */
	constructor(deps) {
		Object.assign(this, deps);
		this.visible = false;
		this.tab = 'defaults';
		this.devices = [];
		this.apps = [];
		this.device = undefined;
		this.app = undefined;
		this.domains = [];
		this.domainId = undefined;
		this.domainSeen = new Map();
		this.domainMtime = new Map();
		this.expanded = new Set();
		this.listings = new Map();
		this.groups = undefined;
		this.poller = new Poller(() => this.poll(), { intervalMs: this.settings().intervalMs });
		this.generation = 0;
	}

	// The app.

	selection() {
		return this.device && this.app ? { udid: this.device.udid, bundleId: this.app.bundleId } : undefined;
	}

	/** Lists the booted devices and the apps of the chosen one; keeps the choice when it is still there. */
	async loadApps({ prefer } = {}) {
		let error;
		try {
			this.devices = await this.simctl.devices();
		} catch (failure) {
			this.devices = [];
			error = `Could not list the booted simulators: ${describe(failure)}`;
		}
		const wanted = prefer ?? this.selection() ?? this.state.get(SELECTED_KEY) ?? (await this.xcodeChoice());
		const device = this.devices.find(item => item.udid === wanted?.udid) ?? (this.devices.length === 1 ? this.devices[0] : undefined);
		this.apps = [];
		if (device) {
			try {
				this.apps = await this.simctl.apps(device.udid);
			} catch (failure) {
				error = `Could not list the apps of ${device.name}: ${describe(failure)}`;
			}
		}
		const app = device ? this.apps.find(item => item.bundleId === wanted?.bundleId) ?? this.matchScheme(wanted?.scheme) : undefined;
		await this.choose(device, app);
		this.postApps(error);
	}

	/** The Xcode extension's last simulator Run, else its chosen destination with an app named like the scheme. */
	async xcodeChoice() {
		try {
			return (await this.xcode?.choice()) ?? undefined;
		} catch {
			return undefined;
		}
	}

	matchScheme(scheme) {
		if (!scheme) return undefined;
		const name = scheme.toLowerCase();
		return this.apps.find(app => app.executable?.toLowerCase() === name || app.name.toLowerCase() === name);
	}

	async choose(device, app) {
		const changed = device?.udid !== this.device?.udid || app?.bundleId !== this.app?.bundleId;
		this.device = device;
		this.app = app;
		if (!changed) return;
		this.generation++;
		this.domains = [];
		this.domainId = undefined;
		this.domainSeen.clear();
		this.domainMtime.clear();
		this.expanded.clear();
		this.listings.clear();
		this.groups = undefined;
		await this.sqlite.reset();
		if (app) await this.state.update(SELECTED_KEY, this.selection());
		this.updatePolling();
	}

	postApps(error) {
		this.post({
			type: 'apps', error,
			devices: this.devices.map(({ udid, name, runtime }) => ({ udid, name, runtime })),
			apps: this.apps.map(({ bundleId, name, version }) => ({ bundleId, name, version })),
			selected: this.selection() ?? (this.device ? { udid: this.device.udid } : undefined),
			tab: this.tab,
		});
	}

	async selectApp(udid, bundleId) {
		if (udid !== this.device?.udid) {
			await this.loadApps({ prefer: { udid, bundleId } });
		} else {
			await this.choose(this.device, this.apps.find(app => app.bundleId === bundleId));
			this.postApps();
		}
		await this.show();
	}

	/** The app as simctl lists it now (its containers move when it is reinstalled). */
	async freshApp() {
		const apps = await this.simctl.apps(this.device.udid);
		const app = apps.find(item => item.bundleId === this.app.bundleId);
		if (!app) throw new Error(`${this.app.name} is no longer installed on ${this.device.name}`);
		this.apps = apps;
		this.app = app;
		return app;
	}

	// Visibility and polling.

	setVisible(visible) {
		this.visible = visible;
		this.updatePolling();
	}

	updatePolling() {
		this.poller.setInterval(this.settings().intervalMs);
		this.poller.setActive(this.visible && !!this.app && (this.tab === 'defaults' || this.tab === 'files'));
	}

	async poll() {
		if (!this.visible || !this.app) return;
		if (this.tab === 'defaults') await this.pollDefaults();
		else if (this.tab === 'files') await this.pollFiles();
	}

	async setTab(tab) {
		if (!TABS.has(tab)) return;
		this.tab = tab;
		this.updatePolling();
		await this.show();
	}

	/** Sends the current tab's content. */
	async show({ force = false } = {}) {
		if (!this.app) return;
		switch (this.tab) {
			case 'defaults':
				return this.showDefaults({ force });
			case 'keychain':
				return this.showKeychain();
			case 'files':
				return this.showFiles({ force });
			case 'snapshots':
				return this.showSnapshots();
		}
	}

	async refresh() {
		await this.loadApps();
		await this.show({ force: true });
	}

	// UserDefaults.

	domain() {
		return this.domains.find(item => item.id === this.domainId) ?? this.domains[0];
	}

	async mtime(path) {
		try {
			return (await this.fs.stat(path)).mtimeMs;
		} catch {
			return undefined;
		}
	}

	async showDefaults({ force = false, mark = true } = {}) {
		const generation = this.generation;
		try {
			if (force || !this.domains.length) this.domains = await defaults.listDomains(this.app, this.fs.readdir);
			const domain = this.domain();
			if (!domain) return;
			this.domainId = domain.id;
			const mtime = await this.mtime(domain.path);
			const result = await defaults.readDomain(domain.path, { simctl: this.simctl, udid: this.device.udid });
			if (generation !== this.generation) return;
			this.domainMtime.set(domain.id, mtime);
			const previous = mark ? this.domainSeen.get(domain.id) : undefined;
			const { snapshot, removed } = defaults.diffEntries(previous, result.entries);
			this.domainSeen.set(domain.id, snapshot);
			this.post({ type: 'defaults', domains: this.domains.map(({ id, label }) => ({ id, label })), domain: domain.id, path: domain.path, entries: result.entries, removed, missing: !!result.missing && !result.entries.length });
		} catch (error) {
			if (generation === this.generation) this.post({ type: 'defaults', domains: this.domains.map(({ id, label }) => ({ id, label })), domain: this.domainId, entries: [], removed: [], error: describe(error) });
		}
	}

	async pollDefaults() {
		const domain = this.domain();
		if (!domain) return;
		const mtime = await this.mtime(domain.path);
		if (mtime !== this.domainMtime.get(domain.id)) await this.showDefaults();
	}

	async selectDomain(id) {
		if (!this.domains.some(domain => domain.id === id)) return;
		this.domainId = id;
		await this.showDefaults({ mark: false });
	}

	/**
	 * Writes a key (path [key]) or a value inside one (path [key, ...]) through cfprefsd. A nested change rewrites
	 * the top-level key with the value read just before, so a change the app made meanwhile elsewhere stays.
	 */
	async writeValue({ domain: id, path, value, create }) {
		const domain = this.domains.find(item => item.id === id);
		if (!domain || !Array.isArray(path) || typeof path[0] !== 'string') return { error: 'Unknown key' };
		let typed;
		try {
			typed = value === undefined ? undefined : core.checkValue(value);
		} catch (error) {
			return { error: describe(error) };
		}
		const [key, ...rest] = path;
		const invalid = keyError(key);
		if (invalid) return { error: invalid };
		try {
			let top = typed;
			if (rest.length || typed === undefined) {
				const { entries } = await defaults.readDomain(domain.path, { simctl: this.simctl, udid: this.device.udid });
				const current = entries.find(entry => entry.key === key);
				if (!current) return { error: `${key} is no longer in ${domain.domain}` };
				top = defaults.replaceAt(current.value, rest, typed);
			} else if (create) {
				const { entries } = await defaults.readDomain(domain.path, { simctl: this.simctl, udid: this.device.udid });
				if (entries.some(entry => entry.key === key)) return { error: `${key} already exists` };
			}
			await this.simctl.defaultsWrite(this.device.udid, domain.path, key, toXml(top));
		} catch (error) {
			return { error: describe(error) };
		}
		await this.showDefaults();
		return { ok: true };
	}

	async deleteKey({ domain: id, path }) {
		const domain = this.domains.find(item => item.id === id);
		if (!domain || !Array.isArray(path) || typeof path[0] !== 'string') return { error: 'Unknown key' };
		if (path.length > 1) return this.writeValue({ domain: id, path, value: undefined });
		const ok = await this.ui.confirm(`Delete "${path[0]}" from ${domain.domain}?`, 'The app reads the default value from now on. This cannot be undone.', 'Delete Key');
		if (!ok) return { cancelled: true };
		try {
			await this.simctl.defaultsDelete(this.device.udid, domain.path, path[0]);
		} catch (error) {
			return { error: describe(error) };
		}
		await this.showDefaults();
		return { ok: true };
	}

	// Keychain.

	names() {
		const all = this.state.get(NAMES_KEY);
		const list = all && typeof all === 'object' ? all[this.app.bundleId] : undefined;
		return Array.isArray(list) ? list.filter(name => typeof name === 'string') : [];
	}

	async setNames(names) {
		if (!Array.isArray(names)) return;
		const clean = [...new Set(names.filter(name => typeof name === 'string' && name.length <= 1024))].slice(0, MAX_NAMES);
		const all = { ...(this.state.get(NAMES_KEY) ?? {}) };
		all[this.app.bundleId] = clean;
		await this.state.update(NAMES_KEY, all);
		await this.showKeychain();
	}

	/** Strings the defaults hold (keys and string values), tried as names for hashed attributes. */
	defaultsStrings() {
		const strings = [];
		for (const seen of this.domainSeen.values()) {
			for (const [key, text] of seen) {
				strings.push(key);
				const match = /^\{"t":"string","v":(.*)\}$/.exec(text);
				if (match) {
					try {
						strings.push(JSON.parse(match[1]));
					} catch {}
				}
			}
		}
		return strings.slice(0, 5000);
	}

	async showKeychain() {
		const generation = this.generation;
		const app = this.app;
		this.groups ??= await accessGroups(app, { fs: this.fs, capture: this.capture }).catch(() => (app.groups ?? []).map(group => group.id));
		const result = await readKeychain({
			dataPath: this.device.dataPath, app, groups: this.groups, candidates: [...this.names(), ...this.defaultsStrings()],
			scratch: join(this.scratch, 'keychain'), fs: this.fs, reader: this.sqlite,
		});
		if (generation !== this.generation) return;
		this.post({ type: 'keychain', ...result, names: this.names() });
	}

	// Files.

	async listing(path, { sizes = true } = {}) {
		const listing = await files.listFolder(path, this.fs);
		if (sizes) {
			await files.addSizes(path, listing, this.capture);
		} else {
			// A poll keeps the folder sizes it had; du runs on expand and refresh only.
			const before = new Map((this.listings.get(path)?.entries ?? []).map(entry => [entry.path, entry.size]));
			for (const entry of listing.entries) if (entry.kind === 'dir' && before.has(entry.path)) entry.size = before.get(entry.path);
		}
		return listing;
	}

	rootPaths() {
		return files.roots(this.app).map(root => root.path);
	}

	async showFiles({ force = false } = {}) {
		const generation = this.generation;
		const roots = files.roots(this.app);
		if (!this.expanded.size) for (const root of roots) this.expanded.add(root.path);
		for (const path of [...this.expanded]) {
			if (!files.inside(path, this.rootPaths())) {
				this.expanded.delete(path);
				continue;
			}
			if (!force && this.listings.has(path)) continue;
			try {
				const listing = await this.listing(path);
				this.listings.set(path, { ...listing, print: files.fingerprint(listing) });
			} catch {
				this.expanded.delete(path);
				this.listings.delete(path);
			}
		}
		if (generation !== this.generation) return;
		for (const root of roots) {
			const parent = this.listings.get(root.path);
			root.size = parent ? parent.entries.reduce((total, entry) => total + (entry.size ?? 0), 0) : undefined;
		}
		this.post({ type: 'files', roots, listings: Object.fromEntries([...this.listings].map(([path, { entries, truncated }]) => [path, { entries, truncated }])), expanded: [...this.expanded], realmStudio: !!(await this.ui.realmStudio()) });
	}

	async pollFiles() {
		const generation = this.generation;
		for (const path of [...this.expanded]) {
			let listing;
			try {
				listing = await this.listing(path, { sizes: false });
			} catch {
				listing = undefined;
			}
			if (generation !== this.generation) return;
			const before = this.listings.get(path);
			if (!listing) {
				if (before) {
					this.listings.delete(path);
					this.expanded.delete(path);
					this.post({ type: 'listing', path, listing: undefined });
				}
				continue;
			}
			const print = files.fingerprint(listing);
			if (print === before?.print) continue;
			this.listings.set(path, { ...listing, print });
			this.post({ type: 'listing', path, listing: { entries: listing.entries, truncated: listing.truncated } });
		}
	}

	async expand(path) {
		if (!files.inside(path, this.rootPaths())) return;
		this.expanded.add(path);
		try {
			const listing = await this.listing(path);
			this.listings.set(path, { ...listing, print: files.fingerprint(listing) });
			this.post({ type: 'listing', path, listing: { entries: listing.entries, truncated: listing.truncated } });
		} catch (error) {
			this.expanded.delete(path);
			this.post({ type: 'listing', path, listing: undefined, error: describe(error) });
		}
	}

	collapse(path) {
		this.expanded.delete(path);
		this.listings.delete(path);
	}

	checked(path, options) {
		if (!this.app || !files.inside(path, this.rootPaths(), options)) throw new Error('That file is not in the app\u2019s containers');
		return path;
	}

	async deleteFile(path) {
		this.checked(path, { strict: true });
		const name = path.split('/').pop();
		if (name === files.METADATA) {
			await this.ui.error('App State does not delete the container manager\u2019s metadata file.');
			return;
		}
		if (!(await this.ui.confirm(`Move "${name}" to the Trash?`, `${path}\n\nThe app may need it; quit the app first if it has the file open.`, 'Move to Trash'))) return;
		try {
			await this.ui.trash(path);
		} catch (error) {
			if (!(await this.ui.confirm(`"${name}" could not be moved to the Trash. Delete it permanently?`, `${describe(error)}\n\nThis cannot be undone.`, 'Delete Permanently'))) return;
			await this.fs.rm(this.checked(path, { strict: true }), { recursive: true, force: true });
		}
		await this.pollFiles();
	}

	async openRealm(path) {
		this.checked(path, { strict: true });
		const studio = await this.ui.realmStudio();
		if (!studio) {
			await this.ui.error('Realm Studio is not installed.');
			return;
		}
		const result = await this.capture('open', ['-a', studio, path], { timeoutMs: 20000 });
		if (result.code !== 0) await this.ui.error(`Realm Studio did not open ${path}: ${result.stderr.trim()}`);
	}

	// SQLite.

	async openStore(path) {
		try {
			this.checked(path, { strict: true });
			const { tables, coreData } = await this.sqlite.tables(path);
			this.post({ type: 'store', path, tables, coreData });
		} catch (error) {
			this.post({ type: 'store', path, tables: [], error: describe(error) });
		}
	}

	async storeRows({ path, table, filter, column, offset, orderBy, direction }) {
		try {
			this.checked(path, { strict: true });
			if (typeof table !== 'string') throw new Error('No table');
			const limit = this.settings().rowLimit;
			const result = await this.sqlite.rows(path, table, { filter: typeof filter === 'string' ? filter.slice(0, 1000) : '', column: typeof column === 'string' ? column : undefined, limit, offset, orderBy: typeof orderBy === 'string' ? orderBy : undefined, direction: direction === -1 ? -1 : 1 });
			this.post({ type: 'storeRows', path, table, offset: Math.max(0, Math.floor(Number(offset)) || 0), limit, ...result });
		} catch (error) {
			this.post({ type: 'storeRows', path, table, columns: [], rows: [], count: 0, error: describe(error) });
		}
	}

	async reloadStore(path) {
		await this.sqlite.reset();
		await this.openStore(path);
	}

	// Snapshots.

	async showSnapshots() {
		const bundleId = this.app.bundleId;
		try {
			const list = await this.snapshots.list(bundleId);
			if (this.app?.bundleId === bundleId) this.post({ type: 'snapshots', list });
		} catch (error) {
			this.post({ type: 'snapshots', list: [], error: describe(error) });
		}
	}

	containersText(app) {
		const groups = app.groups?.length ?? 0;
		return groups ? `its data container and ${groups} app group ${groups === 1 ? 'container' : 'containers'}` : 'its data container';
	}

	async saveSnapshot() {
		const app = await this.freshApp();
		const size = await files.totalSize([app.data, ...(app.groups ?? []).map(group => group.path)].filter(Boolean), this.capture);
		const free = await this.freeSpace();
		const sizeText = core.formatBytes(size);
		if (free !== undefined && size > free) {
			await this.ui.error(`A snapshot of ${app.name} needs ${sizeText}, and the disk has ${core.formatBytes(free)} free.`);
			return;
		}
		const detail = `Copies ${this.containersText(app)} (${sizeText}) to App State\u2019s storage.${free !== undefined ? ` ${core.formatBytes(free)} free on the disk.` : ''}`;
		const name = await this.ui.input({ title: 'Save Snapshot', prompt: `${detail} Name the snapshot (optional).`, placeHolder: 'Snapshot Name' });
		if (name === undefined) return;
		await this.busy(`Saving a snapshot of ${app.name}\u2026`, async () => {
			const meta = await this.snapshots.save({ app, device: this.device, name: name.trim().slice(0, 200), size });
			await this.ui.info(`Saved snapshot ${meta.name ?? meta.created} of ${app.name} (${sizeText}).`);
		});
		await this.showSnapshots();
	}

	async freeSpace() {
		try {
			const stat = await this.fs.statfs?.(this.storageRoot);
			return stat ? stat.bavail * stat.bsize : undefined;
		} catch {
			return undefined;
		}
	}

	async restoreSnapshot(id) {
		const app = await this.freshApp();
		const snapshot = (await this.snapshots.list(app.bundleId)).find(item => item.id === id);
		if (!snapshot) return;
		const label = snapshot.name || snapshot.created;
		const ok = await this.ui.confirm(`Restore snapshot "${label}" to ${app.name} on ${this.device.name}?`, `Quits the app and replaces ${this.containersText(app)} with the snapshot. What the app holds now is lost unless you save a snapshot first.`, 'Restore Snapshot');
		if (!ok) return;
		let skipped = [];
		const done = await this.busy(`Restoring ${label}\u2026`, async () => {
			({ skipped } = await this.snapshots.restore({ app, device: this.device, id }));
		});
		if (!done) return;
		this.afterDataChange();
		const note = skipped.length ? ` Not restored, as the app no longer has them: ${skipped.join(', ')}.` : '';
		if ((await this.ui.choose(`Restored "${label}" to ${app.name}.${note}`, ['Launch App'])) === 'Launch App') await this.launch();
	}

	async deleteSnapshot(id) {
		const snapshot = (await this.snapshots.list(this.app.bundleId)).find(item => item.id === id);
		if (!snapshot) return;
		if (!(await this.ui.confirm(`Delete snapshot "${snapshot.name || snapshot.created}"?`, 'This cannot be undone.', 'Delete Snapshot'))) return;
		await this.snapshots.remove(this.app.bundleId, id);
		await this.showSnapshots();
	}

	async resetApp() {
		const app = await this.freshApp();
		const ok = await this.ui.confirm(`Reset the data of ${app.name} on ${this.device.name}?`, `Quits the app and deletes everything in ${this.containersText(app)}, as a fresh install would have it. Keychain items stay. This cannot be undone.`, 'Reset App Data');
		if (!ok) return;
		const done = await this.busy(`Resetting ${app.name}\u2026`, () => this.snapshots.reset({ app, device: this.device }));
		if (!done) return;
		this.afterDataChange();
		if ((await this.ui.choose(`Reset the data of ${app.name}.`, ['Launch App'])) === 'Launch App') await this.launch();
	}

	afterDataChange() {
		this.domainSeen.clear();
		this.domainMtime.clear();
		this.listings.clear();
		void this.sqlite.reset();
		void this.show({ force: true });
	}

	async launch() {
		try {
			await this.simctl.launch(this.device.udid, this.app.bundleId);
		} catch (error) {
			await this.ui.error(`Could not launch ${this.app.name}: ${describe(error)}`);
		}
	}

	async busy(text, work) {
		this.post({ type: 'busy', text });
		try {
			await work();
			return true;
		} catch (error) {
			await this.ui.error(describe(error));
			return false;
		} finally {
			this.post({ type: 'busy', text: undefined });
		}
	}

	// The page.

	async handle(message) {
		if (!message || typeof message !== 'object') return;
		switch (message.type) {
			case 'ready':
				await this.loadApps();
				await this.show();
				return;
			case 'refresh':
				return this.refresh();
			case 'selectApp':
				if (typeof message.udid === 'string') await this.selectApp(message.udid, typeof message.bundleId === 'string' ? message.bundleId : undefined);
				return;
			case 'tab':
				return this.setTab(message.tab);
			case 'copy':
				if (typeof message.text === 'string' && message.text.length <= MAX_TEXT) await this.ui.copy(message.text);
				return;
		}
		if (!this.app) return;
		try {
			await this.handleAppMessage(message);
		} catch (error) {
			await this.ui.error(describe(error));
		}
	}

	async handleAppMessage(message) {
		switch (message.type) {
			case 'domain':
				return this.selectDomain(message.id);
			case 'write':
			case 'addKey': {
				const result = await this.writeValue({ domain: message.domain, path: message.path, value: message.value, create: message.type === 'addKey' });
				this.post({ type: 'writeResult', id: message.id, ...result });
				return;
			}
			case 'deleteKey': {
				const result = await this.deleteKey({ domain: message.domain, path: message.path });
				this.post({ type: 'writeResult', id: message.id, ...result });
				return;
			}
			case 'keychainNames':
				return this.setNames(message.names);
			case 'expand':
				return this.expand(message.path);
			case 'collapse':
				return this.collapse(message.path);
			case 'open':
				return this.ui.open(this.checked(message.path, { strict: true }));
			case 'reveal':
				return this.ui.reveal(this.checked(message.path));
			case 'copyPath':
				return this.ui.copy(this.checked(message.path));
			case 'delete':
				return this.deleteFile(message.path);
			case 'openRealm':
				return this.openRealm(message.path);
			case 'openStore':
				return this.openStore(message.path);
			case 'reloadStore':
				return this.reloadStore(message.path);
			case 'storeRows':
				return this.storeRows(message);
			case 'saveSnapshot':
				return this.saveSnapshot();
			case 'restoreSnapshot':
				return this.restoreSnapshot(message.id);
			case 'deleteSnapshot':
				return this.deleteSnapshot(message.id);
			case 'resetApp':
				return this.resetApp();
			case 'launch':
				return this.launch();
		}
	}

	dispose() {
		this.poller.dispose();
	}
}

module.exports = { Controller, TABS, SELECTED_KEY, NAMES_KEY };
