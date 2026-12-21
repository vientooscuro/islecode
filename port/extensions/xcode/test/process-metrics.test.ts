import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
const { startMetrics, identify, describe, listProcesses, counters, sample, NetworkRates, energySearch } = require('../lib/process-metrics');

test('rates use the elapsed time and count 100% for each fully occupied logical CPU', () => {
	const first = counters('1000000 20000 100 1000 250 4 200 0 3 1000 90 20 0 40');
	const second = counters('3000000 3020000 150 1000 275 4 700 600 8 4001000 100 25 5 100');
	expect(sample(undefined, first)).toMatchObject({
		cpuPercent: null, systemCpuPercent: null, diskReadBps: null, diskWriteBps: null, wakeupsPerSec: null,
		footprintBytes: 100, otherMemoryBytes: 650, totalMemoryBytes: 1000, freeMemoryBytes: 250, logicalCores: 4,
		powerMilliwatts: null, energyImpact: null, networkInBps: null, networkOutBps: null,
	});
	expect(sample(first, second)).toMatchObject({
		cpuPercent: 150, systemCpuPercent: 25, diskReadBps: 250, diskWriteBps: 300, wakeupsPerSec: 2.5,
		powerMilliwatts: 2, energyImpact: null, otherMemoryBytes: 575,
	});
});

test('missing and reset counters stay unavailable and host CPU ticks can wrap', () => {
	const first = counters('1000000 100 123 1000 500 4 500 100 20 0 4294967294 0 0 4');
	const second = counters('2000000 100 123 1000 -1 4 499 100 20 0 2 0 0 8');
	expect(sample(first, second)).toMatchObject({
		cpuPercent: 0, systemCpuPercent: 50, otherMemoryBytes: null, freeMemoryBytes: null,
		diskReadBps: null, diskWriteBps: 0, wakeupsPerSec: 0, powerMilliwatts: null,
	});
	expect(sample(second, second).cpuPercent).toBeNull();
	expect(counters('1000000 100 -1')).toBeUndefined();
	expect(counters('1000000 100 NaN 1000 -1 4 499 100 20 0 2 0 0 8')).toBeUndefined();
});

test('relative impact uses Apple top idle wakes separately from interrupts and measured power', () => {
	const initial = counters('1000000 100 123 1000 500 4 500 100 20 1000 2 0 0 4 7 0 1');
	const busy = counters('3000000 500100 123 1000 500 4 500 100 110 0 3 0 0 7 17 1 0');
	const quiet = counters('4000000 500100 123 1000 500 4 500 100 110 -1 4 0 0 8 17 -1 -1');
	expect(sample(undefined, initial)).toMatchObject({ relativeImpact: null, idleWakeupsPerSec: null, appNap: 0, idlePrevention: 1 });
	expect(sample(initial, busy)).toMatchObject({
		cpuPercent: 25, idleWakeupsPerSec: 5, wakeupsPerSec: 45, relativeImpact: 25.25,
		appNap: 1, idlePrevention: 0, energyImpact: null, powerMilliwatts: null, systemCpuPercent: 25,
	});
	expect(sample(busy, quiet)).toMatchObject({ relativeImpact: 0, idleWakeupsPerSec: 0, appNap: null, idlePrevention: null });
	for (const prior of [{ ...busy, idleWakeups: 20 }, { ...busy, idleWakeups: null }, { ...busy, cpuUs: 600000 }, quiet]) {
		expect(sample(prior, quiet).relativeImpact).toBeNull();
	}
	expect(counters('4000000 500100 123 1000 500 4 500 100 110 -1 4 0 0 8 17 2 0')).toBeUndefined();
});

test('energy searches find timer and polling candidates in workspace sources only', () => {
	const timers = energySearch('findTimers');
	const polling = energySearch('findPolling');
	for (const search of [timers, polling]) {
		expect(search).toMatchObject({ isRegex: true, triggerSearch: true, onlyOpenEditors: false, useExcludeSettingsAndIgnoreFiles: true });
		for (const ext of ['swift', 'cpp', 'rs', 'kt', 'java', 'py']) expect(search.filesToInclude).toContain(ext);
		expect(search).not.toHaveProperty('replace');
	}
	const timer = new RegExp(timers.query);
	const poll = new RegExp(polling.query);
	for (const source of ['Timer.scheduledTimer(withTimeInterval:', '[NSTimer timerWithTimeInterval:', 'DispatchSource.makeTimerSource()', 'dispatch_source_set_timer(t,', 'CADisplayLink(target:']) {
		expect(timer.test(source)).toBe(true);
		expect(poll.test(source)).toBe(false);
	}
	for (const source of ['try await Task.sleep(for: .seconds(1))', '[NSThread sleepForTimeInterval:2]', 'poll(&fds, n, 10)', 'semaphore.wait(timeout: .now())', 'usleep(100)']) {
		expect(poll.test(source)).toBe(true);
		expect(timer.test(source)).toBe(false);
	}
	expect(poll.test('func asleep() { return }')).toBe(false);
	expect(timer.test('let myTimer = nil')).toBe(false);
	for (const call of ['tokio::time::interval(period)', 'worker.scheduleAtFixedRate(task, 1, 1, SECONDS)', 'fixedRateTimer()', 'loop.call_later(1, job)']) {
		expect(timer.test(call)).toBe(true);
	}
	for (const call of ['std::this_thread::sleep_for(1s)', 'std::thread::sleep(d)', 'delay(500)', 'Thread.sleep(30)', 'event.wait(timeout=2)']) {
		expect(poll.test(call)).toBe(true);
	}
	expect(energySearch('arbitrary')).toBeUndefined();
});

test('network samples use only the requested PID and expire when there is no more data', () => {
	const rates = new NetworkRates(42);
	rates.push('time,,bytes_in,bytes_out,', 0);
	rates.push('09:00:00.000001,Demo.42,500,100,', 0);
	expect(rates.values(1)).toMatchObject({ networkInBps: null, networkOutBps: null });
	rates.push('09:00:00.500001,Other.142,800,200,', 500);
	rates.push('09:00:01.000001,Demo.42,1500,200,', 1000);
	expect(rates.values(1500)).toEqual({ networkInBps: 1000, networkOutBps: 100 });
	expect(rates.values(4500)).toMatchObject({ networkInBps: null, networkOutBps: null });
	rates.push('09:00:05.000001,Demo.42,40,50,', 5000);
	expect(rates.values(5001)).toMatchObject({ networkInBps: null, networkOutBps: null });
});

test('remote and invalid PIDs cannot start a local monitor', async () => {
	for (const spec of [{ pid: 0 }, { pid: -1 }, { pid: 1 }, { pid: '42' }, { pid: 2.5 }, { pid: 42, remote: true }]) {
		const failure = Promise.withResolvers<Error>();
		const disposable = startMetrics({ ...spec, onSample: failure.reject, onError: failure.resolve });
		expect(await failure.promise).toBeInstanceOf(Error);
		disposable.dispose();
		disposable.dispose();
	}
});

test('a missing helper reports one error and never starts network collection', async () => {
	const failure = Promise.withResolvers<Error>();
	let count = 0;
	const disposable = startMetrics({
		pid: process.pid, helperPath: import.meta.dir + '/missing-metrics-helper',
		onSample: failure.reject, onExit: failure.reject,
		onError: (error: Error) => { count++; failure.resolve(error); },
	});
	expect(await failure.promise).toBeInstanceOf(Error);
	await Bun.sleep(5);
	expect(count).toBe(1);
	disposable.dispose();
});

const helperPath = process.env.RSCODE_TEST_METRICS_HELPER;
test.skipIf(!helperPath || process.platform !== 'darwin')('a local CLI selection and a DAP PID resolve to the same live executable and launch', async () => {
	const child = spawn('/bin/sleep', ['30'], { stdio: 'ignore', argv0: 'not the executable' });
	const closed = once(child, 'close');
	try {
		const target = await describe(child.pid, undefined, helperPath);
		expect(target).toEqual({
			pid: child.pid, program: expect.stringMatching(/\/sleep$/), platform: 'macOS', started: expect.stringMatching(/^[1-9]\d+$/),
		});
		expect(await identify({ pid: child.pid, program: '/bin/sleep' }, undefined, helperPath)).toBe(target.started);
		const all = await listProcesses(undefined, helperPath);
		expect(all.find((item: any) => item.pid === child.pid)).toEqual(target);
		expect(await describe(child.pid, AbortSignal.abort(), helperPath)).toBeUndefined();
		expect(await describe(String(child.pid), undefined, helperPath)).toBeUndefined();
	} finally {
		child.kill();
		await closed;
	}
	expect(await describe(child.pid, undefined, helperPath)).toBeUndefined();
});

test.skipIf(!helperPath || process.platform !== 'darwin')('a Mac PID must match the selected executable before the view is first opened', async () => {
	const processInfo = { pid: process.pid, program: process.execPath };
	const started = await identify(processInfo, undefined, helperPath);
	expect(started).toMatch(/^[1-9]\d+$/);
	expect(await identify({ ...processInfo, program: '/usr/bin/true' }, undefined, helperPath)).toBeUndefined();
	expect(await identify(processInfo, undefined, helperPath)).toEqual(started);
});
test.skipIf(!helperPath || process.platform !== 'darwin')('the macOS sampler follows only its child fixture through run, pause and exit', async () => {
	const child = spawn(process.execPath, ['-e', 'setInterval(() => { const end = performance.now() + 30; while (performance.now() < end) {} }, 100)'], { stdio: 'ignore' });
	const finished = Promise.withResolvers<void>();
	const samples: any[] = [];
	const monitor = startMetrics({
		pid: child.pid, helperPath, onError: finished.reject, onExit: finished.resolve,
		onSample: (value: any) => {
			samples.push(value);
			if (samples.length === 2) child.kill('SIGSTOP');
			if (samples.length === 4) {
				child.kill('SIGCONT');
				child.kill('SIGTERM');
			}
		},
	});
	try {
		await finished.promise;
		expect(samples.length).toBeGreaterThanOrEqual(4);
		expect(samples[0].cpuPercent).toBeNull();
		expect(samples[1].cpuPercent).toBeGreaterThan(1);
		expect(samples[1].cpuPercent).toBeLessThan(110);
		expect(samples[1].relativeImpact).toBeGreaterThanOrEqual(samples[1].cpuPercent);
		expect(samples[1].idleWakeupsPerSec).toBeGreaterThanOrEqual(0);
		expect([0, 1]).toContain(samples[1].appNap);
		expect([null, 0, 1]).toContain(samples[1].idlePrevention);
		expect(samples[1].systemCpuPercent).toBeWithin(0, 101);
		expect(samples[1].footprintBytes).toBeGreaterThan(0);
		expect(samples[1].logicalCores).toBeGreaterThan(0);
		expect(samples[1].totalMemoryBytes).toBeGreaterThan(samples[1].freeMemoryBytes);
		expect(samples[3].cpuPercent).toBeLessThan(2);
		expect(samples[3].footprintBytes).toBeGreaterThan(0);
	} finally {
		monitor.dispose();
		child.kill('SIGKILL');
	}
}, 10000);

test.skipIf(!helperPath || process.platform !== 'darwin')('resuming cannot associate the selected Mac app with a replacement PID', async () => {
	const target = { started: '1' };
	const finished = Promise.withResolvers<void>();
	const monitor = startMetrics({
		helperPath, target, pid: process.pid, network: false, onError: finished.reject,
		onExit: finished.resolve, onSample: () => finished.reject(new Error('Unexpected sample from another process.')),
	});
	try {
		await finished.promise;
		expect(target.started).toBe('1');
	} finally {
		monitor.dispose();
	}
}, 3000);
