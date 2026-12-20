'use strict';

const { execFile } = require('node:child_process');
const { WEIGHTS } = require('./preferred-symbol');
const { join } = require('node:path');

const executable = join(__dirname, '../host/symbols');

function render(names, signal) {
	return new Promise(resolve => {
		const child = execFile(executable, [], { signal, timeout: 4000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' }, (error, stdout) => {
			if (error) return resolve([]);
			try { resolve(JSON.parse(stdout)); } catch { resolve([]); }
		});
		child.stdin.on('error', () => {});
		child.stdin.end(JSON.stringify(names));
	});
}

// Only a packaged, fixed helper reads system symbols. Never try a tool from the workspace or from PATH.
function createSymbolLoader(isTrusted, run = render) {
	let active;
	let disposed = false;
	const trusted = () => !disposed && isTrusted() === true;
	function dispose() {
		disposed = true;
		active?.controller.abort();
		active = undefined;
	}
	async function load(request) {
		if (!trusted() || process.platform !== 'darwin') return [];
		const names = Array.from(new Set((request ?? []).slice(0, 48).filter(key => {
			if (typeof key !== 'string' || key.length > 140) return false;
			const [name, weight, extra] = key.split('@');
			return extra === undefined && (weight === undefined || WEIGHTS.includes(weight)) && /^[a-zA-Z0-9._-]{1,128}$/.test(name);
		})));
		if (!names.length) return [];
		const key = JSON.stringify(names);
		if (active?.key === key) return active.result;
		active?.controller.abort();
		const controller = new AbortController();
		const result = Promise.resolve().then(async () => {
			if (!trusted() || controller.signal.aborted) return [];
			const entries = await run(names, controller.signal);
			if (!trusted() || controller.signal.aborted || !Array.isArray(entries)) return [];
			return entries.slice(0, 48).filter(item => names.includes(item?.name) && item.width > 0 && item.width <= 100 &&
				item.height > 0 && item.height <= 100 && typeof item.png === 'string' && item.png.length <= 32768 && /^iVBORw0KGgo[A-Za-z0-9+/=]+$/.test(item.png));
		}).catch(() => []);
		active = { key, controller, result };
		return result;
	}
	return { load, dispose };
}

module.exports = { createSymbolLoader };
