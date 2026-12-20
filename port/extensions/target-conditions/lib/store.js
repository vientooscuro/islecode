'use strict';
// Build settings per project, configuration and SDK. `xcodebuild -showBuildSettings` takes seconds, so it runs in a
// child, one at a time, only when the project or an xcconfig changed since the entry was made (their modification
// times are the entry's stamp), and its targets are kept in workspace state across windows. Nothing here runs per
// keystroke: the editor reads `peek`, which never waits.
const { parseShowBuildSettings, showBuildSettingsArgs, parseSwiftVersion } = require('./settings');

const STATE_KEY = 'rscode.targetConditions.settings';
const MAX_ENTRIES = 24;
const TIMEOUT_MS = 120000;

const keyOf = (project, configuration, sdk) => `${project}\n${configuration}\n${sdk ?? ''}`;

class SettingsStore {
	/**
	 * `run(file, args)` resolves { code, stdout, stderr }; `stamp(project)` resolves the text that changes when the
	 * project or one of its xcconfig files does; `memento` is workspace state.
	 */
	constructor({ run, stamp, memento, xcodebuild = 'xcodebuild', xcrun = 'xcrun' }) {
		this.run = run;
		this.stamp = stamp;
		this.memento = memento;
		this.xcodebuild = xcodebuild;
		this.xcrun = xcrun;
		this.entries = new Map(Object.entries(memento?.get(STATE_KEY) ?? {}));
		this.pending = new Map();
		this.queue = Promise.resolve();
		this.compilers = new Map();
		this.runs = 0;
	}

	/** The last targets loaded for the key, current or not, without waiting: { targets, stamp, error } or undefined. */
	peek(project, configuration, sdk) {
		return this.entries.get(keyOf(project, configuration, sdk));
	}

	/** Current targets for the key, loading them when the stamp changed. Concurrent calls share one run. */
	async get(project, configuration, sdk) {
		const key = keyOf(project, configuration, sdk);
		const stamp = await this.stamp(project);
		const entry = this.entries.get(key);
		if (entry && entry.stamp === stamp) return entry;
		const running = this.pending.get(key);
		if (running && running.stamp === stamp) return running.promise;
		const promise = this.enqueue(() => this.load(project, configuration, sdk, stamp)).then(loaded => {
			if (this.pending.get(key)?.promise === promise) this.pending.delete(key);
			this.entries.delete(key);
			this.entries.set(key, loaded);
			while (this.entries.size > MAX_ENTRIES) this.entries.delete(this.entries.keys().next().value);
			this.save();
			return loaded;
		});
		this.pending.set(key, { stamp, promise });
		return promise;
	}

	enqueue(task) {
		const result = this.queue.then(task, task);
		this.queue = result.catch(() => undefined);
		return result;
	}

	async load(project, configuration, sdk, stamp) {
		this.runs++;
		const result = await this.run(this.xcodebuild, showBuildSettingsArgs(project, configuration, sdk), { timeoutMs: TIMEOUT_MS });
		if (result.code !== 0) {
			const reason = result.timedOut ? 'timed out' : `${result.stderr || result.stdout}`.split('\n').map(line => line.trim()).find(line => /\berror:/i.test(line)) ?? `exit code ${result.code}`;
			return { stamp, targets: [], error: `xcodebuild -showBuildSettings failed: ${reason}` };
		}
		try {
			return { stamp, targets: parseShowBuildSettings(result.stdout) };
		} catch (error) {
			return { stamp, targets: [], error: error.message };
		}
	}

	save() {
		if (!this.memento) return;
		const kept = {};
		for (const [key, entry] of this.entries) if (!entry.error) kept[key] = entry;
		this.memento.update(STATE_KEY, kept);
	}

	/** Forgets every entry, so that the next `get` runs xcodebuild again. */
	clear() {
		this.entries.clear();
		this.pending.clear();
		this.compilers.clear();
		this.save();
	}

	/** The Swift compiler version of the Xcode that made the settings ('6.4.2'), one `swift --version` per Xcode. */
	compiler(xcodeVersion) {
		const key = xcodeVersion || 'default';
		let found = this.compilers.get(key);
		if (!found) {
			const stored = this.memento?.get(`${STATE_KEY}.compiler.${key}`);
			// Not queued behind xcodebuild: it takes a fraction of a second and the first decorations wait for it.
			found = stored ? Promise.resolve(stored) : (async () => {
				const result = await this.run(this.xcrun, ['swift', '--version'], { timeoutMs: 30000 });
				const parsed = result.code === 0 ? parseSwiftVersion(`${result.stdout}\n${result.stderr}`) : undefined;
				if (parsed && xcodeVersion) this.memento?.update(`${STATE_KEY}.compiler.${key}`, parsed);
				return parsed;
			})();
			this.compilers.set(key, found);
		}
		return found;
	}
}

module.exports = { SettingsStore, keyOf };
