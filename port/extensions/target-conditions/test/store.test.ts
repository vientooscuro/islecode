import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const { SettingsStore } = require('../lib/store');

const recorded = (name: string) => readFileSync(join(import.meta.dir, 'fixtures', 'settings', `${name}.json`), 'utf8');

class Memento {
	values = new Map<string, unknown>();
	get(key: string) { return this.values.get(key); }
	async update(key: string, value: unknown) { this.values.set(key, JSON.parse(JSON.stringify(value))); }
}

function harness({ stamp = 'a', memento = new Memento(), fail = false } = {}) {
	const calls: string[][] = [];
	const state = { stamp };
	const store = new SettingsStore({
		run: async (file: string, args: string[]) => {
			calls.push([file, ...args]);
			await Bun.sleep(5);
			if (file === 'xcrun') return { code: 0, stdout: 'Apple Swift version 6.4.2 (swiftlang-6.4.2.1.9)', stderr: '' };
			if (fail) return { code: 65, stdout: '', stderr: '2026-12-20 12:00:00.000 xcodebuild[1:2] Writing error result bundle to /tmp/ResultBundle.xcresult\nxcodebuild: error: The project named "X" does not contain a scheme' };
			const configuration = args[args.indexOf('-configuration') + 1];
			const sdk = args.includes('-sdk') ? args[args.indexOf('-sdk') + 1] : 'iphoneos';
			return { code: 0, stdout: recorded(`${configuration}-${sdk}`), stderr: '' };
		},
		stamp: async () => state.stamp,
		memento,
	});
	return { store, calls, state, memento };
}

describe('settings cache', () => {
	test('one xcodebuild run per project, configuration and SDK while the stamp holds', async () => {
		const { store, calls } = harness();
		const first = await store.get('/p/App.xcodeproj', 'Debug', 'iphonesimulator');
		expect(first.targets.map((target: any) => target.name)).toEqual(['Alpha', 'JourneyAppTests', 'Beta']);
		expect(await store.get('/p/App.xcodeproj', 'Debug', 'iphonesimulator')).toBe(first);
		await store.get('/p/App.xcodeproj', 'Release', 'iphonesimulator');
		await store.get('/p/App.xcodeproj', 'Debug', 'iphoneos');
		expect(calls).toEqual([
			['xcodebuild', '-showBuildSettings', '-json', '-project', '/p/App.xcodeproj', '-alltargets', '-configuration', 'Debug', '-sdk', 'iphonesimulator'],
			['xcodebuild', '-showBuildSettings', '-json', '-project', '/p/App.xcodeproj', '-alltargets', '-configuration', 'Release', '-sdk', 'iphonesimulator'],
			['xcodebuild', '-showBuildSettings', '-json', '-project', '/p/App.xcodeproj', '-alltargets', '-configuration', 'Debug', '-sdk', 'iphoneos'],
		]);
	});

	test('a changed stamp (project.pbxproj or an xcconfig modified) runs it again; peek keeps the old entry meanwhile', async () => {
		const { store, calls, state } = harness();
		const old = await store.get('/p/App.xcodeproj', 'Debug', 'iphonesimulator');
		state.stamp = 'b';
		const pending = store.get('/p/App.xcodeproj', 'Debug', 'iphonesimulator');
		expect(store.peek('/p/App.xcodeproj', 'Debug', 'iphonesimulator')).toBe(old);
		const fresh = await pending;
		expect(fresh).not.toBe(old);
		expect(fresh.stamp).toBe('b');
		expect(calls.length).toBe(2);
	});

	test('concurrent requests share one run, and runs never overlap', async () => {
		const { store, calls } = harness();
		const [a, b] = await Promise.all([store.get('/p/App.xcodeproj', 'Debug', 'iphonesimulator'), store.get('/p/App.xcodeproj', 'Debug', 'iphonesimulator')]);
		expect(a).toBe(b);
		expect(calls.length).toBe(1);
		let running = 0;
		let most = 0;
		const overlap = new SettingsStore({
			run: async () => {
				most = Math.max(most, ++running);
				await Bun.sleep(5);
				running--;
				return { code: 0, stdout: recorded('Debug-iphoneos'), stderr: '' };
			},
			stamp: async () => 'a',
		});
		await Promise.all(['Debug', 'Release', 'Profile'].map(configuration => overlap.get('/p/App.xcodeproj', configuration, undefined)));
		expect(most).toBe(1);
	});

	test('entries survive a new window through workspace state, without a new run', async () => {
		const first = harness();
		await first.store.get('/p/App.xcodeproj', 'Debug', 'iphonesimulator');
		const second = harness({ memento: first.memento });
		const entry = await second.store.get('/p/App.xcodeproj', 'Debug', 'iphonesimulator');
		expect(entry.targets.find((target: any) => target.name === 'Alpha').swift).toContain('SIM_TOOLS');
		expect(second.calls).toEqual([]);
	});

	test('a failed run is an entry with its error: line, not kept across windows', async () => {
		const { store, memento } = harness({ fail: true });
		const entry = await store.get('/p/App.xcodeproj', 'Debug', 'iphoneos');
		expect(entry.error).toBe('xcodebuild -showBuildSettings failed: xcodebuild: error: The project named "X" does not contain a scheme');
		expect(entry.targets).toEqual([]);
		expect(Object.keys(memento.get('rscode.targetConditions.settings') as object)).toEqual([]);
	});

	test('clear forgets everything', async () => {
		const { store, calls } = harness();
		await store.get('/p/App.xcodeproj', 'Debug', 'iphoneos');
		store.clear();
		expect(store.peek('/p/App.xcodeproj', 'Debug', 'iphoneos')).toBeUndefined();
		await store.get('/p/App.xcodeproj', 'Debug', 'iphoneos');
		expect(calls.length).toBe(2);
	});

	test('the compiler version runs once per Xcode and is remembered', async () => {
		const { store, calls, memento } = harness();
		expect(await store.compiler('2720')).toBe('6.4.2');
		expect(await store.compiler('2720')).toBe('6.4.2');
		expect(calls).toEqual([['xcrun', 'swift', '--version']]);
		const next = harness({ memento });
		expect(await next.store.compiler('2720')).toBe('6.4.2');
		expect(next.calls).toEqual([]);
	});
});
