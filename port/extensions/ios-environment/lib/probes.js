'use strict';
// Gathers the facts lib/checks.js judges. Every probe is a child process with a timeout or a read of a small file;
// they run concurrently, each result is cached for its TTL, and `onUpdate` fires as each one lands so the view fills
// in. The only work proportional to DerivedData is `du`, in a child that the next refresh or disposal kills.
const crypto = require('node:crypto');
const path = require('node:path');
const parse = require('./parse');
const derived = require('./derived-data');
const worktree = require('./worktree');

const MINUTE = 60 * 1000;
const TTL = { machine: 5 * MINUTE, clt: 10 * MINUTE, macos: 60 * MINUTE, project: MINUTE, entries: MINUTE, duProject: 5 * MINUTE, duTotal: 10 * MINUTE, pods: 5 * MINUTE, lfs: 5 * MINUTE };
const TOOLS = { xcodeSelect: '/usr/bin/xcode-select', xcodebuild: '/usr/bin/xcodebuild', xcrun: '/usr/bin/xcrun', pkgutil: '/usr/sbin/pkgutil', swVers: '/usr/bin/sw_vers', defaults: '/usr/bin/defaults', df: '/bin/df', du: '/usr/bin/du', grep: '/usr/bin/grep', git: 'git', bundle: 'bundle', pod: 'pod' };

/** Containers (paths to .xcodeproj or .xcworkspace) from marker files; a project's inner workspace is not one. */
function containersFrom(markers) {
	const containers = new Set();
	for (const marker of markers) {
		const dir = path.dirname(marker);
		if (marker.endsWith('project.pbxproj') && dir.endsWith('.xcodeproj')) containers.add(dir);
		if (marker.endsWith('contents.xcworkspacedata') && dir.endsWith('.xcworkspace') && !path.dirname(dir).endsWith('.xcodeproj')) containers.add(dir);
	}
	return [...containers];
}

/** The configured container, else a workspace before a project, then the shallowest, then by name. */
function primaryContainer(containers, configured) {
	if (configured && containers.includes(configured)) return configured;
	const depth = item => item.split(path.sep).length;
	return [...containers].sort((a, b) => Number(b.endsWith('.xcworkspace')) - Number(a.endsWith('.xcworkspace')) || depth(a) - depth(b) || a.localeCompare(b))[0];
}

function resolvedFileOf(container) {
	return container.endsWith('.xcworkspace') ? path.join(container, 'xcshareddata/swiftpm/Package.resolved') : path.join(container, 'project.xcworkspace/xcshareddata/swiftpm/Package.resolved');
}

class Probes {
	/**
	 * deps: { capture(file, args, options), fs: node:fs/promises, findFiles(glob, max) -> paths, now() }.
	 * input(): { root, env, configuredXcodeApp, xcodeExtension, configuredContainer, configuredDerivedData, worktreeSetup, olderThanDays }.
	 */
	constructor(deps, input) {
		this.deps = { now: Date.now, ...deps };
		this.input = input;
		this.cache = new Map();
		this.lifetime = new AbortController();
		this.generation = 0;
	}

	dispose() {
		this.lifetime.abort();
	}

	/**
	 * `compute(signal)` cached under `key` for `ttl`; `force` skips a finished result but joins one in flight, so a refresh
	 * never starts a second `du` of the same folder. A computation that returns undefined is not cached.
	 */
	cached(key, ttl, force, compute) {
		const entry = this.cache.get(key);
		if (entry?.pending) return entry.pending;
		if (!force && entry && this.deps.now() - entry.at < ttl) return Promise.resolve(entry.value);
		const abort = new AbortController();
		const signal = AbortSignal.any([this.lifetime.signal, abort.signal]);
		const pending = compute(signal).catch(() => undefined).then(value => {
			if (this.cache.get(key)?.pending !== pending) return value;
			if (value === undefined) this.cache.delete(key);
			else this.cache.set(key, { at: this.deps.now(), value });
			return value;
		});
		this.cache.set(key, { ...entry, pending, abort });
		return pending;
	}

	/** Drops the cached results whose key starts with `prefix` and stops their children, after a clean for example. */
	invalidate(prefix) {
		for (const [key, entry] of this.cache) {
			if (!key.startsWith(prefix)) continue;
			entry.abort?.abort();
			this.cache.delete(key);
		}
	}

	run(file, args, options = {}) {
		return this.deps.capture(TOOLS[file] ?? file, args, { signal: this.lifetime.signal, ...options });
	}

	async read(file) {
		try {
			return await this.deps.fs.readFile(file, 'utf8');
		} catch {
			return undefined;
		}
	}

	async exists(file) {
		try {
			await this.deps.fs.stat(file);
			return true;
		} catch {
			return false;
		}
	}

	/** Gathers every fact; `onUpdate(facts)` after each. A newer gathering makes this one's updates and result stale. */
	async gather({ force = false, onUpdate = () => {} } = {}) {
		const generation = ++this.generation;
		const stale = () => generation !== this.generation || this.lifetime.signal.aborted;
		const input = this.input();
		const facts = { env: input.env, configuredXcodeApp: input.configuredXcodeApp, xcodeExtension: input.xcodeExtension };
		const set = (key, value) => {
			if (stale()) return;
			facts[key] = value;
			onUpdate(facts);
		};
		const machine = [
			this.cached('xcodeSelect', TTL.machine, force, async () => {
				const result = await this.run('xcodeSelect', ['-p'], { timeoutMs: 5000 });
				return result.code === 0 ? result.stdout.trim() : '';
			}).then(value => set('xcodeSelect', value || undefined)),
			this.cached('xcode', TTL.machine, force, async () => {
				const result = await this.run('xcodebuild', ['-version'], { timeoutMs: 20000 });
				return result.aborted ? undefined : parse.xcodebuildVersion(result.stdout) ?? { error: require('./exec').firstError(result) };
			}).then(value => set('xcode', value ?? { error: 'Canceled' })),
			this.cached('sdk', TTL.machine, force, async () => {
				const result = await this.run('xcodebuild', ['-showsdks', '-json'], { timeoutMs: 20000 });
				return result.code === 0 ? parse.simulatorSdk(result.stdout) ?? null : null;
			}).then(value => set('sdk', value ?? undefined)),
			this.cached('clt', TTL.clt, force, async () => {
				const result = await this.run('pkgutil', ['--pkg-info=com.apple.pkg.CLTools_Executables'], { timeoutMs: 10000 });
				return result.aborted || result.timedOut ? undefined : parse.pkgInfo(result.stdout) ?? null;
			}).then(value => set('clt', value)),
			this.cached('macos', TTL.macos, force, async () => {
				const result = await this.run('swVers', ['-productVersion'], { timeoutMs: 5000 });
				return result.code === 0 ? result.stdout.trim() : undefined;
			}).then(value => set('macos', value)),
			this.cached('runtimes', TTL.machine, force, async () => {
				const result = await this.run('xcrun', ['simctl', 'list', 'runtimes', '-j'], { timeoutMs: 30000 });
				return result.code === 0 ? parse.simulatorRuntimes(result.stdout) : undefined;
			}).then(value => set('runtimes', value ?? null)),
		];
		const project = this.project(input, force).then(async found => {
			set('relevant', found.relevant);
			const settings = this.buildSettings(found);
			const location = this.projectDerivedData(input, found, force);
			await Promise.all([
				this.deployment(found, settings).then(value => set('deployment', value)),
				this.derivedData(input, location, force, set),
				this.pods(found, force).then(value => set('pods', value)),
				this.packages(input, found, settings, location).then(value => set('packages', value)),
				this.git(input, force, set),
			]);
		});
		await Promise.all([...machine, project]);
		return stale() ? undefined : facts;
	}

	/** The workspace's containers and dependency manifests. */
	project(input, force) {
		return this.cached('project', TTL.project, force, async () => {
			const markers = await this.deps.findFiles('{**/project.pbxproj,**/contents.xcworkspacedata,**/Podfile,Package.swift}', 200);
			const containers = containersFrom(markers);
			const pbxprojs = markers.filter(file => file.endsWith('project.pbxproj'));
			const podfiles = markers.filter(file => path.basename(file) === 'Podfile').sort((a, b) => a.split(path.sep).length - b.split(path.sep).length);
			const packageSwift = markers.find(file => file === path.join(input.root, 'Package.swift'));
			const configured = input.configuredContainer ? path.resolve(input.root, input.configuredContainer) : undefined;
			const appleGemfile = !containers.length && !podfiles.length && !packageSwift && parse.gemfileIsApple(await this.read(path.join(input.root, 'Gemfile')));
			const relevant = containers.length > 0 || podfiles.length > 0 || !!packageSwift || appleGemfile;
			return { root: input.root, relevant, containers, container: primaryContainer(containers, configured), pbxprojs, podfile: podfiles[0], packageSwift };
		});
	}

	/** One grep over the projects for the deployment targets and remote package references. */
	async buildSettings(found) {
		if (!found.pbxprojs.length) return { text: '', remotePackages: false };
		const result = await this.run('grep', ['-Eho', 'IPHONEOS_DEPLOYMENT_TARGET = "?[0-9.]+|XCRemoteSwiftPackageReference', ...found.pbxprojs.slice(0, 20)], { timeoutMs: 10000 });
		return { text: result.stdout, remotePackages: /XCRemoteSwiftPackageReference/.test(result.stdout) };
	}

	async deployment(found, settings) {
		const [{ text }, podfile, packageSwift] = await Promise.all([settings, found.podfile && this.read(found.podfile), found.packageSwift && this.read(found.packageSwift)]);
		return parse.deploymentTargets({ buildSettings: text, podfile: podfile ?? '', packageSwift: packageSwift ?? '' });
	}

	/** Where DerivedData is and this project's folder in it: { location, project: { path, exists } | undefined }. */
	async projectDerivedData(input, found, force) {
		const prefs = await this.cached('ddPrefs', TTL.machine, force, async () => {
			const result = await this.run('defaults', ['read', 'com.apple.dt.Xcode', 'IDECustomDerivedDataLocation'], { timeoutMs: 5000 });
			return { custom: result.code === 0 ? result.stdout.trim() : '' };
		});
		const location = derived.location(prefs?.custom, found.container);
		const configured = input.configuredDerivedData ? path.resolve(input.root, input.configuredDerivedData) : undefined;
		const projectPath = derived.projectFolder(found.container, location, configured);
		return { root: input.root, location, project: projectPath ? { path: projectPath, exists: await this.exists(projectPath) } : undefined };
	}

	async derivedData(input, pending, force, set) {
		const { location, project } = await pending;
		const projectPath = project?.path;
		const data = { location, project: project && { ...project } };
		const publish = () => set('derivedData', { ...data, project: data.project && { ...data.project } });
		publish();
		const disk = this.run('df', ['-kP', location, input.root], { timeoutMs: 10000 }).then(result => {
			const rows = parse.diskFree(result.stdout);
			// df skips an argument that does not exist; the workspace's volume stands in for a DerivedData not made yet.
			const byOrder = rows.length === 2 ? rows : [undefined, rows[rows.length - 1]];
			set('disk', [{ label: 'DerivedData', path: location, row: byOrder[0] ?? rows[0] }, { label: 'the workspace', path: input.root, row: byOrder[1] }]);
		});
		const entries = this.cached('ddEntries', TTL.entries, force, () => this.entries(location)).then(list => {
			data.entries = list ?? [];
			const keep = data.project?.exists ? [path.basename(projectPath)] : [];
			data.old = { count: derived.olderThan(data.entries, input.olderThanDays, this.deps.now(), keep).length };
			publish();
		});
		const projectSize = data.project?.exists ? this.cached(`du:${projectPath}`, TTL.duProject, force, signal => this.size(projectPath, 120000, signal)).then(size => {
			data.project.size = size ?? null;
			publish();
		}) : undefined;
		const total = this.cached(`du:${location}`, TTL.duTotal, force, signal => this.size(location, 300000, signal)).then(size => {
			data.total = size ?? null;
			publish();
		});
		await Promise.all([disk, entries, projectSize, total]);
	}

	/** Top-level folders of DerivedData with the time they were last used: the later of the folder and its info.plist. */
	async entries(location) {
		let names;
		try {
			names = await this.deps.fs.readdir(location);
		} catch {
			return [];
		}
		const stat = async file => (await this.deps.fs.stat(file).catch(() => undefined))?.mtimeMs ?? 0;
		return Promise.all(names.filter(name => derived.PROJECT_FOLDER.test(name)).map(async name => {
			const folder = path.join(location, name);
			return { name, mtimeMs: Math.max(await stat(folder), await stat(path.join(folder, 'info.plist'))) };
		}));
	}

	async size(folder, timeoutMs, signal) {
		const result = await this.run('du', ['-sk', folder], { timeoutMs, signal });
		if (result.aborted) return undefined;
		// du reports what it could read; a permission error on one file still leaves a usable total.
		return parse.diskUsage(result.stdout).get(folder) ?? undefined;
	}

	async pods(found, force) {
		if (!found.podfile) return undefined;
		const dir = path.dirname(found.podfile);
		const [podfile, podfileLock, manifestLock, gemfile] = await Promise.all(['Podfile', 'Podfile.lock', 'Pods/Manifest.lock', 'Gemfile'].map(name => this.read(path.join(dir, name))));
		const bundler = parse.gemfileListsCocoapods(gemfile);
		const tool = await this.cached(`pod:${dir}:${bundler}`, TTL.pods, force, async () => {
			const result = bundler ? await this.run('bundle', ['exec', 'pod', '--version'], { cwd: dir, timeoutMs: 45000 }) : await this.run('pod', ['--version'], { cwd: dir, timeoutMs: 30000 });
			if (result.aborted) return undefined;
			const version = result.code === 0 ? /^\d+\.\d+\S*$/m.exec(result.stdout)?.[0] : undefined;
			return version ? { ok: true, version } : { ok: false, error: require('./exec').firstError(result) };
		});
		return { dir, bundler, podfileLock, manifestLock, podfileSha1: podfile === undefined ? undefined : crypto.createHash('sha1').update(podfile).digest('hex'), tool };
	}

	async packages(input, found, settings, pending) {
		if (found.container) {
			const resolvedPath = resolvedFileOf(found.container);
			const [text, { remotePackages }, { project }] = await Promise.all([this.read(resolvedPath), settings, pending]);
			if (text === undefined && !remotePackages) return undefined;
			const pins = text === undefined ? undefined : parse.packagePins(text);
			const checkoutDir = project?.exists && path.join(project.path, 'SourcePackages/checkouts');
			return { kind: 'xcode', container: found.container, resolvedPath, pins, checkouts: checkoutDir ? await this.deps.fs.readdir(checkoutDir).catch(() => undefined) : undefined };
		}
		if (found.packageSwift) {
			const resolvedPath = path.join(input.root, 'Package.resolved');
			const text = await this.read(resolvedPath);
			const manifest = await this.read(found.packageSwift);
			if (text === undefined && !/\.package\s*\(/.test(manifest ?? '')) return undefined;
			const checkouts = await this.deps.fs.readdir(path.join(input.root, '.build/checkouts')).catch(() => undefined);
			return { kind: 'swiftpm', resolvedPath, pins: text === undefined ? undefined : parse.packagePins(text), checkouts };
		}
		return undefined;
	}

	async git(input, force, set) {
		const rev = await this.run('git', ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--show-toplevel'], { cwd: input.root, timeoutMs: 10000 });
		const dirs = rev.code === 0 ? parse.gitDirs(rev.stdout) : undefined;
		if (!dirs) {
			set('git', undefined);
			return;
		}
		const gitattributes = await this.read(path.join(dirs.topLevel, '.gitattributes'));
		const lfsUsed = parse.usesLfs(gitattributes);
		const info = { dirs, lfsUsed };
		const lfs = lfsUsed ? this.cached(`lfs:${dirs.topLevel}`, TTL.lfs, force, async () => {
			const version = await this.run('git', ['lfs', 'version'], { cwd: dirs.topLevel, timeoutMs: 10000 });
			if (version.code !== 0) return { installed: false, pointers: [] };
			const files = await this.run('git', ['lfs', 'ls-files'], { cwd: dirs.topLevel, timeoutMs: 30000 });
			return { installed: true, pointers: files.code === 0 ? parse.lfsPointers(files.stdout) : [] };
		}).then(result => {
			info.lfsInstalled = result?.installed;
			info.pointers = result?.pointers ?? [];
		}) : Promise.resolve();
		const linked = dirs.linked ? this.worktree(input, dirs).then(value => set('worktree', value)) : Promise.resolve(set('worktree', { linked: false }));
		await Promise.all([lfs, linked]);
		set('git', info);
	}

	async worktree(input, dirs) {
		const list = await this.run('git', ['worktree', 'list', '--porcelain'], { cwd: dirs.topLevel, timeoutMs: 10000 });
		const main = worktree.mainCheckout(parse.worktrees(list.stdout));
		const options = { main, here: dirs.topLevel };
		const present = new Set();
		await Promise.all(worktree.pathsToCheck(input.worktreeSetup, options).map(async file => {
			if (await this.exists(file)) present.add(file);
		}));
		return { linked: true, main, here: dirs.topLevel, steps: main ? worktree.plan(input.worktreeSetup, { ...options, exists: file => present.has(file) }) : undefined };
	}
}

module.exports = { Probes, TOOLS, containersFrom, primaryContainer, resolvedFileOf };
