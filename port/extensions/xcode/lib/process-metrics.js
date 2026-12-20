'use strict';
// The caller owns the lldb-dap session and passes its local simulator PID. One sampler lives until the PID exits.
const { spawn } = require('node:child_process');
const path = require('node:path');
const { LineSplitter } = require('./exec');

const HELPER = path.join(__dirname, '..', 'metrics', 'process-metrics');
const NO_NETWORK = { networkInBps: null, networkOutBps: null };

function counters(line) {
	const fields = line.split(' ');
	if (fields.length !== 14 || !fields.every(field => /^(?:-1|\d+)$/.test(field))) {
		return undefined;
	}
	const values = fields.map(field => field === '-1' ? null : Number(field));
	const [timeUs, cpuUs, footprintBytes, totalMemoryBytes, freeMemoryBytes, logicalCores, read, written, wakeups, energyNj, ...ticks] = values;
	if (timeUs === null || cpuUs === null || footprintBytes === null || values.some(value => value !== null && !Number.isFinite(value))) {
		return undefined;
	}
	return { timeUs, cpuUs, footprintBytes, totalMemoryBytes, freeMemoryBytes, logicalCores, read, written, wakeups, energyNj, ticks };
}

const delta = (a, b, interval) => interval > 0 && a != null && b != null && b >= a ? (b - a) / interval : null;

function sample(previous, current, network = NO_NETWORK) {
	const { footprintBytes, totalMemoryBytes, freeMemoryBytes, logicalCores, ticks } = current;
	const elapsedUs = previous ? current.timeUs - previous.timeUs : 0;
	const seconds = elapsedUs / 1e6;
	let systemCpuPercent = null;
	if (elapsedUs > 0 && !ticks.includes(null) && !previous.ticks.includes(null)) {
		// Mach returns four unsigned 32-bit tick counters, which can wrap independently.
		const [user, system, nice, idle] = ticks.map((value, index) => (value - previous.ticks[index]) >>> 0);
		const busy = user + system + nice;
		systemCpuPercent = delta(0, busy * 100, busy + idle);
	}
	const other = totalMemoryBytes !== null && freeMemoryBytes !== null ? totalMemoryBytes - freeMemoryBytes - footprintBytes : -1;
	return {
		time: Date.now(), footprintBytes, totalMemoryBytes, freeMemoryBytes, otherMemoryBytes: other < 0 ? null : other, logicalCores,
		cpuPercent: delta(previous?.cpuUs, current.cpuUs, elapsedUs / 100), systemCpuPercent,
		diskReadBps: delta(previous?.read, current.read, seconds),
		diskWriteBps: delta(previous?.written, current.written, seconds),
		wakeupsPerSec: delta(previous?.wakeups, current.wakeups, seconds),
		// nJ / µs is mW. Apple exposes no corresponding Energy Impact score here.
		powerMilliwatts: delta(previous?.energyNj || null, current.energyNj || null, elapsedUs),
		energyImpact: null,
		...network,
	};
}

class NetworkRates {
	constructor(pid) {
		this.pid = pid;
	}

	push(line, now) {
		if (line.startsWith('time,')) {
			this.supported = line === 'time,,bytes_in,bytes_out,';
			return;
		}
		const row = this.supported && /^\d{2}:\d{2}:\d{2}\.\d+,[^,]*\.(\d+),(\d+),(\d+),$/.exec(line);
		if (!row || Number(row[1]) !== this.pid) {
			return;
		}
		const previous = this.last;
		const incoming = Number(row[2]);
		const outgoing = Number(row[3]);
		if (!Number.isSafeInteger(incoming) || !Number.isSafeInteger(outgoing)) {
			return;
		}
		const seconds = previous && (now - previous.time) / 1000;
		this.last = { incoming, outgoing, time: now };
		this.rates = seconds >= 0.5 && seconds <= 2 ? {
			networkInBps: delta(previous.incoming, incoming, seconds),
			networkOutBps: delta(previous.outgoing, outgoing, seconds),
		} : NO_NETWORK;
	}

	values(now) {
		return this.supported && this.last && now - this.last.time < 2000 ? this.rates : NO_NETWORK;
	}
}

function readLines(stream, onLine, onError) {
	const lines = new LineSplitter(onLine, 512);
	stream.on('data', chunk => lines.push(chunk));
	stream.on('error', onError);
	stream.unref?.();
}

/** All rates are per second, CPU is 100% per core. Missing metrics and first-sample rates are null. */
function startMetrics({ pid, remote = false, helperPath = HELPER, network = true, onSample, onError, onExit }) {
	let stopped = false;
	let helper;
	let previous;
	let rates = network ? new NetworkRates(pid) : undefined;
	const dispose = () => {
		if (stopped) {
			return;
		}
		stopped = true;
		if (helper?.exitCode === null && helper.signalCode === null) {
			helper.kill();
		}
	};
	const finish = error => {
		if (!stopped) {
			dispose();
			if (error) {
				onError?.(error);
			} else {
				onExit?.();
			}
		}
	};
	const receive = line => {
		if (stopped) {
			return;
		}
		const current = counters(line);
		if (!current) {
			finish(new Error('Invalid process counters.'));
			return;
		}
		const value = sample(previous, current, rates?.values(performance.now()));
		previous = current;
		try {
			onSample(value);
		} catch (error) {
			finish(error);
		}
	};
	try {
		if (process.platform !== 'darwin' || remote || !Number.isInteger(pid) || pid <= 1 || pid > 0x7fffffff || !path.isAbsolute(helperPath)) {
			throw new Error('Process metrics require a local macOS process.');
		}
		const args = network ? [String(pid), '--network'] : [String(pid)];
		helper = spawn(helperPath, args, { stdio: ['ignore', 'pipe', network ? 'pipe' : 'ignore'], env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } });
		helper.once('error', finish);
		helper.once('close', code => finish(code === 0 ? undefined : new Error('The process counters are unavailable.')));
		helper.unref();
		readLines(helper.stdout, receive, finish);
		if (helper.stderr) {
			readLines(helper.stderr, row => rates?.push(row, performance.now()), () => { rates = undefined; });
		}
	} catch (error) {
		queueMicrotask(() => finish(error));
	}
	return { dispose };
}

module.exports = { startMetrics, counters, sample, NetworkRates };
