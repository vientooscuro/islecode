import { expect, test } from 'bun:test';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const { PreviewSession } = require('../lib/session');
const { InspectSession } = require('../lib/inspect-session');
const { encode, KIND_JSON } = require('../lib/protocol');
const { cacheKey } = require('../lib/kit-build');
const { parseLaunch, installApp } = require('../../xcode/lib/simctl');

const selection = { container: { kind: 'project', path: '/w/A.xcodeproj' }, scheme: 'A', configuration: 'Debug', destination: { id: 'iossimulator-U', type: 'iOSSimulator' } };
const settings = { PRODUCT_TYPE: 'com.apple.product-type.application', TARGET_BUILD_DIR: '/b', FULL_PRODUCT_NAME: 'A.app', EXECUTABLE_NAME: 'A', PRODUCT_BUNDLE_IDENTIFIER: 'a.b', CONFIGURATION: 'Debug', PLATFORM_NAME: 'iphonesimulator' };
const json = (message: any) => encode(KIND_JSON, message);

async function fixture(Session = PreviewSession) {
	const storageDir = mkdtempSync(join(tmpdir(), 'rsp-test-'));
	const kitDir = join(storageDir, 'kit');
	const cached = join(kitDir, await cacheKey({ files: [], xcodeBuild: 'fake', sdkVersion: 'fake' }));
	mkdirSync(cached, { recursive: true });
	writeFileSync(join(cached, 'RSPreviewKit.dylib'), '');
	const product = join(storageDir, 'A.app');
	mkdirSync(join(product, 'PlugIns'), { recursive: true });
	writeFileSync(join(product, 'Info.plist'), 'a.b');
	writeFileSync(join(product, 'A'), 'executable');
	const calls: string[][] = [];
	const runner = {
		log() {},
		stream: async () => { calls.push(['build']); return { code: 0 }; },
		capture: async (_: string, args: string[], options: any) => {
			if (args.includes('-showBuildSettings')) return { code: 0, stdout: JSON.stringify([{ buildSettings: { ...settings, TARGET_BUILD_DIR: storageDir } }]) };
			if (_ === '/usr/bin/plutil') {
				writeFileSync(args.at(-1)!, args[args.indexOf('-string') + 1]);
				return { code: 0 };
			}
			if (args[0] !== 'simctl') return { code: 0, stdout: 'fake' };
			calls.push(args);
			if (args[1] === 'launch') {
				await fake.launch(options.env);
				return { code: 0, stdout: `${args.at(-1)}: 42` };
			}
			return { code: 0, stdout: '' };
		},
	};
	const api = { selection: async (): Promise<any> => selection, runner: () => runner, isDebuggingSimulator: () => false, parseLaunch, installSimulatorApp: installApp };
	const session = new Session({ api, storageDir, kitDir });
	const fake = {
		api, calls, session, product, runner,
		launch: async (env: any) => {
			const host = connect(env.SIMCTL_CHILD_RSPREVIEW_SOCKET);
			host.on('error', () => {});
			const connected = once(session.channel, 'connected');
			const messages = [json({ type: 'hello', pid: 42, token: env.SIMCTL_CHILD_RSPREVIEW_TOKEN })];
			if (env.SIMCTL_CHILD_RSPREVIEW_MODE === 'host') messages.push(json({ type: 'catalog', previews: [{ id: 'one' }] }));
			host.write(Buffer.concat(messages));
			await connected;
		},
		async close() {
			await session.stop();
			rmSync(storageDir, { recursive: true, force: true });
		},
	};
	return fake;
}

test('start does not miss a catalog delivered before simctl returns, refresh shows once and preserves F5', async () => {
	const { api, calls, session, close } = await fixture();
	const shown: string[] = [];
	session.on('catalog', () => session.show({ id: 'one' }));
	const show = session.show.bind(session);
	session.show = (item: any) => { shown.push(item.id); show(item); };
	try {
		const started = session.start();
		const refresh = session.refresh();
		await Promise.race([Promise.all([started, refresh]), Bun.sleep(500).then(() => { throw new Error('lost early catalog'); })]);
		expect(calls.filter(args => args[0] === 'build')).toHaveLength(2);
		expect(calls.filter(args => args[1] === 'boot').every(args => args[2] === 'U')).toBe(true);
		expect(shown).toEqual(['one', 'one']);
		api.isDebuggingSimulator = () => true;
		await session.refresh();
		expect(calls.filter(args => args[1] === 'install')).toHaveLength(2);
	} finally {
		await close();
	}
	expect(calls.some(args => ['terminate', 'shutdown'].includes(args[1]))).toBe(false);
	expect(existsSync(session.workDir)).toBe(false);
});

test('a cancelled picker cannot leave a refresh running and a pending picker does not hold stop open', async () => {
	const { api, session, close, calls } = await fixture();
	try {
		api.selection = async () => undefined;
		await expect(session.start()).rejects.toThrow('Choose');
		await session.refresh();
		expect(calls).toEqual([]);
		expect(session.workDir).toBeUndefined();
	} finally {
		await close();
	}
	const next = await fixture();
	try {
		const selecting = Promise.withResolvers<void>();
		next.api.selection = () => { selecting.resolve(); return new Promise(() => {}); };
		const started = next.session.start().catch(() => {});
		await selecting.promise;
		await Promise.race([Promise.all([started, next.session.stop()]), Bun.sleep(500).then(() => { throw new Error('picker held stop open'); })]);
		expect(next.calls).toEqual([]);
	} finally {
		await next.close();
	}
});

test('closing while waiting for the host interrupts startup and shuts down only our simulator', async () => {
	const fake = await fixture();
	const launching = Promise.withResolvers<void>();
	fake.launch = async () => launching.resolve();
	try {
		const started = fake.session.start().catch(() => {});
		await launching.promise;
		await Promise.race([Promise.all([started, fake.session.stop()]), Bun.sleep(500).then(() => { throw new Error('host held stop open'); })]);
		expect(fake.calls.at(-1)).toEqual(['simctl', 'shutdown', 'U']);
		expect(fake.calls.some(args => args[1] === 'terminate')).toBe(false);
	} finally {
		await fake.close();
	}
});

test('inspect does not install a crash handler or stop the app and rejects a pending dump on close', async () => {
	const fake = await fixture(InspectSession);
	const launch = fake.launch;
	let environment;
	fake.launch = async env => { environment = env; await launch(env); };
	try {
		await fake.session.start();
		expect(environment).not.toHaveProperty('SIMCTL_CHILD_RSPREVIEW_CRASH');
		const dump = fake.session.dump('/tmp/rsh-test');
		const stopped = fake.session.stop({ terminate: false });
		await expect(Promise.race([dump, Bun.sleep(500)])).rejects.toThrow();
		await stopped;
		expect(fake.calls.some(args => ['shutdown', 'terminate'].includes(args[1]))).toBe(false);
	} finally {
		await fake.close();
	}
});

test('the host must be the process launched by simctl', async () => {
	const fake = await fixture();
	fake.api.parseLaunch = () => ({ bundleId: 'a.b', pid: 99 });
	let catalog = false;
	fake.session.on('catalog', () => { catalog = true; });
	try {
		await expect(fake.session.start()).rejects.toThrow('did not match');
		expect(catalog).toBe(false);
		expect(fake.session.channel).toBeUndefined();
	} finally {
		await fake.close();
	}
});

test('recovering from a crash restores the last selection and discards a late diagnosis', async () => {
	const { session, close } = await fixture();
	const diagnosis = Promise.withResolvers<object>();
	session.diagnose = () => diagnosis.promise;
	let crashed = false;
	session.on('crashed', () => { crashed = true; });
	try {
		await session.start();
		session.show({ id: 'one' });
		const lost = once(session, 'lost');
		session.channel.connection.destroy();
		await lost;
		expect(session.state).toBe('crashed');
		await session.refresh();
		expect(session.state).toBe('ready');
		expect(session.lastShow).toEqual({ id: 'one' });
		diagnosis.resolve({ message: 'Old crash' });
		await Bun.sleep(0);
		expect(crashed).toBe(false);
	} finally {
		await close();
	}
});

test('the preview uses its own application id and only uninstalls that private copy', async () => {
	const { session, calls, close, product } = await fixture();
	try {
		await session.start();
		const id = calls.find(args => args[1] === 'launch')!.at(-1);
		expect(id).toMatch(/^dev\.rscode\.preview\.[a-f0-9-]+$/);
		expect(calls.find(args => args[1] === 'install')!.at(-1)).not.toBe(product);
		expect(readFileSync(join(product, 'Info.plist'), 'utf8')).toBe('a.b');
		await session.stop();
		expect(calls.filter(args => args[1] === 'uninstall')).toEqual([['simctl', 'uninstall', 'U', id]]);
	} finally {
		await close();
	}
});

test('a linked Info.plist never gets rewritten during preview staging', async () => {
	const { session, calls, close, product } = await fixture();
	try {
		const plist = join(product, 'Info.plist');
		rmSync(plist);
		symlinkSync(join(product, 'A'), plist);
		await expect(session.start()).rejects.toThrow('Info.plist');
		expect(readFileSync(join(product, 'A'), 'utf8')).toBe('executable');
		expect(calls.some(args => args[1] === 'install')).toBe(false);
	} finally {
		await close();
	}
});
