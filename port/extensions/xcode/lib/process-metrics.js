'use strict';
// Each local PID is pinned to its launch, even if the first sample is delayed.
const { execFile, spawn } = require('node:child_process');
const path = require('node:path');
const exec = require('node:util').promisify(execFile);
const { LineSplitter } = require('./exec');

// The checkout keeps build products out of port/extensions. A package carries
// its own signed helper alongside the extension.
const root = path.resolve(__dirname, '../../..');
const HELPER = path.basename(root) === 'port'
	? path.join(root, '../out-exthost/process-metrics')
	: path.join(__dirname, '../metrics/process-metrics');
const NO_NETWORK = { networkInBps: null, networkOutBps: null };
const validPid = pid => Number.isInteger(pid) && pid > 1 && pid <= 0x7fffffff;

async function identify({ pid, program }, signal, helperPath = HELPER) {
	if (process.platform !== 'darwin' || !validPid(pid)
		|| !path.isAbsolute(program) || program.includes('\0') || !path.isAbsolute(helperPath) || signal?.aborted) return;
	return new Promise(resolve => {
		execFile(helperPath, [String(pid), '--identify', program], {
			signal, timeout: 3000, maxBuffer: 64, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
		}, (error, data) => resolve(!error && /^[1-9]\d{0,19}\n$/.test(data) ? data.trim() : undefined));
	});
}

async function processes(pid, signal, helperPath) {
	if (process.platform !== 'darwin' || signal?.aborted || !path.isAbsolute(helperPath)) return [];
	const args = pid ? [String(pid), '--describe'] : ['--list'];
	let data;
	try {
		({ stdout: data } = await exec(helperPath, args, {
			signal, timeout: 3000, maxBuffer: pid ? 8192 : 4 * 1024 * 1024, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
		}));
	} catch {
		if (pid || signal?.aborted) return [];
		throw new Error('Could not list running processes.');
	}
	if (signal?.aborted || !data.endsWith('\0')) return [];
	const targets = [];
	for (const record of data.split('\0')) {
		const match = /^([1-9]\d{0,9}) ([1-9]\d{0,19}) (\/[^\0]+)$/.exec(record);
		if (!match || !validPid(+match[1]) || (pid && +match[1] !== pid)) continue;
		targets.push({ pid: +match[1], started: match[2], program: match[3], platform: 'macOS' });
	}
	return targets;
}

async function describe(pid, signal, helperPath = HELPER) {
	if (validPid(pid)) return (await processes(pid, signal, helperPath))[0];
}

function listProcesses(signal, helperPath = HELPER) {
	return processes(undefined, signal, helperPath);
}

function counters(line) {
	const fields = line.split(' ');
	if (![14, 17, 18].includes(fields.length) || !fields.every(field => /^(?:-1|\d+)$/.test(field))) {
		return undefined;
	}
	const values = fields.map(field => field === '-1' ? null : Number(field));
	const [timeUs, cpuUs, footprintBytes, totalMemoryBytes, freeMemoryBytes, logicalCores, read, written, wakeups, energyNj] = values;
	const ticks = values.slice(10, 14);
	const [idleWakeups = null, appNap = null, idlePrevention = null] = values.slice(14);
	if (timeUs === null || cpuUs === null || footprintBytes === null || values.some(value => value !== null && !Number.isFinite(value))) {
		return undefined;
	}
	if (appNap > 1 || idlePrevention > 1) return undefined;
	return { started: fields[17], timeUs, cpuUs, footprintBytes, totalMemoryBytes, freeMemoryBytes, logicalCores, read, written, wakeups, energyNj, ticks, idleWakeups, appNap, idlePrevention };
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
	const cpuPercent = delta(previous?.cpuUs, current.cpuUs, elapsedUs / 100);
	const idleWakeupsPerSec = delta(previous?.idleWakeups, current.idleWakeups, seconds);
	return {
		time: Date.now(), footprintBytes, totalMemoryBytes, freeMemoryBytes, otherMemoryBytes: other < 0 ? null : other, logicalCores,
		cpuPercent, systemCpuPercent,
		diskReadBps: delta(previous?.read, current.read, seconds),
		diskWriteBps: delta(previous?.written, current.written, seconds),
		wakeupsPerSec: delta(previous?.wakeups, current.wakeups, seconds),
		idleWakeupsPerSec, appNap: current.appNap, idlePrevention: current.idlePrevention,
		// Apple's top/power.c::powerscore_insert_cell adds 500 µs of CPU time for each platform idle wake.
		relativeImpact: cpuPercent === null || idleWakeupsPerSec === null ? null : cpuPercent + idleWakeupsPerSec * .05,
		// nJ / µs is mW. Neither the power reading nor top's estimate is Xcode's index.
		powerMilliwatts: delta(previous?.energyNj || null, current.energyNj || null, elapsedUs),
		energyImpact: null,
		...network,
	};
}

// searchActionsFind.ts::findInFilesCommand. The webview can request only these two source searches.
function energySearch(action) {
	let query;
	if (action === 'findTimers') {
		query = /\b(?:Timer|NSTimer|CADisplayLink|DispatchSourceTimer|makeTimerSource|CFRunLoopTimerCreate(?:WithHandler)?|dispatch_source_set_timer|DISPATCH_SOURCE_TYPE_TIMER|timer_create|setitimer|interval|interval_at|call_later|call_at|setTimeout|setInterval|scheduleAtFixedRate|scheduleWithFixedDelay|fixedRateTimer|NewTicker|NewTimer|AfterFunc|PeriodicTimer)\b/;
	} else if (action === 'findPolling') {
		query = /\b(?:sleep|sleep_for|sleep_until|usleep|nanosleep|sleepForTimeInterval|sleepUntilDate|poll|ppoll|pselect|mach_wait_until|dispatch_semaphore_wait|dispatch_group_wait|pthread_cond_timedwait|parkNanos|park_timeout|recv_timeout|wait_timeout|wait_for|delay|Sleep|Delay)\s*[(:]|\.wait\s*\(\s*timeout\s*[:=]/;
	} else return;
	return {
		query: query.source, isRegex: true, isCaseSensitive: true, matchWholeWord: false, triggerSearch: true,
		filesToInclude: '**/*.{swift,m,mm,h,c,cc,cpp,cxx,hpp,hxx,rs,kt,kts,java,py,pyw,go,cs,dart,js,jsx,ts,tsx,mjs,cjs,rb,php}', filesToExclude: '', showIncludesExcludes: true,
		onlyOpenEditors: false, useExcludeSettingsAndIgnoreFiles: true,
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
function startMetrics({ pid, target, remote = false, helperPath = HELPER, network = true, onSample, onError, onExit }) {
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
		// A hidden view closes its helper. Keep the original process identity across a resume.
		if (target && current.started) {
			if (target.started && target.started !== current.started) return finish();
			target.started = current.started;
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
		if (process.platform !== 'darwin' || remote || !validPid(pid) || !path.isAbsolute(helperPath)) {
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

module.exports = { startMetrics, identify, describe, listProcesses, validPid, counters, sample, NetworkRates, energySearch };
