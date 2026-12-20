'use strict';
// The native side every inspector editor shares, made on first use: the helper (built with Xcode, one process) and
// the compile cache, both under the extension's global storage.
const path = require('node:path');
const { capture } = require('./exec');
const { ensureHelper } = require('./helper-build');
const { HelperClient } = require('./helper');
const { CompileCache } = require('./compile-cache');

class NativeServices {
	constructor({ extensionPath, storagePath, cacheLimitBytes = () => 2 * 1024 * 1024 * 1024, run = capture }) {
		this.extensionPath = extensionPath;
		this.storagePath = storagePath;
		this.run = run;
		this.binary = undefined;
		this.buildListeners = new Set();
		this.client = new HelperClient({ command: async () => [await this.helperBinary()] });
		this.cache = new CompileCache({
			dir: path.join(storagePath, 'compiled'),
			run,
			hash: (file, signal) => this.client.request('hash', { path: file }, { signal }).then(result => result.hash),
			maxBytes: cacheLimitBytes(),
		});
		this.cacheLimitBytes = cacheLimitBytes;
	}

	/** The helper's path, built once; while it builds, every caller waiting is told so through its onBuild. */
	helperBinary() {
		this.binary ??= ensureHelper({
			helperDir: path.join(this.extensionPath, 'helper'),
			storageDir: this.storagePath,
			run: this.run,
			onBuild: () => this.buildListeners.forEach(listener => listener()),
		}).catch(error => {
			this.binary = undefined;
			throw error;
		});
		return this.binary;
	}

	async withBuildNotice(onBuild, task) {
		if (onBuild) this.buildListeners.add(onBuild);
		try {
			return await task();
		} finally {
			if (onBuild) this.buildListeners.delete(onBuild);
		}
	}

	request(method, params, { signal, onProgress, onBuild } = {}) {
		return this.withBuildNotice(onBuild, () => this.client.request(method, params, { signal, onProgress }));
	}

	compiled(report, { signal, onCompile, onBuild } = {}) {
		this.cache.maxBytes = this.cacheLimitBytes();
		return this.withBuildNotice(onBuild, () => this.cache.compiled(report, { signal, onCompile }));
	}

	clearCache() {
		return this.cache.clear();
	}

	dispose() {
		this.client.dispose();
	}
}

module.exports = { NativeServices };
