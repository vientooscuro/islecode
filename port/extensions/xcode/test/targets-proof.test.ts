// The real proof of New Target, Delete Target and New Project: templates are added to copies of the fixtures made without
// XcodeGen, built with the compiler for a generic simulator destination (no booted simulator, no signing), their products
// are looked for in the app bundle, warnings of the new sources are findings, the tests of the test bundles run in one
// simulator session, and Delete Target gives the project text back byte for byte.
// RSCODE_XCODE_BUILD=1 RSCODE_XCODE_SCRATCH=<folder> [RSCODE_XCODE_SIM=<udid> for the test run] [RSCODE_PROOF_ONLY=<group names>]
//   bun test --timeout 10800000 port/extensions/xcode/test/targets-proof.test.ts
import { beforeAll, describe, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

beforeAll(async () => {
	const child = require('node:child_process').spawn('/usr/bin/true');
	await Promise.race([new Promise(resolve => child.on('close', resolve)), Bun.sleep(500)]);
});

const { load } = require('../lib/pbxproj');
const { TEMPLATES } = require('../lib/target-templates');
const { addTarget } = require('../lib/target-new');
const { deleteTarget } = require('../lib/target-delete');
const { newProject } = require('../lib/project-new');
const schemes = require('../lib/target-schemes');
const versioned = require('../lib/pbxversioned');
const exec = require('../lib/exec');

const SLOT = resolve(import.meta.dir, '../../../tools/infra/build-slot');
const { resultArgs, parseResults } = require('../lib/tests');
const ROOT = resolve(import.meta.dir, '../../../fixtures/swift');
const scratchRoot = process.env.RSCODE_XCODE_SCRATCH;
const sim = process.env.RSCODE_XCODE_SIM ?? '';
const only = (process.env.RSCODE_PROOF_ONLY ?? '').split(',').filter(Boolean);
const FIXTURES = [
	{ dir: 'ios-app', xcodeproj: 'JourneyApp.xcodeproj', host: 'JourneyApp', layout: 'classic' },
	{ dir: 'ios-groups', xcodeproj: 'GroupsApp.xcodeproj', host: 'GroupsApp', layout: 'synced' },
];
const FOLDER: Record<string, string> = { plugins: 'PlugIns', appclips: 'AppClips', watch: 'Watch', framework: 'Frameworks', extensionkit: 'Extensions' };
const GROUP_A = ['framework', 'staticLibrary', 'widget', 'widgetIntent', 'widgetLive', 'notificationService', 'notificationContent', 'share', 'action', 'intents', 'appIntents', 'appClip', 'unitTestXCTest', 'unitTestSwiftTesting', 'uiTest'];

async function build(args: string[], cwd: string) {
	const result = await exec.capture(SLOT, ['/usr/bin/xcodebuild', ...args], { cwd, maxBytes: 32 * 1024 * 1024 });
	if (result.code !== 0 || result.truncated) {
		throw new Error(`xcodebuild exited ${result.code}${result.truncated ? ' (output truncated)' : ''}\n${verdict(result)}\n${result.stderr.slice(-1800)}`);
	}
	return result;
}

// Ask Xcode where it put the products. Never assume a custom DerivedData location or a fixed configuration name.
async function products(project: string, scheme: string, destination: string) {
	const shown = await build(['-project', project, '-scheme', scheme, '-destination', destination, '-showBuildSettings', '-json'], dirname(project));
	const folder = JSON.parse(shown.stdout).find((entry: any) => entry.target === scheme)?.buildSettings.BUILT_PRODUCTS_DIR;
	if (!folder) throw new Error(`No BUILT_PRODUCTS_DIR for ${scheme}`);
	return folder;
}
const lines = (result: any) => `${result.stdout}\n${result.stderr}`.split('\n');
const verdict = (result: any) => lines(result).filter(line => /error:|\*\* .* \*\*/.test(line)).slice(-12).join('\n');
const warningsOf = (result: any, names: string[]) => [...new Set(lines(result).filter(line => /warning:/.test(line) && names.some(name => line.includes(`/${name}/`) || line.includes(`'${name}'`))))];
const simulator = 'generic/platform=iOS Simulator';

function copy(fixture: (typeof FIXTURES)[number], label: string) {
	const work = `${scratch}/${fixture.dir}-${label}`;
	cpSync(`${ROOT}/${fixture.dir}`, work, { recursive: true, filter: source => !/\/(build|DerivedData)(\/|$)/.test(source) && !source.endsWith('/project.yml') });
	const xcodeproj = `${work}/${fixture.xcodeproj}`;
	return { work, xcodeproj, file: `${xcodeproj}/project.pbxproj`, original: readFileSync(`${xcodeproj}/project.pbxproj`, 'utf8') };
}

async function add(w: ReturnType<typeof copy>, fixture: (typeof FIXTURES)[number], id: string, name: string, host: string | undefined) {
	const project = load(readFileSync(w.file, 'utf8'), w.xcodeproj);
	const added = addTarget(project, id, { name, host, layout: fixture.layout });
	writeFileSync(w.file, added.text);
	for (const item of added.files) {
		mkdirSync(dirname(item.path), { recursive: true });
		writeFileSync(item.path, item.content);
	}
	const reloaded = load(added.text, w.xcodeproj);
	const hostTarget = reloaded.targets.find((entry: any) => entry.name === (host ?? fixture.host));
	const hostRef = reloaded.objects[hostTarget.id].productReference;
	const read = async (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : undefined);
	for (const item of await schemes.forNewTarget({ project: reloaded, scheme: added.scheme, hostProduct: reloaded.objects[hostRef].path, read })) {
		mkdirSync(dirname(item.path), { recursive: true });
		writeFileSync(item.path, item.content);
	}
	return reloaded.objects[hostRef].path as string;
}

function deleteAll(w: ReturnType<typeof copy>, names: string[]) {
	for (const name of [...names].reverse()) {
		const project = load(readFileSync(w.file, 'utf8'), w.xcodeproj);
		writeFileSync(w.file, deleteTarget(project, project.targets.find((entry: any) => entry.name === name).id).text);
	}
	expect(readFileSync(w.file, 'utf8')).toBe(w.original);
}

const run = process.env.RSCODE_XCODE_BUILD === '1' && Boolean(scratchRoot) && existsSync('/usr/bin/xcodebuild');
const scratch = run ? mkdtempSync(`${realpathSync(scratchRoot!)}/targets-`) : '';
const wants = (group: string) => only.length === 0 || only.includes(group);

describe.skipIf(!run)('templates compile, embed and delete', () => {
	for (const fixture of FIXTURES) {
		test.skipIf(!wants('A'))(`${fixture.dir}: the embedded templates and the test bundles build together`, async () => {
			const w = copy(fixture, 'A');
			const names: string[] = [];
			let product = '';
			const spec = new Map<string, string>();
			for (const id of GROUP_A) {
				const name = `${id[0].toUpperCase()}${id.slice(1)}X`;
				product = await add(w, fixture, id, name, fixture.host);
				names.push(name);
				spec.set(id, name);
			}
			const list = await build(['-list', '-project', w.xcodeproj], w.work);
			for (const name of names) {
				expect(list.stdout).toContain(name);
			}
			const destination = sim ? `platform=iOS Simulator,id=${sim}` : simulator;
			const signing = sim ? ['CODE_SIGNING_ALLOWED=YES', 'CODE_SIGN_IDENTITY=-'] : ['CODE_SIGNING_ALLOWED=NO'];
			const result = await build(['-project', w.xcodeproj, '-scheme', fixture.host, '-destination', destination, ...signing, 'build-for-testing'], w.work);
			expect(verdict(result)).toContain('TEST BUILD SUCCEEDED');
			const folder = await products(w.xcodeproj, fixture.host, destination);
			const app = `${folder}/${product}`;
			for (const template of TEMPLATES.filter((item: any) => GROUP_A.includes(item.id) && item.embed && item.embed !== 'link')) {
				expect(readdirSync(`${app}/${FOLDER[template.embed]}`).join(',')).toContain(spec.get(template.id));
			}
			expect(readdirSync(folder).join(',')).toContain(`lib${spec.get('staticLibrary')}.a`);
			expect(warningsOf(result, names)).toEqual([]);
			if (sim) {
				const bundle = `${w.work}/Run.xcresult`;
				const tests = await build(['-project', w.xcodeproj, '-scheme', fixture.host, '-destination', destination, ...signing, '-parallel-testing-enabled', 'NO', '-resultBundlePath', bundle, 'test-without-building'], w.work);
				expect(verdict(tests)).toContain('TEST EXECUTE SUCCEEDED');
				const report = await exec.capture('/usr/bin/xcrun', resultArgs(bundle), { cwd: w.work });
				const passed = parseResults(report.stdout).filter((result: any) => result.result === 'passed').map((result: any) => result.id);
				for (const [id, method] of [['unitTestXCTest', 'testExample'], ['unitTestSwiftTesting', 'example'], ['uiTest', 'testLaunch']]) {
					const name = spec.get(id);
					expect(passed).toContain(`${name}/${name}/${method}()`);
				}
				console.log(`${fixture.dir} passed: ${passed.join(', ')}`);
			}
			deleteAll(w, names);
		}, 10800000);

		test.skipIf(!wants('B'))(`${fixture.dir}: the watchOS app, the command line tool and extra apps build on their own`, async () => {
			const watch = copy(fixture, 'watch');
			const watchProduct = await add(watch, fixture, 'watchApp', 'WatchX', fixture.host);
			const rw = await build(['-project', watch.xcodeproj, '-scheme', fixture.host, '-destination', simulator, 'CODE_SIGNING_ALLOWED=NO', 'build'], watch.work);
			expect(verdict(rw)).toContain('BUILD SUCCEEDED');
			expect(readdirSync(`${await products(watch.xcodeproj, fixture.host, simulator)}/${watchProduct}/Watch`).join(',')).toContain('WatchX');
			expect(warningsOf(rw, ['WatchX'])).toEqual([]);
			deleteAll(watch, ['WatchX']);

			const own = copy(fixture, 'own');
			await add(own, fixture, 'commandLineTool', 'ToolX', undefined);
			await add(own, fixture, 'iosAppSwiftUI', 'SwiftUIX', undefined);
			await add(own, fixture, 'iosAppUIKit', 'UIKitX', undefined);
			const tool = await build(['-project', own.xcodeproj, '-scheme', 'ToolX', '-destination', 'generic/platform=macOS', 'CODE_SIGNING_ALLOWED=NO', 'build'], own.work);
			expect(verdict(tool)).toContain('BUILD SUCCEEDED');
			expect(existsSync(`${await products(own.xcodeproj, 'ToolX', 'generic/platform=macOS')}/ToolX`)).toBe(true);
			for (const scheme of ['SwiftUIX', 'UIKitX']) {
				const result = await build(['-project', own.xcodeproj, '-scheme', scheme, '-destination', simulator, 'CODE_SIGNING_ALLOWED=NO', 'build'], own.work);
				expect(verdict(result)).toContain('BUILD SUCCEEDED');
				expect(existsSync(`${await products(own.xcodeproj, scheme, simulator)}/${scheme}.app`)).toBe(true);
				expect(warningsOf(result, [scheme])).toEqual([]);
			}
			deleteAll(own, ['ToolX', 'SwiftUIX', 'UIKitX']);
		}, 10800000);
	}

	for (const [scheme, name, template, method] of [
		['LibraryKit', 'LibraryTests', 'unitTestSwiftTesting', 'example'],
		['LogicTests', 'LogicTests', 'unitTestXCTest', 'testExample'],
	]) {
		test.skipIf(!sim || !wants('T'))(`standalone tests: ${name} in the ${scheme} scheme`, async () => {
			const fixture = FIXTURES[0];
			const w = copy(fixture, name);
			const host = scheme === name ? undefined : scheme;
			if (host) await add(w, fixture, 'framework', host, undefined);
			await add(w, fixture, template, name, host);
			const bundle = `${w.work}/Run.xcresult`;
			const result = await build(['-project', w.xcodeproj, '-scheme', scheme, '-destination', `platform=iOS Simulator,id=${sim}`, 'CODE_SIGN_IDENTITY=-', '-parallel-testing-enabled', 'NO', '-resultBundlePath', bundle, 'test'], w.work);
			expect(verdict(result)).toContain('TEST SUCCEEDED');
			const report = await exec.capture('/usr/bin/xcrun', resultArgs(bundle), { cwd: w.work });
			expect(parseResults(report.stdout)).toContainEqual(expect.objectContaining({ id: `${name}/${name}/${method}()`, result: 'passed' }));
			deleteAll(w, host ? [host, name] : [name]);
		}, 600000);
	}

	test.skipIf(!wants('C'))('a Core Data model with versions builds into a .momd with the right current version', async () => {
		const fixture = FIXTURES[0];
		const w = copy(fixture, 'C');
		const model = (extra: string) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<model type="com.apple.IDECoreDataModeler.DataModel" documentVersion="1.0" lastSavedToolsVersion="22222" systemVersion="23A344" minimumToolsVersion="Automatic" sourceLanguage="Swift" userDefinedModelVersionIdentifier="">\n    <entity name="Item" syncable="YES">\n        <attribute name="title" optional="YES" attributeType="String"/>${extra}\n    </entity>\n</model>\n`;
		const current = (name: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n\t<key>_XCCurrentVersionName</key>\n\t<string>${name}</string>\n</dict>\n</plist>\n`;
		const folder = `${w.work}/App/Store.xcdatamodeld`;
		const put = (file: string, text: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
		put(`${folder}/Store.xcdatamodel/contents`, model(''));
		put(`${folder}/Store 2.xcdatamodel/contents`, model('\n        <attribute name="done" optional="YES" attributeType="Boolean" usesScalarValueType="NO"/>'));
		put(`${folder}/.xccurrentversion`, current('Store 2.xcdatamodel'));
		let project = load(w.original, w.xcodeproj);
		const host = project.targets.find((entry: any) => entry.name === fixture.host);
		const first = versioned.addModel(project, { folder, versions: ['Store 2.xcdatamodel', 'Store.xcdatamodel'], current: 'Store 2.xcdatamodel', targetIds: [host.id] });
		writeFileSync(w.file, first.text);
		const args = ['-project', w.xcodeproj, '-scheme', fixture.host, '-destination', simulator, 'CODE_SIGNING_ALLOWED=NO', 'build'];
		const builtProducts = await products(w.xcodeproj, fixture.host, simulator);
		const entries = () => readdirSync(momd()).filter(name => !name.endsWith('.omo')).sort();
		const momd = () => `${builtProducts}/JourneyApp.app/Store.momd`;
		const read = async (file: string) => (await exec.capture('/usr/bin/plutil', ['-p', file], {})).stdout;
		expect(verdict(await build(args, w.work))).toContain('BUILD SUCCEEDED');
		expect(entries()).toEqual(['Store 2.mom', 'Store.mom', 'VersionInfo.plist']);
		expect(await read(`${momd()}/VersionInfo.plist`)).toContain('"NSManagedObjectModel_CurrentVersionName" => "Store 2"');
		// A third version arrives in the folder and becomes current: reconcile, as the file events do.
		put(`${folder}/Store 3.xcdatamodel/contents`, model('\n        <attribute name="note" optional="YES" attributeType="String"/>'));
		put(`${folder}/.xccurrentversion`, current('Store 3.xcdatamodel'));
		project = load(readFileSync(w.file, 'utf8'), w.xcodeproj);
		const group = Object.keys(project.objects).find(id => project.objects[id].isa === 'XCVersionGroup')!;
		writeFileSync(w.file, versioned.reconcile(project, group, { versions: ['Store 2.xcdatamodel', 'Store 3.xcdatamodel', 'Store.xcdatamodel'], current: 'Store 3.xcdatamodel' }).text);
		expect(verdict(await build(args, w.work))).toContain('BUILD SUCCEEDED');
		expect(entries()).toEqual(['Store 2.mom', 'Store 3.mom', 'Store.mom', 'VersionInfo.plist']);
		expect(await read(`${momd()}/VersionInfo.plist`)).toContain('"NSManagedObjectModel_CurrentVersionName" => "Store 3"');
		project = load(readFileSync(w.file, 'utf8'), w.xcodeproj);
		writeFileSync(w.file, versioned.removeModel(project, group).text);
		expect(readFileSync(w.file, 'utf8')).toBe(w.original);
	}, 10800000);

	for (const template of ['iosAppSwiftUI', 'iosAppUIKit', 'macApp', 'framework', 'commandLineTool']) {
		test.skipIf(!wants('P'))(`new project from ${template} builds`, async () => {
			const work = `${scratch}/new-${template}`;
			const made = newProject({ name: 'Fresh', template, organization: 'dev.example', projectFolder: `${work}/Fresh` });
			mkdirSync(`${work}/Fresh/Fresh.xcodeproj`, { recursive: true });
			writeFileSync(`${made.xcodeproj}/project.pbxproj`, made.text);
			for (const item of made.files) {
				mkdirSync(dirname(item.path), { recursive: true });
				writeFileSync(item.path, item.content);
			}
			const mac = template === 'macApp' || template === 'commandLineTool';
			const result = await build(['-project', made.xcodeproj, '-scheme', 'Fresh', '-destination', mac ? 'generic/platform=macOS' : 'generic/platform=iOS Simulator', 'CODE_SIGNING_ALLOWED=NO', 'build'], `${work}/Fresh`);
			expect(verdict(result)).toContain('BUILD SUCCEEDED');
			expect(warningsOf(result, ['Fresh'])).toEqual([]);
		}, 10800000);
	}
});
