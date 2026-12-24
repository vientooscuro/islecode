import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { userInfo } from 'node:os';
import { readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { workCopy } from './helpers';
import { reset, state, vscode } from './vscode-mock';

mock.module('vscode', () => vscode);
const commands = { ...vscode.commands };
const exec = require('../lib/exec');
const capture = exec.capture;
const picks: any[] = [];
const saved = new Map<string, any>();
let work: ReturnType<typeof workCopy>, env: any;
let choose: (payload: any) => any;

beforeEach(() => {
	reset();
	saved.clear();
	picks.length = 0;
	work = workCopy({ plain: true });
	state.folders = [work.dir];
	const container = { kind: 'project', path: work.xcodeproj, name: 'GroupsApp' };
	env = {
		context: {
			extensionUri: vscode.Uri.file('/extension'),
			workspaceState: { get: (key: string) => saved.get(key), update: async (key: string, value: any) => void saved.set(key, value) },
		},
		root: work.dir, containers: [container], container, running: new Set(), output: { appendLine() {} },
		destinationChanged: { fire: mock(() => {}) },
	};
	choose = () => null;
	vscode.commands.executeCommand = async (id, ...args) => {
		if (id === '_islecode.xcode.pick') {
			picks.push(args[0]);
			return choose(args[0]);
		}
		return commands.executeCommand(id, ...args);
	};
});

afterEach(() => {
	for (const panel of state.panels) for (const dispose of panel.disposeHandlers) dispose();
	Object.assign(vscode.commands, commands);
	exec.capture = capture;
	rmSync(work.dir, { recursive: true, force: true });
});

test('target picker shows product types, keeps the run scheme and ignores Escape and stale choices', async () => {
	require('../target-settings').register(env);
	const open = state.registered.get('rscode.xcode.targetSettings')!;
	saved.set('rscode.xcode.scheme', 'Run Everything');
	choose = ({ items }) => items.findIndex((item: any) => item.label === 'GroupsKit');
	await open();
	expect(picks[0]).toMatchObject({ title: 'Target Settings', kind: 'target' });
	expect(picks[0].items).toContainEqual({ label: 'GroupsKit', description: 'Framework', icon: 'framework' });
	expect(picks[0].items).toContainEqual({ label: 'GroupsAppTests', description: 'Unit Test Bundle', icon: 'tests' });
	expect(JSON.stringify(picks)).not.toContain(work.dir);
	expect(state.panels.map(panel => panel.title)).toEqual(['GroupsKit Settings']);
	state.pick = () => { throw new Error('Escape must not open a second picker'); };
	choose = () => null;
	await open();
	choose = () => { state.folders = []; return 0; };
	await open();
	expect(state.panels).toHaveLength(1);
	expect(saved.get('rscode.xcode.scheme')).toBe('Run Everything');
});

test('target picker keeps identical project names separate across folders in the Quick Pick fallback', async () => {
	const other = workCopy({ plain: true });
	try {
		state.folders = [work.dir, other.dir];
		env.containers.push({ ...env.container, path: other.xcodeproj });
		require('../target-settings').register(env);
		choose = () => undefined;
		state.pick = (items: any[]) => {
			const headings = items.filter(row => row.kind === vscode.QuickPickItemKind.Separator);
			expect(headings).toHaveLength(2);
			expect(headings[0].label).not.toBe(headings[1].label);
			return items.filter(row => row.label === '$(symbol-interface) GroupsKit')[1];
		};
		await state.registered.get('rscode.xcode.targetSettings')!();
		await state.panels[0].receive({ type: 'ready' });
		expect(state.panels[0].posted.findLast((message: any) => message.type === 'state').project).toBe(require('../target-settings').projectLabel(other.xcodeproj));
	} finally {
		rmSync(other.dir, { recursive: true, force: true });
	}
});

const ui = require('../ui');
const toolbar = () => state.contextKeys.get('rscode.xcode.toolbar');

test('toolbar follows external SweetPad choices by type and ID without exposing IDs or project paths', async () => {
	await ui.syncBuildSelection(env, { scheme: 'GroupsApp' });
	await ui.syncBuildSelection(env, { destination: { id: 'iossimulator-AAAA', type: 'iOSSimulator', name: 'iPad Air' } });
	expect(toolbar()).toMatchObject({ scheme: 'GroupsApp', destination: 'iPad Air', destinationIcon: 'ipad', simulator: true });
	state.config['sweetpad.build.destination'] = { type: 'iOSSimulator', id: 'AAAA' };
	ui.refreshToolbar(env);
	expect((toolbar() as any).destination).toBe('iPad Air');
	state.config['sweetpad.build.destination'] = { type: 'iOSDevice', id: 'AAAA' };
	ui.refreshToolbar(env);
	expect((toolbar() as any).destination).toBe('iOS Device');
	await ui.syncBuildSelection(env, { destination: { type: 'iOSDevice', id: 'iosdevice-AAAA', name: 'Test Phone' } });
	expect((toolbar() as any).destination).toBe('Test Phone');
	expect(JSON.stringify(toolbar())).not.toContain('AAAA');
	expect(JSON.stringify(toolbar())).not.toContain(work.dir);
	delete state.config['sweetpad.build.destination'];
	env.container = { kind: 'project', path: work.dir + '/Different.xcodeproj' };
	ui.refreshToolbar(env);
	expect((toolbar() as any).scheme).not.toBe('GroupsApp');
	expect((toolbar() as any).destination).not.toBe('Test Phone');
	env.container = undefined;
	ui.refreshToolbar(env);
	expect(toolbar()).toBeUndefined();
	expect(env.destinationChanged.fire).toHaveBeenCalled();
});

test('a workspace phone keeps its name on both bars despite a global Mac and SweetPad ID refresh', async () => {
	const globalValue = { id: 'macCatalyst', type: 'macCatalyst', name: 'Mac Catalyst' };
	const workspaceValue = { id: 'iosdevice-00000000-0000000000000001', type: 'iOSDevice' };
	const pinned = 'sweetpad.build.destination';
	const getConfiguration = vscode.workspace.getConfiguration;
	state.config[pinned] = { ...globalValue, ...workspaceValue };
	vscode.workspace.getConfiguration = section => ({
		...getConfiguration(section),
		inspect: (key: string) => section + '.' + key === pinned ? { globalValue, workspaceValue } : undefined,
	});
	try {
		const device = { ...workspaceValue, name: 'Lab Phone' };
		await ui.syncBuildSelection(env, { destination: device });
		expect(toolbar()).toMatchObject({ destination: 'Lab Phone', destinationIcon: 'iphone' });
		// A newly activated SweetPad has only the configured ID until discovery finishes.
		await ui.syncBuildSelection(env, { destination: { ...device, name: device.id } });
		env.destinationChanged.event = () => ({ dispose() {} });
		const status: any[] = [];
		const subscription = require('../api').create(env).observeDestination((value: any) => status.push(value));
		expect(status.at(-1)).toMatchObject({ label: 'Lab Phone' });
		expect(JSON.stringify(status)).not.toContain(device.id);
		expect(ui.currentSelection(env).destination).toMatchObject({ type: device.type, name: 'Lab Phone' });
		expect(toolbar()).toMatchObject({ destination: 'Lab Phone' });
		subscription.dispose();
	} finally {
		vscode.workspace.getConfiguration = getConfiguration;
	}
});

test('toolbar rejects device IDs used as names and handles configured Mac variants', async () => {
	const id = '00000000-0000-0000-0000-00000000ABCD';
	state.config['sweetpad.build.destination'] = { type: 'iOSSimulator', id };
	await ui.syncBuildSelection(env, { destination: { type: 'iOSSimulator', id: 'iossimulator-' + id, name: id } });
	expect((toolbar() as any).destination).toBe('iOS Simulator');
	state.config['sweetpad.build.destination'] = { type: 'macOS', id: 'macos-test-desktop' };
	ui.refreshToolbar(env);
	expect((toolbar() as any).destination).toBe('My Mac');
	state.config['sweetpad.build.destination'] = { type: 'macOS', variant: 'Mac Catalyst' };
	ui.refreshToolbar(env);
	expect((toolbar() as any).destination).toBe('My Mac (Mac Catalyst)');
});

const command = require('../commands');
const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
const list = (...schemes: string[]) => ok(JSON.stringify({ project: { schemes } }));
const sweetpad = () => {
	state.sweetpad = { isActive: true };
	vscode.commands.getCommands = async () => ['sweetpad.build.setDefaultScheme', 'sweetpad.destinations.select'];
};

test('scheme picker resolves a renamed scheme by product and applies the SweetPad tree item with no prompt', async () => {
	sweetpad();
	const target = work.model().targets.find((entry: any) => entry.name === 'GroupsKit');
	const xml = require('../lib/xcscheme').create({ container: 'GroupsApp.xcodeproj', targets: [{ ...target, product: 'GroupsKit.framework' }] });
	work.write('GroupsApp.xcodeproj/xcshareddata/xcschemes/Ship.xcscheme', xml);
	saved.set('rscode.xcode.scheme', 'GroupsApp');
	exec.capture = async () => list('GroupsApp', 'Ship', 'GroupsAppTests');
	state.pick = () => { throw new Error('Unexpected fallback'); };
	choose = ({ items }) => items.findIndex((row: any) => row.label === 'Ship');
	const run = vscode.commands.executeCommand;
	const sent: any[] = [];
	vscode.commands.executeCommand = async (id, ...args) => {
		if (id === 'sweetpad.build.setDefaultScheme') sent.push(args);
		return run(id, ...args);
	};
	await command.chooseScheme(env);
	expect(sent).toEqual([[{ scheme: 'Ship' }]]);
	expect(picks[0].items).toContainEqual(expect.objectContaining({ label: 'GroupsApp', icon: 'app', active: true }));
	expect(picks[0].items).toContainEqual(expect.objectContaining({ label: 'Ship', icon: 'framework' }));
	expect(picks[0].items).toContainEqual(expect.objectContaining({ label: 'GroupsAppTests', icon: 'tests' }));
	expect(picks[0].items.slice(-3).map((item: any) => item.icon)).toEqual(['edit', 'new', 'manage']);
	expect(ui.currentSelection(env).scheme).toBe('Ship');
	expect(toolbar()).toMatchObject({ scheme: 'Ship', schemeIcon: 'framework' });
	expect(state.config).toEqual({});
});

test('scheme picker does not apply a selection after Escape, a workspace change, or loss of trust', async () => {
	sweetpad();
	const original = env.container;
	exec.capture = async () => list('GroupsApp', 'GroupsKit');
	for (const result of [() => null, () => { env.container = undefined; return 1; }, () => { state.trusted = false; return 1; }]) {
		choose = result;
		await command.chooseScheme(env);
		env.container = original;
	}
	expect(picks).toHaveLength(3);
	expect(saved.has('rscode.xcode.scheme')).toBe(false);
	expect(state.executed).not.toContain('sweetpad.build.setDefaultScheme');
	exec.capture = () => { throw new Error('Untrusted'); };
	await command.chooseScheme(env);
	expect(state.messages).toEqual([expect.stringContaining('Trust this workspace')]);
});

test('scheme picker Edit opens only an unambiguous scheme and keeps the current selection', async () => {
	require('../schemes-commands').register(env);
	saved.set('rscode.xcode.scheme', 'GroupsApp');
	exec.capture = async () => list('GroupsApp', 'GroupsAppTests');
	choose = ({ items }) => items.findIndex((item: any) => item.icon === 'edit');
	const run = vscode.commands.executeCommand;
	vscode.commands.executeCommand = async (id, ...args) => state.registered.has(id)
		? state.registered.get(id)!(...args) : run(id, ...args);
	state.pick = () => { throw new Error('Edit must never ask for a project or management action'); };
	const editor = require('../../schemes/scheme-editor');
	const original = editor.open;
	const opened: any[] = [];
	editor.open = (_env: any, adapter: any) => opened.push(adapter);
	try {
		env.containers.unshift({ kind: 'project', path: work.dir + '/Other.xcodeproj' });
		work.write('Other.xcodeproj/project.pbxproj', work.text());
		const shared = work.xcodeproj + '/xcshareddata/xcschemes/GroupsApp.xcscheme';
		const xml = readFileSync(shared, 'utf8');
		work.write('Other.xcodeproj/xcshareddata/xcschemes/GroupsApp.xcscheme', xml);
		work.write('GroupsApp.xcodeproj/xcuserdata/other.xcuserdatad/xcschemes/GroupsApp.xcscheme', '<Scheme/>');
		await command.chooseScheme(env);
		expect(opened[0].key).toBe(shared);
		expect(ui.currentSelection(env).scheme).toBe('GroupsApp');
		const user = work.write(`GroupsApp.xcodeproj/xcuserdata/${userInfo().username}.xcuserdatad/xcschemes/GroupsApp.xcscheme`, xml);
		await command.chooseScheme(env);
		const adapter = opened[1];
		expect(adapter.key).toBe(user);
		expect(adapter.actions.map((action: any) => action.id)).toEqual(['build', 'run', 'test', 'profile', 'analyze', 'archive']);
		const changes = structuredClone(adapter.actions);
		const field = (action: string, key: string) => changes.find((entry: any) => entry.id === action).fields.find((entry: any) => entry.key === key);
		field('run', 'buildConfiguration').value = 'Release';
		field('run', 'arguments').value = [{ argument: 'A | B & C', enabled: true }];
		field('run', 'environment').value = [{ key: 'MODE', value: 'a=b', enabled: false }];
		field('run', 'enableAddressSanitizer').value = true;
		field('test', 'targets').value = [];
		await adapter.save(changes);
		const savedXml = readFileSync(user, 'utf8');
		expect(require('../lib/xcscheme').read(savedXml)).toMatchObject({
			arguments: field('run', 'arguments').value, environment: field('run', 'environment').value, testTargets: [],
		});
		expect(savedXml).toContain('enableAddressSanitizer = "YES"');
		expect(ui.currentSelection(env).configuration).toBe('Release');
		expect(readFileSync(shared, 'utf8')).toBe(xml);
		writeFileSync(user, xml);
		field('run', 'arguments').value = [];
		await expect(adapter.save(changes)).rejects.toThrow('changed on disk');
		expect(readFileSync(user, 'utf8')).toBe(xml);
	} finally {
		editor.open = original;
	}
});

test('scheme picker Run changes only its local executable and known launcher pair', async () => {
	const project = work.model();
	const app = project.targets.find((target: any) => target.name === 'GroupsApp');
	const tool = { id: 'TOOL', isa: 'PBXNativeTarget', productType: 'com.apple.product-type.tool', name: 'Run & Inspect' };
	project.targets.push(tool);
	project.objects.TOOL = { productReference: 'PRODUCT' };
	project.objects.PRODUCT = { path: 'inspect' };
	const original = require('../lib/xcscheme').create({
		container: 'GroupsApp.xcodeproj', targets: [{ ...app, product: 'GroupsApp.app' }], runnable: true,
	});
	let saved = '';
	const open = (text: string) => require('../lib/edit-xcode').editor('GroupsApp', project, { path: '/GroupsApp.xcscheme', text }, [project],
		(_: any, target: any) => ({ ...target, product: 'inspect' }), async (next: string) => { saved = next; });
	const fields = (editor: any) => Object.fromEntries(editor.actions.find((action: any) => action.id === 'run').fields.map((field: any) => [field.key, field]));
	const adapter = open(original);
	const run = fields(adapter);
	expect(run.executable.options.map((option: any) => option.label)).toEqual(['GroupsApp.app', 'inspect']);
	expect(run.debugExecutable.value).toBe(true);
	run.executable.value = tool.id;
	run.debugExecutable.value = false;
	await adapter.save(adapter.actions);
	const launch = /<LaunchAction[\s\S]*?<\/LaunchAction>/;
	expect(saved.replace(launch, '')).toBe(original.replace(launch, ''));
	expect(saved.match(launch)?.[0]).toContain('BlueprintName = "Run &amp; Inspect"');
	expect(saved).toContain('selectedLauncherIdentifier = "Xcode.IDEFoundation.Launcher.PosixSpawn"');
	expect(fields(open(saved)).debugExecutable.value).toBe(false);
	const compact = open(original.replace(launch, '<LaunchAction buildConfiguration="Debug"/>'));
	expect(fields(compact).executable).toBeUndefined();
	fields(compact).enableZombieObjects.value = true;
	await compact.save(compact.actions);
	expect(saved).toContain('enableZombieObjects = "YES"/>');
	expect(saved.replace(/<LaunchAction[^>]+>/, '')).toBe(original.replace(launch, ''));
});

function destinations(showDestinations?: string) {
	const calls: string[] = [];
	const physical = JSON.parse(readFileSync(import.meta.dir + '/fixtures/devicectl-list.json', 'utf8'));
	const phone = physical.result.devices[0];
	const pad = structuredClone(phone);
	Object.assign(pad.hardwareProperties, { deviceType: 'iPad', marketingName: 'iPad Pro', udid: 'Pad' });
	pad.deviceProperties.name = 'Lab Tablet';
	physical.result.devices.push(pad);
	const sims = { devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-27-3': [
		{ udid: 'Sim', name: 'Lab Sim', deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPad-Pro' },
		{ udid: 'Old', name: 'Ineligible Simulator' },
	] } };
	exec.capture = async (_: string, args: string[]) => {
		calls.push(args[0]);
		if (args.includes('-list')) return list('GroupsApp', 'GroupsKit');
		if (args.includes('-showdestinations')) return ok(showDestinations ?? `
 Available destinations:
   { platform:iOS, id:phone:placeholder, name:Any iOS Device }
   { platform:iOS, id:${phone.hardwareProperties.udid}, name:Test Phone }
   { platform:iOS, id:Pad, name:Lab Tablet }
   { platform:iOS Simulator, id:Sim, name:Lab Sim }
 Ineligible destinations:
   { platform:iOS Simulator, id:Old, name:Ineligible Simulator }
`);
		if (args[0] === 'simctl') return ok(JSON.stringify(sims));
		if (args[0] === 'devicectl' && args[1] === 'list') {
			writeFileSync(args[args.indexOf('--json-output') + 1], JSON.stringify(physical));
			return ok();
		}
		throw new Error('Unexpected tool: ' + args[0]);
	};
	return calls;
}

test('destination picker covers iOS-only projects, custom iPad names, filtered simulators and stable recent entries', async () => {
	sweetpad();
	const calls = destinations();
	state.config['sweetpad.build.scheme'] = 'GroupsApp';
	state.config['sweetpad.build.destination'] = { id: 'iossimulator-sim', type: 'iOSSimulator' };
	const sent: any[] = [];
	const run = vscode.commands.executeCommand;
	vscode.commands.executeCommand = async (id, ...args) => {
		if (id === 'sweetpad.destinations.select') {
			sent.push(args[0]);
			state.config['sweetpad.build.destination'] = args[0]?.destination;
		}
		return run(id, ...args);
	};
	choose = ({ items }) => items.findIndex((row: any) => row.label === 'Lab Tablet');
	await command.chooseDestination(env);
	expect(picks[0]?.kind).toBe('destination');
	expect(picks[0].items.slice(0, 5).map((item: any) => item.label)).toEqual(['Devices', 'Lab Tablet', 'Test Phone', 'Simulators', 'Lab Sim']);
	expect(picks[0].items[1]).toMatchObject({ icon: 'ipad', description: 'iPadOS 27.3' });
	expect(picks[0].items[4]).toMatchObject({ icon: 'ipad', simulator: true, active: true, description: 'iPadOS 27.3' });
	expect(sent).toEqual([{ destination: { type: 'iOSDevice', id: 'iosdevice-Pad', name: 'Lab Tablet' } }]);
	expect(calls.filter(call => call === '-list')).toHaveLength(0);
	expect(toolbar()).toMatchObject({ scheme: 'GroupsApp', destination: 'Lab Tablet', destinationIcon: 'ipad', simulator: false });
	choose = ({ items }) => items.findIndex((row: any) => row.label === 'Lab Sim');
	await command.chooseDestination(env);
	expect(picks[1].items.slice(0, 2)).toMatchObject([{ label: 'Recent', separator: true }, { label: 'Lab Tablet', active: true }]);
	expect(picks[1].items.filter((item: any) => item.label === 'Lab Tablet')).toHaveLength(1);
	expect(sent.at(-1).destination.id).toBe('iossimulator-Sim');
	expect(toolbar()).toMatchObject({ destination: 'Lab Sim', destinationIcon: 'ipad', simulator: true });
	expect(JSON.stringify(picks)).not.toContain('iossimulator-');
});

test('a platform placeholder admits only ready devices of that platform and revalidates the selection', async () => {
	const calls = destinations(`
 Destinations compatible with the "GroupsApp" scheme:
   { platform:iOS, id:phone:placeholder, name:Any iOS Device }
 Destinations not compatible with the "GroupsApp" scheme:
   { platform:iOS, id:PAD, name:Lab Tablet }
`);
	saved.set('rscode.xcode.scheme', 'GroupsApp');
	const phone = { type: 'iOSDevice', id: '00000000-0000000000000001', name: 'Test Phone' };
	saved.set('rscode.xcode.destination', phone);
	await command.chooseDestination(env);
	const rows = picks[0].items;
	expect(rows.filter((item: any) => !item.separator && item.description !== 'Build Only')).toMatchObject([
		{ label: 'Test Phone', icon: 'iphone', active: true, description: 'iOS 27.3' },
	]);
	expect(calls.filter(tool => tool === 'devicectl')).toHaveLength(1);
	choose = ({ items }) => items.findIndex((row: any) => row.label === 'GroupsKit');
	await ui.selectScheme(env);
	expect(ui.currentSelection(env)).toMatchObject({ scheme: 'GroupsKit', destination: phone });
	saved.set('rscode.xcode.destination', { ...phone, id: 'unknown' });
	await command.chooseDestination(env);
	expect(ui.currentSelection(env).destination).toBeUndefined();
});

test('explicit hardware IDs restrict the device list even when the platform placeholder is present', async () => {
	destinations(`
   { platform:iOS, id:phone:placeholder, name:Any iOS Device }
   { platform:iOS, id:Pad, name:Lab Tablet }
`);
	saved.set('rscode.xcode.scheme', 'GroupsApp');
	await command.chooseDestination(env);
	const labels = picks[0].items.map((row: any) => row.label);
	expect(labels).toContain('Lab Tablet');
	expect(labels).not.toContain('Test Phone');
});

test('simulators put current runtimes and standard models ahead of custom names without changing Recent', () => {
	const sim = (name: string, os: string) => ({ name, platform: 'iOS', runtime: 'iOS ' + os, udid: 'sim-' + name });
	const sims = [sim('AAA QA', '27.3'), sim('iPad Pro', '27.3'), sim('iPhone 17', '27.2'),
		sim('iPhone 18 Pro', '27.3'), sim('iPhone 16', '26.5'), sim('iPhone 18', '27.3'), sim('iPhone Air', '27.10')];
	const recent = [{ type: 'iOSSimulator', id: 'sim-iPhone 16' }];
	const rows = require('../lib/destination-picker').rows(undefined, [], sims, undefined, recent, true);
	expect(rows.map((row: any) => row.label)).toEqual([
		'Recent', 'iPhone 16', 'Simulators', 'iPhone Air', 'iPhone 18', 'iPhone 18 Pro', 'iPad Pro', 'AAA QA', 'iPhone 17',
	]);
});

test('destination picker keeps the existing choice on cancel and discards stale and nonselectable rows', async () => {
	sweetpad();
	destinations();
	saved.set('rscode.xcode.scheme', 'GroupsApp');
	for (const result of [null, 0, 50, -1]) {
		choose = () => result;
		await command.chooseDestination(env);
	}
	choose = () => { state.config['sweetpad.build.scheme'] = 'GroupsKit'; return 1; };
	await command.chooseDestination(env);
	expect(picks).toHaveLength(5);
	expect(saved.has('rscode.xcode.destination')).toBe(false);
	expect(state.executed).not.toContain('sweetpad.destinations.select');
});

test('application pickers expose only validated PNG keys and reject links and mismatched targets', async () => {
	sweetpad();
	const project = work.model();
	const target = project.targets.find((entry: any) => entry.name === 'GroupsApp');
	const catalog = work.dir + '/App/Assets.xcassets';
	const set = 'App/Assets.xcassets/AppIcon.appiconset/';
	project.paths.set('ASSETS', catalog);
	for (let i = 0; i < 20; i++) {
		project.paths.set(`FEATURE${i}`, `${work.dir}/App/Feature${i}.xcassets`);
		project.members.set(`FEATURE${i}`, [{ id: target.id, phase: 'resources' }]);
	}
	project.members.set('ASSETS', [{ id: target.id, phase: 'resources' }]);
	env.projects = { get: async () => ({ project }) };
	work.write(set + 'Contents.json', JSON.stringify({ images: [{ filename: 'Test.png', idiom: 'universal' }] }));
	const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
	const image = work.write(set + 'Test.png');
	writeFileSync(image, png);
	const requested: string[] = [];
	const run = vscode.commands.executeCommand;
	vscode.commands.executeCommand = (async (id: string, ...args: any[]) => {
		if (id === '_islecode.xcode.appIcon') {
			requested.push(args[0].path);
			return 'icon1';
		}
		return run(id, ...args);
	}) as any;
	exec.capture = async () => list('GroupsApp', 'GroupsKit');
	choose = ({ items }) => items.findIndex((row: any) => row.label === 'GroupsApp');
	await command.chooseScheme(env);
	expect(requested).toEqual([image]);
	expect(picks[0].items[0].appIcon).toBe('icon1');
	expect(picks[0].items[1].appIcon).toBeUndefined();
	expect((toolbar() as any).appIcon).toBe('icon1');
	expect(JSON.stringify([toolbar(), picks])).not.toContain(work.dir);
	require('../target-settings').register(env);
	choose = () => null;
	await state.registered.get('rscode.xcode.targetSettings')!();
	expect(picks.at(-1).items.find((row: any) => row.label === 'GroupsApp').appIcon).toBe('icon1');
	rmSync(image);
	symlinkSync(work.file, image);
	await command.chooseScheme(env);
	expect(picks.at(-1).items[0].appIcon).toBeUndefined();
	rmSync(image);
	writeFileSync(image, png);
	project.members.get('ASSETS')[0].id = 'OTHER';
	await command.chooseScheme(env);
	expect(picks.at(-1).items[0].appIcon).toBeUndefined();
});

test('a newer picker supersedes pending discovery and stops the old process', async () => {
	sweetpad();
	const pending = Promise.withResolvers<any>();
	const started = Promise.withResolvers<void>();
	let signal: AbortSignal | undefined;
	exec.capture = async (_: string, args: string[], options: any) => {
		if (signal) return list('GroupsApp', 'GroupsKit');
		signal = options.signal;
		started.resolve();
		return pending.promise;
	};
	const old = command.chooseScheme(env);
	await started.promise;
	const aborted = signal;
	if (signal) await command.chooseScheme(env);
	pending.resolve(list('GroupsApp'));
	await old;
	expect(aborted?.aborted).toBe(true);
	expect(picks).toHaveLength(1);
	expect(picks[0].items[1].label).toBe('GroupsKit');
	expect(env.running.size).toBe(0);
	expect(state.messages).toEqual([]);
});

test('a restored SweetPad choice leaves Catalyst in effect until another destination is selected', async () => {
	state.config['sweetpad.build.scheme'] = 'GroupsApp';
	const previous = { type: 'iOSSimulator', id: 'iossimulator-A' };
	state.config['sweetpad.build.destination'] = previous;
	saved.set('rscode.xcode.macDestination', {
		scheme: 'GroupsApp', previous: previous.id, previousType: previous.type,
		destination: { type: 'macCatalyst', id: 'macCatalyst', name: 'Mac Catalyst' },
	});
	await ui.syncBuildSelection(env, { destination: { ...previous, name: 'Phone A' } });
	expect(ui.selectedMac(env)?.type).toBe('macCatalyst');
	expect((toolbar() as any).destination).toBe('My Mac (Mac Catalyst)');
	delete state.config['sweetpad.build.destination'];
	await ui.syncBuildSelection(env, { destination: { type: 'iOSDevice', id: 'iosdevice-A', name: 'Phone B' } });
	expect(ui.selectedMac(env)).toBeUndefined();
	expect((toolbar() as any).destination).toBe('Phone B');
	await ui.syncBuildSelection(env, { destination: { type: 'macOS', id: 'macos-test', name: 'Local Test' } });
	expect(ui.selectedMac(env)?.type).toBe('macOS');
	expect((toolbar() as any).destination).toBe('My Mac');
});

test('restoring a selected scheme resolves its product without xcodebuild and ignores a late workspace reply', async () => {
	env.registered = true;
	const phase = Promise.withResolvers<any>();
	const project = work.model();
	const tools = exec.capture = mock(() => { throw new Error('No startup subprocess'); });
	const container = env.container;
	env.projects = { get: () => phase.promise };
	saved.set('rscode.xcode.scheme', 'GroupsKit');
	const stale = ui.refreshToolbar(env);
	env.container = undefined;
	await ui.refreshToolbar(env);
	phase.resolve({ project });
	await stale;
	expect(toolbar()).toBeUndefined();
	env.container = container;
	await ui.refreshToolbar(env);
	expect(toolbar()).toMatchObject({ scheme: 'GroupsKit', schemeIcon: 'framework' });
	expect(tools).not.toHaveBeenCalled();
});

test('a workspace picker resolves a workspace-level runnable from the selected project and skips external references', async () => {
	const app = work.model().targets.find((target: any) => target.name === 'GroupsApp');
	const tests = work.model().targets.find((target: any) => target.name === 'GroupsAppTests');
	const workspace = work.dir + '/Multi.xcworkspace';
	work.write('Multi.xcworkspace/contents.xcworkspacedata', '<Workspace><FileRef location="group:GroupsApp.xcodeproj"/><FileRef location="group:../Outside.xcodeproj"/></Workspace>');
	work.write('Multi.xcworkspace/xcshareddata/xcschemes/Run.xcscheme', `
<Scheme><BuildAction><BuildActionEntry><BuildableReference BlueprintIdentifier="${tests.id}" BlueprintName="${tests.name}"/></BuildActionEntry></BuildAction>
<LaunchAction><BuildableProductRunnable><BuildableReference BlueprintIdentifier="${app.id}" BlueprintName="${app.name}"/></BuildableProductRunnable></LaunchAction></Scheme>`);
	env.container = { kind: 'workspace', path: workspace };
	const read: string[] = [];
	env.projects = { get: async (file: string) => {
		read.push(file);
		return file === work.xcodeproj ? { project: work.model() } : {};
	} };
	exec.capture = async () => list('Run');
	await command.chooseScheme(env);
	expect(read).toEqual([work.xcodeproj]);
	expect(picks[0].items.find((row: any) => row.label === 'Run')).toMatchObject({ icon: 'app' });
});

test('an explicit SweetPad re-selection clears Catalyst even if the restored simulator ID is unchanged', async () => {
	const { EventEmitter } = require('node:events');
	const emitter = new EventEmitter();
	const simulator = { type: 'iOSSimulator', id: 'iossimulator-A', name: 'Lab Sim' };
	const manager = { emitter, getSelectedXcodeDestinationForBuild: () => simulator };
	await ui.syncBuildSelection(env, { scheme: 'GroupsApp' });
	await ui.syncBuildSelection(env, { destination: simulator });
	saved.set('rscode.xcode.macDestination', {
		scheme: 'GroupsApp', previous: 'A', previousType: simulator.type,
		destination: { type: 'macCatalyst', id: 'macCatalyst' },
	});
	const api = {
		observeDestination: (listener: any) => { listener({ mac: 'macCatalyst' }); return { dispose() {} }; },
		syncBuildSelection: (value: any) => ui.syncBuildSelection(env, value),
	};
	const bridge = require('../../../tools/build/sweetpad-destination')({
		...vscode, extensions: { getExtension: () => ({ activate: async () => api }) },
	}, { dispose() {} }, manager);
	await Promise.resolve();
	bridge.text = 'Lab Sim';
	expect(ui.selectedMac(env)?.type).toBe('macCatalyst');
	emitter.emit('xcodeDestinationForBuildUpdated', simulator);
	await Promise.resolve();
	expect(ui.selectedMac(env)).toBeUndefined();
	bridge.dispose();
	expect(emitter.listenerCount('xcodeDestinationForBuildUpdated')).toBe(0);
});

test('an unpinned mobile choice remains usable for built-in testing without SweetPad', async () => {
	destinations();
	saved.set('rscode.xcode.scheme', 'GroupsApp');
	choose = ({ items }) => items.findIndex((row: any) => row.label === 'Lab Sim');
	await command.chooseDestination(env);
	expect(ui.currentSelection(env).destination).toMatchObject({ type: 'iOSSimulator', id: 'Sim' });
	expect(state.messages).toHaveLength(0);
});

test('generic destinations keep SweetPad IDs and are available only for explicit choices and builds', async () => {
	sweetpad();
	const device = { type: 'generic', name: 'Any iOS Device', id: 'generic-ios' };
	const watch = { type: 'generic', name: 'Any watchOS Simulator Device', id: 'generic-watchos-simulator' };
	saved.set('rscode.xcode.scheme', 'GroupsApp');
	const sent: any[] = [];
	const run = vscode.commands.executeCommand;
	vscode.commands.executeCommand = async (id, ...args) => {
		if (id === 'sweetpad.destinations.select') sent.push(args[0]);
		return run(id, ...args);
	};
	exec.capture = async (_: string, args: string[]) => args.includes('-list') ? list('GroupsApp') : ok([
		'{ platform:iOS, id:phone:placeholder, name:Any iOS Device }',
		'{ platform:watchOS Simulator, id:watch:placeholder, name:Any watchOS Simulator Device }',
	].join('\n'));
	choose = ({ items }) => items.findIndex((row: any) => row.label === device.name);
	await command.chooseDestination(env);
	expect(picks[0]?.items).toMatchObject([
		{ label: 'Generic', separator: true },
		{ label: device.name, icon: 'iphone', description: 'Build Only' },
		{ label: watch.name, icon: 'watch', description: 'Build Only' },
	]);
	expect(sent).toEqual([{ destination: device }]);
	expect((await ui.resolveSelection(env, { ask: false, allowGeneric: true })).destination).toEqual(device);
	expect((await ui.resolveSelection(env, { ask: false })).missing).toEqual(['destination']);
	expect(await ui.resolveSelection(env, { ask: true })).toBeUndefined();
	expect(picks).toHaveLength(1);
	expect(ui.currentSelection(env).destination).toEqual(device);
	expect(toolbar()).toMatchObject({ destination: device.name, destinationIcon: 'iphone', simulator: false });
});

test('SweetPad workspace and scheme configuration follow the selected local container with settings taking precedence', async () => {
	const folder = work.dir + '/Second';
	const second = folder + '/Beta.xcworkspace';
	work.write('Second/Beta.xcworkspace/contents.xcworkspacedata', '<Workspace/>');
	work.write('Second/Beta.xcworkspace/xcshareddata/xcschemes/QA.xcscheme',
		'<Scheme><!-- <LaunchAction buildConfiguration="Wrong"/> --><TestAction buildConfiguration="Debug"/><LaunchAction buildConfiguration = "QA"/></Scheme>');
	state.folders = [work.dir, folder];
	state.config['rscode.xcode.tests'] = false;
	state.found = [{ fsPath: work.file }, { fsPath: second + '/contents.xcworkspacedata' }];
	const subscriptions: any[] = [];
	const calls: any[] = [];
	exec.capture = async (_: string, args: string[], options: any) => {
		calls.push({ args, cwd: options.cwd });
		if (!args.includes('-list')) throw new Error('Workspace sync must not run tools');
		return list('QA', 'GroupsApp');
	};
	const platform = process.platform;
	Object.defineProperty(process, 'platform', { value: 'darwin' });
	const api = await require('../extension').activate({ ...env.context, subscriptions });
	try {
		const sync = { workspacePath: second, scheme: 'QA', configuration: 'Staging' };
		await api.syncBuildSelection(sync);
		await api.syncBuildSelection({ workspacePath: second, destination: { type: 'iOSSimulator', id: 'Sim', name: 'Lab Sim' } });
		expect(calls).toEqual([]);
		expect(await api.selection({ ask: false })).toMatchObject({
			container: { path: second }, root: folder, configuration: 'Staging', scheme: 'QA',
		});
		expect(calls.at(-1).args).toContain(second);
		await api.syncBuildSelection({ ...sync, configuration: undefined });
		expect((await api.selection({ ask: false })).configuration).toBe('QA');
		state.config['sweetpad.build.configuration'] = 'Pinned';
		await api.syncBuildSelection(sync);
		expect((await api.selection({ ask: false })).configuration).toBe('Pinned');
		await api.syncBuildSelection({ workspacePath: work.dir + '/Unknown.xcodeproj', scheme: 'Unknown' });
		expect(toolbar()).toMatchObject({ scheme: 'QA' });
		state.trusted = false;
		await api.syncBuildSelection({ workspacePath: work.xcodeproj, scheme: 'Untrusted' });
		state.trusted = true;
		expect((await api.selection({ ask: false })).container.path).toBe(second);
		state.config['sweetpad.build.xcodeWorkspacePath'] = work.xcodeproj;
		await api.syncBuildSelection({ workspacePath: second, scheme: 'Hidden' });
		expect(await api.selection({ ask: false })).toBeUndefined();
		expect(calls.at(-1).args).toContain(work.xcodeproj);
	} finally {
		Object.defineProperty(process, 'platform', { value: platform });
		for (const item of subscriptions) item?.dispose();
	}
});

test('a first build shares its actual scheme and simulator with the next SweetPad run', async () => {
	sweetpad();
	destinations();
	const registration = vscode.commands.executeCommand;
	const sent: any[] = [];
	vscode.commands.executeCommand = async (id, ...args) => {
		if (id.startsWith('sweetpad.')) {
			sent.push([id, args[0]]);
			await ui.syncBuildSelection(env, args[0]);
		}
		return registration(id, ...args);
	};
	choose = ({ items, kind }) => items.findIndex((row: any) => row.label === (kind === 'scheme' ? 'GroupsKit' : 'Lab Sim'));
	const accepted: any[] = [];
	const result = await ui.resolveSelection(env, { ask: true, allowGeneric: true, acceptChoice: (v: any) => !!accepted.push(v) });
	expect(result).toMatchObject({ scheme: 'GroupsKit', destination: { id: 'Sim', type: 'iOSSimulator' } });
	expect(accepted[0]).toEqual({ scheme: 'GroupsKit', configuration: 'Debug' });
	expect(sent).toEqual([
		['sweetpad.build.setDefaultScheme', { scheme: 'GroupsKit' }],
		['sweetpad.destinations.select', { destination: { id: 'iossimulator-Sim', type: 'iOSSimulator', name: 'Lab Sim' } }],
	]);
	expect(state.config).toEqual({});
	expect((await ui.resolveSelection(env, { ask: true })).destination.id).toBe('Sim');
	expect(sent).toHaveLength(2);
	expect(picks).toHaveLength(2);
});

test('launch overrides and a superseded choice never rewrite the shared selection', async () => {
	sweetpad();
	destinations();
	const overridden = { scheme: 'GroupsApp', configuration: 'Debug', destination: { type: 'iOSSimulator', id: 'Local' } };
	expect(await ui.resolveSelection(env, { ask: true, overrides: overridden })).toMatchObject(overridden);
	choose = () => 0;
	expect(await ui.resolveSelection(env, { ask: true, acceptChoice: () => false })).toBeUndefined();
	expect(state.executed.filter(id => id.startsWith('sweetpad.'))).toEqual([]);
	expect(saved.size).toBe(0);
});

test('a scheme change checks the previous device once and clears an incompatible selection without editing settings', async () => {
	const phone = { type: 'iOSSimulator', id: 'Sim', name: 'Lab Sim' };
	state.config['sweetpad.build.destination'] = phone;
	saved.set('rscode.xcode.scheme', 'GroupsApp');
	let checked = 0;
	exec.capture = async (_: string, args: string[]) => {
		if (args.includes('-list')) return list('GroupsApp', 'GroupsKit');
		if (args.includes('-showdestinations')) {
			checked++;
			return ok(' { platform:macOS, arch:arm64, id:local, name:My Mac }');
		}
		throw new Error('Unexpected discovery');
	};
	choose = ({ items }) => items.findIndex((row: any) => row.label === 'GroupsKit');
	await command.chooseScheme(env);
	expect(toolbar()).toMatchObject({ scheme: 'GroupsKit', destination: 'Choose Destination' });
	expect(ui.needsSelection(env)).toBe(true);
	ui.refreshToolbar(env);
	expect((await ui.resolveSelection(env, { ask: false, allowGeneric: true })).missing).toEqual(['destination']);
	expect(checked).toBe(1);
	choose = ({ items }) => items.findIndex((row: any) => row.label === 'My Mac');
	await command.chooseDestination(env);
	expect(ui.needsSelection(env)).toBe(false);
	expect(ui.currentSelection(env).destination.type).toBe('macOS');
	expect(state.config['sweetpad.build.destination']).toBe(phone);
});

test('a vanished scheme cannot silently redirect a build to the only remaining scheme', async () => {
	saved.set('rscode.xcode.scheme', 'Removed');
	saved.set('rscode.xcode.destination', { type: 'iOSSimulator', id: 'Old' });
	exec.capture = async () => list('GroupsApp');
	ui.refreshToolbar(env);
	expect((await ui.resolveSelection(env, { ask: false })).missing).toContain('scheme');
	expect(ui.needsSelection(env)).toBe(true);
	expect(toolbar()).toMatchObject({ scheme: 'Choose Scheme', destination: 'Choose Destination' });
	await ui.syncBuildSelection(env, { scheme: undefined, schemes: ['GroupsApp'] });
	expect(await ui.resolveSelection(env, { ask: true })).toBeUndefined();
	expect(picks[0]?.kind).toBe('scheme');
});

test('a missing device is retired on explicit refresh but compatible external scheme changes keep the device', async () => {
	const calls = destinations();
	const destination = { type: 'iOSSimulator', id: 'Sim', name: 'Lab Sim' };
	await ui.syncBuildSelection(env, { scheme: 'GroupsApp', destination });
	expect(calls).toEqual([]);
	await ui.syncBuildSelection(env, { scheme: 'GroupsKit', explicit: true });
	expect(calls).toHaveLength(1);
	expect(ui.currentSelection(env).destination.id).toBe('Sim');
	await ui.syncBuildSelection(env, { destination: { ...destination, id: 'Old' } });
	await command.chooseDestination(env);
	expect(ui.needsSelection(env)).toBe(true);
	expect(toolbar()).toMatchObject({ scheme: 'GroupsKit', destination: 'Choose Destination' });
	expect((await ui.resolveSelection(env, { ask: false })).destination).toBeUndefined();
});

test('a pinned scheme switch validates the current device once and ignores a late response after a workspace switch', async () => {
	let changed: any;
	const subscribe = vscode.workspace.onDidChangeConfiguration;
	vscode.workspace.onDidChangeConfiguration = ((fn: Function) => { changed = fn; return { dispose() {} }; }) as any;
	try {
		const calls = destinations();
		state.config['sweetpad.build.scheme'] = 'GroupsApp';
		state.config['sweetpad.build.destination'] = { type: 'iOSSimulator', id: 'Old' };
		ui.watchDestination(env);
		state.config['sweetpad.build.scheme'] = 'GroupsKit';
		const event = { affectsConfiguration: () => true };
		await changed(event);
		expect(ui.needsSelection(env)).toBe(true);
		expect(calls).toHaveLength(1);
		state.config['sweetpad.build.configuration'] = 'Release';
		await changed(event);
		expect(calls).toHaveLength(1);
		const pending = Promise.withResolvers<any>();
		exec.capture = async () => pending.promise;
		state.config['sweetpad.build.scheme'] = 'GroupsApp';
		const active = changed(event);
		env.container = { ...env.container, path: work.dir + '/Other.xcodeproj' };
		pending.resolve(ok(' { platform:macOS, arch:arm64, id:local, name:My Mac }'));
		await active;
		expect(saved.get('rscode.xcode.selectionContainer')).toBe(work.xcodeproj);
		expect(ui.needsSelection(env)).toBe(false);
	} finally {
		vscode.workspace.onDidChangeConfiguration = subscribe;
	}
});

test('confirming the first device shares the sole scheme, while cancellation leaves it unselected', async () => {
	sweetpad();
	destinations();
	const discovery = exec.capture;
	exec.capture = async (tool: string, args: string[], options: any) => args.includes('-list') ? list('GroupsApp') : discovery(tool, args, options);
	expect(await ui.resolveSelection(env, { ask: true, allowGeneric: true })).toBeUndefined();
	expect(saved.size).toBe(0);
	expect(state.executed.filter(id => id.startsWith('sweetpad.'))).toEqual([]);
	choose = ({ items }) => items.findIndex((row: any) => row.label === 'Lab Sim');
	const selection = await ui.resolveSelection(env, { ask: true, allowGeneric: true });
	expect(selection).toMatchObject({ scheme: 'GroupsApp', destination: { id: 'Sim' } });
	expect(state.executed.filter(id => id.startsWith('sweetpad.'))).toEqual(['sweetpad.build.setDefaultScheme', 'sweetpad.destinations.select']);
	expect(toolbar()).toMatchObject({ scheme: 'GroupsApp', destination: 'Lab Sim' });
	expect(picks.map(menu => menu.kind)).toEqual(['destination', 'destination']);
});

test('partial launch overrides never adopt the picked scheme or destination globally', async () => {
	sweetpad();
	destinations();
	for (const destination of [{ type: 'macOS', id: 'macOS' }, { type: 'iOSSimulator', id: 'Sim' }]) {
		const result = await ui.resolveSelection(env, {
			ask: true, overrides: { scheme: 'GroupsKit' }, pickDestination: async () => destination,
		});
		expect(result).toMatchObject({ scheme: 'GroupsKit', destination, missing: [] });
	}
	choose = ({ items }) => items.findIndex((item: any) => item.label === 'GroupsApp');
	expect(await ui.resolveSelection(env, {
		ask: true, overrides: { destination: { type: 'macOS', id: 'macOS' } },
	})).toMatchObject({ scheme: 'GroupsApp', missing: [] });
	expect(saved.size).toBe(0);
	expect(state.executed.filter(id => id.startsWith('sweetpad.'))).toEqual([]);
});

test('a private workspace scheme supersedes its shared namesake and direct builds see edits made in Xcode', async () => {
	const folder = 'Demo.xcworkspace';
	work.write(folder + '/contents.xcworkspacedata', '<Workspace/>');
	const settings = (name: string) => '<Scheme><LaunchAction buildConfiguration="' + name + '"/></Scheme>';
	work.write(folder + '/xcshareddata/xcschemes/Ship.xcscheme', settings('Debug'));
	const user = folder + '/xcuserdata/' + require('node:os').userInfo().username + '.xcuserdatad/xcschemes/Ship.xcscheme';
	work.write(user, settings('Local'));
	env.container = { kind: 'workspace', path: work.dir + '/' + folder };
	env.containers = [env.container];
	exec.capture = async () => list('Ship');
	saved.set('rscode.xcode.scheme', 'Ship');
	await command.chooseScheme(env);
	expect(ui.currentSelection(env).configuration).toBe('Local');
	work.write(user, settings('QA'));
	expect((await ui.resolveSelection(env, { ask: false })).configuration).toBe('QA');
});

test('the Mac name and OS column keep native and Catalyst hosts distinct in Recents', () => {
	const picker = require('../lib/destination-picker');
	const { mac } = require('../lib/selection');
	const macs = [mac('macOS'), mac('macCatalyst')];
	const rows = picker.rows({ macs }, [], [], macs[1], [macs[1]], false, 'macOS 15.4');
	expect(rows.map((row: any) => row.label)).toEqual(['Recent', 'My Mac (Mac Catalyst)', 'Devices', 'My Mac']);
	expect(rows[1]).toMatchObject({ active: true, icon: 'mac', description: 'macOS 15.4' });
	expect(rows[3]).toMatchObject({ active: false, icon: 'mac', description: 'macOS 15.4' });
});

const plist = (states: Record<string, { hidden?: boolean; order?: number }>) => '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n<key>SchemeUserState</key>\n<dict>\n'
	+ Object.entries(states).map(([key, { hidden, order }]) => `<key>${key}</key><dict>${hidden ? '<key>isShown</key><false/>' : ''}${order === undefined ? '' : `<key>orderHint</key><integer>${order}</integer>`}</dict>`).join('\n')
	+ '\n</dict>\n</dict>\n</plist>\n';

test('the scheme menu lists every workspace, hides and orders schemes as Xcode, and a choice moves SweetPad to its workspace', async () => {
	const user = `${userInfo().username}.xcuserdatad`;
	const scheme = readFileSync(work.xcodeproj + '/xcshareddata/xcschemes/GroupsApp.xcscheme', 'utf8');
	const generated = { kind: 'workspace', path: work.dir + '/Generated.xcworkspace', name: 'Generated' };
	const main = { kind: 'workspace', path: work.dir + '/App/Main.xcworkspace', name: 'Main' };
	work.write('Generated.xcworkspace/contents.xcworkspacedata', '<Workspace/>');
	work.write('App/Main.xcworkspace/contents.xcworkspacedata', '<Workspace><FileRef location="group:../GroupsApp.xcodeproj"/><FileRef location="group:Pods/Pods.xcodeproj"/></Workspace>');
	work.write('App/Pods/Pods.xcodeproj/project.pbxproj', '');
	work.write(`App/Pods/Pods.xcodeproj/xcuserdata/${user}/xcschemes/Pod.xcscheme`, scheme);
	work.write(`App/Pods/Pods.xcodeproj/xcuserdata/${user}/xcschemes/xcschememanagement.plist`, plist({ 'Pod.xcscheme': { hidden: true, order: 0 } }));
	work.write('GroupsApp.xcodeproj/xcshareddata/xcschemes/Another.xcscheme', scheme);
	// Xcode made GroupsKit for its target and wrote no file.
	work.write(`GroupsApp.xcodeproj/xcuserdata/${user}/xcschemes/xcschememanagement.plist`, plist({ 'GroupsApp.xcscheme_^#shared#^_': { order: 0 }, 'GroupsKit.xcscheme_^#shared#^_': { order: 1 } }));
	env.containers = [generated, main, { kind: 'project', path: work.xcodeproj, name: 'GroupsApp' }];
	Object.defineProperty(env, 'container', { get: () => env.containers.find((item: any) => item.path === (env.sweetpadWorkspace ?? generated.path)) });
	const calls: string[][] = [];
	exec.capture = async (_: string, args: string[]) => { calls.push(args); return list('Generated-Workspace'); };
	const moved: string[][] = [];
	env.shareWorkspace = async (...args: string[]) => void moved.push(args);
	choose = ({ items }) => items.findIndex((row: any) => row.label === 'GroupsKit');
	await command.chooseScheme(env);
	expect(picks[0].items.filter((row: any) => !row.icon || !['edit', 'new', 'manage'].includes(row.icon)).map((row: any) => row.label))
		.toEqual(['Generated Workspace', 'Generated-Workspace', 'Main Workspace', 'GroupsApp', 'GroupsKit', 'Another', '']);
	expect(moved).toEqual([[main.path, 'GroupsKit']]);
	expect(ui.currentSelection(env).scheme).toBe('GroupsKit');
	expect(saved.get('rscode.xcode.container')).toBe(main.path);
	// Only the selected container asks xcodebuild.
	expect(calls.map(args => args.at(-1))).toEqual([generated.path]);

	// The next menu has the package's scheme that only xcodebuild knows, and opens from the last list after that.
	exec.capture = async () => list('GroupsApp', 'GroupsKit', 'Another', 'Pod', 'Package', 'Package2', 'Package3');
	choose = () => null;
	await command.chooseScheme(env);
	exec.capture = () => new Promise(() => {});
	choose = ({ items }) => items.findIndex((row: any) => row.icon === 'clear');
	await command.chooseScheme(env);
	const labels = picks[2].items.map((row: any) => row.label);
	expect(labels.slice(0, 10)).toEqual(['Recent', 'GroupsKit', 'Main Workspace', 'GroupsApp', 'GroupsKit', 'Another', 'Package', 'Package2', 'Package3', 'Generated Workspace']);
	expect(labels).not.toContain('Pod');
	expect(saved.get('rscode.xcode.recentSchemes')).toBeUndefined();
});
