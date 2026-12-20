'use strict';
const path = require('node:path');
const { spawn } = require('node:child_process');
const { LineSplitter } = require('./exec');

const HELPER = path.join(__dirname, '..', 'metrics', 'iphone-metrics');
const validDevice = id => typeof id === 'string' && /^(?:[0-9a-f]{8}-[0-9a-f]{16}|[0-9a-f]{40})$/i.test(id);

// Keep the device identity in this process. Resuming a hidden view must not follow a reused PID.
function startMetrics({ target, onSample, onMissing, onError, onExit, helperPath = HELPER }) {
	let helper;
	let disposed = false;
	function dispose() {
		if (disposed) return;
		disposed = true;
		if (helper?.exitCode === null && helper.signalCode === null) helper.kill();
	}
	function finish(failed) {
		if (disposed) return;
		dispose();
		if (failed) onError();
		else onExit();
	}
	try {
		if (process.platform !== 'darwin' || !validDevice(target.device) || !Number.isInteger(target.pid)
			|| target.pid <= 1 || target.pid > 0x7fffffff || !path.isAbsolute(target.program) || !path.isAbsolute(helperPath)) {
			throw new Error('Invalid iPhone process.');
		}
		const lines = new LineSplitter(line => {
			if (disposed) return;
			try {
				const sample = JSON.parse(line);
				if (sample?.missing === true) return onMissing();
				if (typeof sample?.started !== 'string' || !/^\d{1,20}$/.test(sample.started)) return finish(true);
				if (target.started && target.started !== sample.started) return finish(false);
				target.started = sample.started;
				onSample({ ...sample, time: Date.now() });
			} catch {
				finish(true);
			}
		}, 2048);
		helper = spawn(helperPath, [], { stdio: ['pipe', 'pipe', 'ignore'], env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } });
		helper.once('error', () => finish(true));
		helper.once('close', code => finish(code !== 0));
		helper.stdin.on('error', () => finish(true));
		helper.stdout.on('error', () => finish(true));
		helper.stdout.on('data', chunk => lines.push(chunk));
		helper.stdin.end(JSON.stringify({ device: target.device, pid: target.pid, executable: path.basename(target.program), started: target.started }));
		helper.unref();
		helper.stdout.unref?.();
	} catch {
		queueMicrotask(() => finish(true));
	}
	return { dispose };
}

module.exports = { startMetrics, validDevice };
