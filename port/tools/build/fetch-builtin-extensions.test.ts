import { expect, setDefaultTimeout, test } from 'bun:test';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const root = join(import.meta.dir, '../../..');

// A test runs the script up to eight times, over the default 5 s on a loaded machine.
setDefaultTimeout(60_000);

/** The hash of the VSIX the `curl` of `checkout` serves. */
const vsix = new Bun.CryptoHasher('sha256').update('vsix\n').digest('hex');

/** A checkout with the script, `extensions` as port/product.json's list, and a `curl` and `unzip` that serve `files` without the network. */
function checkout(extensions: object[], files: Record<string, string>) {
	const tmp = mkdtempSync(join(tmpdir(), 'fetch-builtins-'));
	const write = (path: string, content: string) => {
		mkdirSync(dirname(join(tmp, path)), { recursive: true });
		writeFileSync(join(tmp, path), content);
	};
	for (const path of ['port/tools/build/fetch-builtin-extensions', 'port/tools/build/c-family-owner.js', 'port/tools/build/swift-restart.js', 'port/tools/build/swift-bsp.js', 'port/tools/build/sweetpad-cli.js', 'port/tools/build/sweetpad-config.js', 'port/tools/build/sweetpad-index.js', 'port/tools/build/sweetpad-build.js', 'port/tools/build/sweetpad-setup.js', 'port/tools/build/sweetpad-tests.js', 'port/tools/build/sweetpad-destination.js', 'port/tools/build/sweetpad-reports.js', 'port/tools/build/sweetpad-progress.js', 'port/tools/build/sweetpad-xcode.js', 'port/tools/lib/vscode-src.sh']) {
		mkdirSync(dirname(join(tmp, path)), { recursive: true });
		cpSync(join(root, path), join(tmp, path));
	}
	write('upstream/product.json', '{}');
	write('port/product.json', JSON.stringify({ portBuiltInExtensions: extensions.map(extension => ({ sha256: vsix, ...extension })) }));
	Object.entries(files).forEach(([path, content]) => write(`vsix/extension/${path}`, content));
	// Logs its arguments. The file after -o gets the archive a file URL names, or a VSIX; without -o it is Open VSX's answer.
	write('bin/curl', `#!/usr/bin/env bash\necho "$*" >>'${tmp}/curl.log'\nurl=\${@: -1}\nwhile [[ $# -gt 0 && $1 != -o ]]; do shift; done\nif [[ $# -eq 0 ]]; then echo '{"downloads":{"universal":"https://example.invalid/x.vsix"}}'; elif [[ $url == file://* ]]; then cp "\${url#file://}" "$2"; else echo vsix >"$2"; fi\n`);
	write('bin/unzip', `#!/usr/bin/env bash\ncp -R '${tmp}/vsix/extension' "\${@: -1}/"\n`);
	['curl', 'unzip'].forEach(name => chmodSync(join(tmp, 'bin', name), 0o755));
	const fetch = (target: string) => Bun.spawnSync(['bash', join(tmp, 'port/tools/build/fetch-builtin-extensions'), join(tmp, 'out'), target], {
		env: { ...process.env, VSCODE_SRC: 'upstream', PATH: `${join(tmp, 'bin')}:${process.env.PATH}` },
	});
	return { tmp, fetch, out: join(tmp, 'out'), remove: () => rmSync(tmp, { recursive: true, force: true }) };
}

test('an extension with platforms is fetched for those targets only', () => {
	const { fetch, out, remove } = checkout([{ name: 'a.mac', version: '1.0.0', platforms: ['darwin'] }, { name: 'a.all', version: '1.0.0' }], { 'package.json': '{"version":"1.0.0"}' });
	expect(fetch('linux-x64').exitCode).toBe(0);
	expect([existsSync(join(out, 'a.mac')), existsSync(join(out, 'a.all'))]).toEqual([false, true]);
	expect(fetch('darwin-arm64').exitCode).toBe(0);
	expect(existsSync(join(out, 'a.mac'))).toBe(true);
	remove();
});

test("activation events and configuration defaults of port/product.json replace the manifest's", () => {
	const manifest = { version: '1.0.0', activationEvents: ['*'], contributes: { commands: [], configurationDefaults: { 'a.kept': 1, 'a.enable': true } } };
	const extension = { name: 'a.b', version: '1.0.0', activationEvents: ['onLanguage:c', 'workspaceContains:*.x/y z'], configurationDefaults: { 'a.enable': false } };
	const { fetch, out, remove } = checkout([extension], { 'package.json': JSON.stringify(manifest) });
	// The second run finds the version in place and patches again.
	for (const _ of [1, 2]) {
		expect(fetch('linux-x64').exitCode).toBe(0);
		expect(JSON.parse(readFileSync(join(out, 'a.b/package.json'), 'utf8'))).toEqual({
			version: '1.0.0', activationEvents: extension.activationEvents, contributes: { commands: [], configurationDefaults: { 'a.kept': 1, 'a.enable': false } },
		});
	}
	remove();
});

// The bundle's two questions to the CLI, its version and its path, and the Tools view's check, as 0.2.21 has them.
const lookup = [
	'function zy(){let e=V(`debugger.cliPath`)?.trim();if(e)return e}',
	'async function Tf(){try{let e=(await q({command:`sweetpad`,args:[`--version`],cwd:null})).trim();return e.length>0?e:void 0}catch{return}}',
	'async function Ef(){try{let e=(await q({command:`which`,args:[`sweetpad`],cwd:null})).trim();return e.length>0?e:void 0}catch{return}}\n',
	'async function tools(e){return await q({command:e.check.command,args:e.check.args,cwd:null}),!0}\n',
].join('');
// What it writes to bsp.json for the build server, and its test controller.
const config = 'function jd(e){return{workspacePath:e.workspacePath,projectPath:Md(e.workspacePath,e.xcworkspace),developerDir:e.developerDir,scheme:e.scheme,configuration:e.configuration,destinationPlatform:e.destinationPlatform,derivedDataPath:e.derivedDataPath,logPath:Id(e.workspacePath),buildArgs:e.buildArgs}}\n';
const manager = 'var Tw=class{controller;constructor(e){this.controller=f.tests.createTestController(`sweetpad`,`SweetPad`)}};\n';
const build = 'var Build=class{async buildApp(e,t){let n=0,r=0,i=wp({workspaceRoot:t.workspaceRoot}),a=V(`build.arch`);let m=this.diagnostics.beginBuild({});try{await e.execute({command:`xcodebuild`,args:[`-scheme`,t.scheme]})}finally{m.flush()}await Jp()}async cleanCommand(){}};\n';
const destination = 'var Status=class{constructor(f){this.item=f.window.createStatusBarItem(`sweetpad.destinations.statusBar`,f.StatusBarAlignment.Left,0)}};\n';
const scheme = 'var Scheme=class{constructor(f,m){this.buildManager=m,this.item=f.window.createStatusBarItem(`sweetpad.build.statusBar`,f.StatusBarAlignment.Left,0)}};\n';
// The login shell's environment without Electron's variables, for each tool it runs.
const shellEnvironment = 'const Rd=new Set([`ELECTRON_RUN_AS_NODE`]);function Jd(e){let t={};for(let[n,r]of Object.entries(e))Rd.has(n)||(t[n]=r);return t}\n';
// Its activation's repair of buildServer.json, and the function its builds write a missing one with.
const repair = 'async function Vp(e){try{if(!e.config)return}catch(t){G.warn(`Failed to repair stale buildServer.json`,{workspaceRoot:e.workspaceRoot,error:t})}}async function Hp(e){}\n';
const rest = config + manager + build + repair + destination + scheme + shellEnvironment;
const dsn = 'this.dsn=`https://0a1b@o12.ingest.us.sentry.io/345`;';

test("SweetPad's error reporting endpoint is removed, and a bundle without it is refused", () => {
	const extension = { name: 'sweetpad.sweetpad', version: '1.0.0' };
	const bundle = (dsn: string) => ({ 'package.json': '{"version":"1.0.0"}', 'out/extension.js': `this.dsn=\`${dsn}\`,run()${lookup}${rest}` });
	const known = checkout([extension], bundle('https://0a1b@o12.ingest.us.sentry.io/345'));
	for (const _ of [1, 2]) {
		expect(known.fetch('darwin-arm64').exitCode).toBe(0);
		expect(readFileSync(join(known.out, 'sweetpad.sweetpad/out/extension.js'), 'utf8')).toStartWith('this.dsn=``,run()');
	}
	known.remove();

	const moved = checkout([extension], bundle('https://reports.example.invalid/345'));
	for (const _ of [1, 2]) {
		expect(moved.fetch('darwin-arm64').exitCode).not.toBe(0);
		expect(existsSync(join(moved.out, 'sweetpad.sweetpad'))).toBe(false);
	}
	moved.remove();
});

test("lldb-dap registers no URI handler, the rest of the statement stays, and a bundle with another text is refused", () => {
	const extension = { name: 'llvm-vs-code-extensions.lldb-dap', version: '1.0.0' };
	const bundle = (handler: string) => ({ 'package.json': '{"version":"1.0.0"}', 'out/lldb-dap.vsix': 'the stock extension', 'out/extension.js': `class A{constructor(){this.push(v.window.registerTreeDataProvider("m",new g),${handler}),t(e)}}` });
	const known = checkout([extension], bundle('v.window.registerUriHandler(new $e)'));
	for (const _ of [1, 2]) {
		expect(known.fetch('darwin-arm64').exitCode).toBe(0);
		const patched = readFileSync(join(known.out, extension.name, 'out/extension.js'), 'utf8');
		expect(patched).toBe('class A{constructor(){this.push(v.window.registerTreeDataProvider("m",new g)),t(e)}}');
		// Parses without running.
		new Bun.Transpiler({ loader: 'js' }).transformSync(patched);
	}
	// The package holds its own stock copy, with the handler.
	expect(existsSync(join(known.out, extension.name, 'out/lldb-dap.vsix'))).toBe(false);
	known.remove();

	for (const handler of ['v.window.registerUriHandler(makeHandler())', 'v.window.registerUriHandler(new a),w.registerUriHandler(b)', 'nothing()']) {
		const moved = checkout([extension], bundle(handler));
		for (const _ of [1, 2]) {
			expect(moved.fetch('darwin-arm64').exitCode).not.toBe(0);
			expect(existsSync(join(moved.out, extension.name))).toBe(false);
		}
		moved.remove();
	}
});

test('swift-vscode and vscode-clangd take their vscode from the shared owner of C files, and a bundle with another text is refused', () => {
	const cases = [
		{
			name: 'swiftlang.swift-vscode', file: 'dist/src/extension.js', side: 'sourcekit',
			rest: 'class F{initialize(){this.subscriptions.push(this.client.onRequest(Vu.WorkspaceFoldersRequest.type,()=>this.folders.map(hL)))}}async function p(){return lr("xcrun",["--find","swift"],{env:te.swiftEnvironmentVariables})}',
			patched: 'class F{initialize(){this.subscriptions.push(require(`./swift-bsp.js`)(this.client),this.client.onRequest(Vu.WorkspaceFoldersRequest.type,()=>this.folders.map(hL)))}}async function p(){return lr("xcrun",["--find","swift"],{env:{...process.env,...te.swiftEnvironmentVariables}})}',
		},
		{
			name: 'llvm-vs-code-extensions.vscode-clangd', file: 'out/bundle.js', side: 'clangd',
			rest: 'async function f(t){let i=!1;if(W.workspace.getConfiguration("clangd").get("enable")&&(r=await _l.create(t.globalStoragePath,e),r&&t.subscriptions.push(r),i=g()),i){}}',
			patched: 'async function f(t){let i=!1;if(require("./c-family-owner.js").start(),W.workspace.getConfiguration("clangd").get("enable")&&(i=g()),i){}}',
		},
	];
	for (const { name, file, side, rest, patched } of cases) {
		const extension = { name, version: '1.0.0' };
		const known = checkout([extension], { 'package.json': '{"version":"1.0.0"}', [file]: `var a=require("vscode"),b=m(require("vscode"));${rest}` });
		for (const _ of [1, 2]) {
			expect(known.fetch('darwin-arm64').exitCode).toBe(0);
			const bundle = readFileSync(join(known.out, name, file), 'utf8');
			const vscode = `require("./c-family-owner.js").vscodeFor("${side}")`;
			expect(bundle).toBe(`var a=${vscode},b=m(${vscode});${patched}`);
			new Bun.Transpiler({ loader: 'js' }).transformSync(bundle);
			for (const helper of ['c-family-owner.js', 'swift-restart.js', ...(side === 'sourcekit' ? ['swift-bsp.js', 'sweetpad-config.js'] : [])]) {
				expect(readFileSync(join(known.out, name, dirname(file), helper), 'utf8')).toBe(readFileSync(join(root, 'port/tools/build', helper), 'utf8'));
			}
		}
		known.remove();
		const moved = checkout([extension], { 'package.json': '{"version":"1.0.0"}', [file]: rest ? 'var a=require("vscode");start()' : "var a=require('vscode')" });
		for (const _ of [1, 2]) {
			expect(moved.fetch('darwin-arm64').exitCode).not.toBe(0);
			expect(existsSync(join(moved.out, name))).toBe(false);
		}
		moved.remove();
	}
});

test('the CLI lookup of SweetPad asks for the configured and the bundled CLI before PATH, and a bundle where it moved is refused', async () => {
	const extension = { name: 'sweetpad.sweetpad', version: '1.0.0' };
	const files = (code: string) => ({ 'package.json': '{"version":"1.0.0"}', 'out/extension.js': dsn + rest + code });
	const known = checkout([extension], files(lookup));
	for (const _ of [1, 2]) {
		expect(known.fetch('darwin-arm64').exitCode).toBe(0);
	}
	const bundle = readFileSync(join(known.out, 'sweetpad.sweetpad/out/extension.js'), 'utf8');
	expect(existsSync(join(known.out, 'sweetpad.sweetpad/out/sweetpad-cli.js'))).toBe(true);
	// Runs the patched code with `installed` as the only commands of the login shell.
	const ask = async (installed: Record<string, string>, bundled?: string, setting?: string) => {
		const ran: string[] = [];
		const q = async ({ command, args }: { command: string; args: string[] }) => {
			const output = command === 'which' ? installed[args[0]] : 'sweetpad 1';
			if (!output) {
				throw new Error('exit 1');
			}
			if (command !== 'which') {
				ran.push(command);
			}
			return `${output}\n`;
		};
		const helper = () => (configured?: string) => configured ?? bundled;
		const { version, path, tools } = new Function('q', 'V', 'require', `${bundle};return{version:Tf,path:Ef,tools}`).call({}, q, () => setting, helper);
		await version();
		await tools({ id: 'sweetpad-cli', check: { command: 'sweetpad', args: [] } });
		await tools({ id: 'brew', check: { command: 'brew', args: [] } });
		return { found: await path(), ran };
	};
	const onPath = { sweetpad: '/usr/bin/sweetpad' };
	expect(await ask(onPath, '/bundled', '/configured')).toEqual({ found: '/configured', ran: ['/configured', '/configured', 'brew'] });
	expect(await ask(onPath, '/bundled')).toEqual({ found: '/bundled', ran: ['/bundled', '/bundled', 'brew'] });
	expect(await ask(onPath)).toEqual({ found: '/usr/bin/sweetpad', ran: ['/usr/bin/sweetpad', '/usr/bin/sweetpad', 'brew'] });
	expect(await ask({})).toEqual({ found: undefined, ran: ['sweetpad', 'sweetpad', 'brew'] });
	known.remove();

	for (const moved of [lookup.replace('`which`', '`command`'), lookup.replace('debugger.cliPath', 'cliPath'), lookup.replace('e.check.command', 'e.command'), lookup + lookup]) {
		const changed = checkout([extension], files(moved));
		const run = changed.fetch('darwin-arm64');
		expect([run.exitCode === 0, run.stderr.toString()]).toEqual([false, expect.stringContaining('CLI lookup')]);
		expect(existsSync(join(changed.out, 'sweetpad.sweetpad'))).toBe(false);
		changed.remove();
	}
});

test("SweetPad's buttons on a test are on its own tests only", () => {
	const manifest = { version: '1.0.0', contributes: { menus: { 'testing/item/context': [{ command: 'sweetpad.testing.selectTarget', group: 'context@1' }], 'view/title': [{ command: 'a' }] } } };
	const { fetch, out, remove } = checkout([{ name: 'sweetpad.sweetpad', version: '1.0.0' }], { 'package.json': JSON.stringify(manifest), 'out/extension.js': dsn + lookup + rest });
	for (const _ of [1, 2]) {
		expect(fetch('darwin-arm64').exitCode).toBe(0);
		expect(JSON.parse(readFileSync(join(out, 'sweetpad.sweetpad/package.json'), 'utf8')).contributes.menus).toEqual({
			'testing/item/context': [{ command: 'sweetpad.testing.selectTarget', group: 'context@1', when: 'controllerId == sweetpad' }], 'view/title': [{ command: 'a' }],
		});
	}
	remove();
});

test("SweetPad's build server gets its own derived data folder and its test controller asks the port's, and a bundle where either moved is refused", async () => {
	const extension = { name: 'sweetpad.sweetpad', version: '1.0.0' };
	const files = (code: string) => ({ 'package.json': '{"version":"1.0.0"}', 'out/extension.js': dsn + lookup + code });
	const known = checkout([extension], files(rest));
	for (const _ of [1, 2]) {
		expect(known.fetch('darwin-arm64').exitCode).toBe(0);
	}
	const out = join(known.out, 'sweetpad.sweetpad/out');
	for (const helper of ['sweetpad-config.js', 'sweetpad-index.js', 'sweetpad-build.js', 'sweetpad-setup.js', 'c-family-owner.js', 'swift-restart.js', 'sweetpad-tests.js', 'sweetpad-destination.js', 'sweetpad-reports.js', 'sweetpad-progress.js', 'sweetpad-xcode.js']) {
		expect(readFileSync(join(out, helper), 'utf8')).toBe(readFileSync(join(root, 'port/tools/build', helper), 'utf8'));
	}
	const helpers: Record<string, unknown> = {
		'./sweetpad-index.js': Object.assign((path: string | null, container: string) => `index of ${path} ${container}`, { buildArgs: (args: string[]) => [...args, 'one'] }),
		'./sweetpad-tests.js': (vscode: string, manager: object) => [vscode, manager],
		'./sweetpad-destination.js': Object.assign((vscode: object, item: object) => [vscode, item], { scheme: (...args: unknown[]) => args }),
		'./sweetpad-reports.js': 'subscribe',
		'./sweetpad-xcode.js': require('./sweetpad-xcode.js'),
		'./sweetpad-setup.js': (...args: unknown[]) => setUp.push(args),
	};
	const setUp: unknown[] = [];
	const { jd, Tw, Status, Scheme, Vp, Hp, Jd } = new Function('Md', 'Id', 'f', 'require', `${readFileSync(join(out, 'extension.js'), 'utf8')};return{jd,Tw,Status,Scheme,Vp,Hp,Jd}`)
		.call({}, (workspace: string, container: string) => `${workspace}/${container}`, () => 'log', 'vscode', (name: string) => helpers[name]);
	const written = { workspacePath: '/w', projectPath: '/w/App.xcodeproj', developerDir: '/x', scheme: 'App', configuration: 'Debug', destinationPlatform: null, derivedDataPath: 'index of /dd /w/App.xcodeproj', logPath: 'log', buildArgs: ['own'] };
	expect(jd({ ...written, xcworkspace: 'App.xcodeproj', derivedDataPath: '/dd' })).toEqual({ ...written, buildArgs: ['own', 'one'] });
	const state = { workspaceRoot: '/w' };
	await Vp(state);
	expect(setUp).toEqual([[Hp, state]]);
	// The Xcode selected in the app wins over the login shell's, for the build server and each tool.
	const { DEVELOPER_DIR, RSCODE_XCODE_APP } = process.env;
	const shell = { PATH: '/bin', DEVELOPER_DIR: '/Applications/Xcode.app/Contents/Developer', ELECTRON_RUN_AS_NODE: '1' };
	try {
		delete process.env.RSCODE_XCODE_APP;
		expect(Jd(shell)).toEqual({ PATH: '/bin', DEVELOPER_DIR: shell.DEVELOPER_DIR });
		Object.assign(process.env, { RSCODE_XCODE_APP: '/Applications/Xcode26.app', DEVELOPER_DIR: '/Applications/Xcode26.app/Contents/Developer' });
		expect(Jd(shell)).toEqual({ PATH: '/bin', DEVELOPER_DIR: '/Applications/Xcode26.app/Contents/Developer' });
	} finally {
		for (const [key, value] of Object.entries({ DEVELOPER_DIR, RSCODE_XCODE_APP })) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
	const made = new Tw({});
	expect(made.controller).toEqual(['vscode', made]);
	const vscode = { window: { createStatusBarItem: (...args: unknown[]) => args }, StatusBarAlignment: { Left: 1 } };
	expect(new Scheme(vscode, 'manager').item).toEqual([vscode, ['sweetpad.build.statusBar', 1, 0], 'manager', 'subscribe']);
	expect(new Status(vscode).item).toEqual([vscode, ['sweetpad.destinations.statusBar', 1, 0]]);
	known.remove();

	for (const [helper, moved] of [
		['sweetpad-index.js', config.replace('derivedDataPath:e.', 'derivedData:e.') + manager],
		['sweetpad-index.js', config + rest],
		['sweetpad-build.js', config + manager + build.replace('flush', 'finish')],
		['sweetpad-setup.js', rest.replace('error:t})}}async function', 'error:t})}}function')],
		['sweetpad-destination.js', rest.replace('sweetpad.destinations.statusBar', 'other')],
		['sweetpad-destination.js', rest + destination.replace('Status=', 'Other=')],
		['sweetpad-progress.js', rest.replace('e.execute(', 'e.executeOther(')],
		['sweetpad-reports.js', rest.replace('sweetpad.build.statusBar', 'elsewhere')],
		['sweetpad-tests.js', config + build + repair + destination + scheme + shellEnvironment + manager.replace('`SweetPad`', '`Tests`')],
		['sweetpad-tests.js', rest + manager.replace('Tw', 'Tx')],
		['sweetpad-xcode.js', rest.replace('let t={};for(', 'let t={};for await(')],
	]) {
		const changed = checkout([extension], files(moved));
		const run = changed.fetch('darwin-arm64');
		expect([run.exitCode === 0, run.stderr.toString()]).toEqual([false, expect.stringContaining(`the text to patch for ${helper} moved`)]);
		expect(existsSync(join(changed.out, 'sweetpad.sweetpad'))).toBe(false);
		changed.remove();
	}
});

test('a previously cached SweetPad destination wrapper gains the managers without nesting status items', () => {
	const cached = destination.replace('this.item=', 'this.item=require(`./sweetpad-destination.js`)(f,').replace(',0)}', ',0))}');
	const { fetch, out, remove } = checkout([{ name: 'sweetpad.sweetpad', version: '1.0.0' }], {
		'package.json': '{"version":"1.0.0"}', 'out/extension.js': dsn + lookup + rest.replace(destination, cached),
	});
	try {
		expect(fetch('darwin-arm64').exitCode).toBe(0);
		const text = readFileSync(join(out, 'sweetpad.sweetpad/out/extension.js'), 'utf8');
		expect(text).toContain('StatusBarAlignment.Left,0),this.destinationsManager)');
		expect(text.match(/require\(.\.\/sweetpad-destination\.js.\)/g)).toHaveLength(2);
		expect(text).toContain('this.buildManager,require(`./sweetpad-reports.js`)');
	} finally {
		remove();
	}
});

test('SweetPad syncs the index before the restart only on build success', async () => {
	const { fetch, out, remove } = checkout([{ name: 'sweetpad.sweetpad', version: '1.0.0' }], { 'package.json': '{"version":"1.0.0"}', 'out/extension.js': dsn + lookup + rest });
	try {
		expect(fetch('darwin-arm64').exitCode).toBe(0);
		const events: unknown[] = [];
		const load = (name: string) => {
			if (name === 'vscode') return { workspace: { isTrusted: true } };
			if (name === './sweetpad-progress.js') return require(name);
			return (...args: unknown[]) => events.push([name, ...args]);
		};
		const code = readFileSync(join(out, 'sweetpad.sweetpad/out/extension.js'), 'utf8');
		const Build = new Function('require', 'wp', 'V', 'Jp', `${code};return Build`).call({}, load, () => '/dd', () => undefined, () => events.push('restart'));
		const instance = new Build();
		instance.diagnostics = { beginBuild: () => ({ flush: () => events.push('flush') }) };
		const task = { execute() {} };
		const options = { workspaceRoot: '/project', shouldClean: true };
		await instance.buildApp(task, options);
		expect(events.splice(0)).toEqual(['flush', ['./sweetpad-build.js', options, '/dd', true], 'restart']);
		await expect(instance.buildApp({ ...task, execute() { throw Error('cancelled'); } }, options)).rejects.toThrow('cancelled');
		expect(events).toEqual(['flush']);
	} finally {
		remove();
	}
});

/** A `download` of port/product.json: an archive at `<tmp>/<version>.tar.gz` laid out as SweetPad's, with a file too many. */
function packCli(tmp: string, version: string) {
	const [source, archive] = [join(tmp, `cli-${version}`), join(tmp, `${version}.tar.gz`)];
	mkdirSync(join(source, 'licenses/lzraven'), { recursive: true });
	writeFileSync(join(source, 'sweetpad'), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
	symlinkSync('/etc/passwd', join(source, 'sweetpad-dap'));
	writeFileSync(join(source, 'licenses/lzraven/LICENSE'), 'license');
	writeFileSync(join(source, 'extra'), '');
	expect(Bun.spawnSync(['tar', '-czf', archive, '-C', source, 'sweetpad', 'sweetpad-dap', 'licenses', 'extra']).exitCode).toBe(0);
	const sha256 = new Bun.CryptoHasher('sha256').update(readFileSync(archive)).digest('hex');
	return { folder: 'cli', version, url: `file://${archive}`, sha256, files: ['sweetpad', 'licenses'], links: { 'sweetpad-dap': 'sweetpad' }, platforms: ['darwin'] };
}

test("an extension's download is unpacked only with its pinned hash, for its platforms, and only the files named", () => {
	const { tmp, out, fetch, remove } = checkout([], { 'package.json': '{"version":"1.0.0"}' });
	const declare = (download: object) => writeFileSync(join(tmp, 'port/product.json'), JSON.stringify({ portBuiltInExtensions: [{ name: 'a.b', version: '1.0.0', sha256: vsix, download }] }));
	const cli = join(out, 'a.b/cli');
	const first = packCli(tmp, '2.0.0');

	declare({ ...first, sha256: '0'.repeat(64) });
	const refused = fetch('darwin-arm64');
	expect([refused.exitCode === 0, refused.stderr.toString()]).toEqual([false, expect.stringContaining(first.sha256)]);
	expect(existsSync(cli)).toBe(false);
	declare({ ...first, sha256: undefined });
	const unpinned = fetch('darwin-arm64');
	expect([unpinned.exitCode === 0, unpinned.stderr.toString()]).toEqual([false, expect.stringContaining('no sha256')]);
	expect(existsSync(cli)).toBe(false);

	declare(first);
	expect(fetch('linux-x64').exitCode).toBe(0);
	expect([existsSync(join(out, 'a.b')), existsSync(cli)]).toEqual([true, false]);

	expect(fetch('darwin-arm64').exitCode).toBe(0);
	expect(readdirSync(cli).sort()).toEqual(['licenses', 'sweetpad', 'sweetpad-dap']);
	expect(statSync(join(cli, 'sweetpad')).mode & 0o777).toBe(0o755);
	expect([lstatSync(join(cli, 'sweetpad-dap')).isSymbolicLink(), readlinkSync(join(cli, 'sweetpad-dap'))]).toEqual([true, 'sweetpad']);
	expect(readFileSync(join(cli, 'licenses/lzraven/LICENSE'), 'utf8')).toBe('license');

	// In place: not downloaded again. A new pin: replaced as a whole.
	rmSync(join(tmp, '2.0.0.tar.gz'));
	expect(fetch('darwin-arm64').exitCode).toBe(0);
	writeFileSync(join(cli, 'stale'), '');
	declare(packCli(tmp, '2.1.0'));
	expect(fetch('darwin-arm64').exitCode).toBe(0);
	expect([readFileSync(join(cli, 'sweetpad'), 'utf8'), existsSync(join(cli, 'stale'))]).toEqual(['#!/bin/sh\necho 2.1.0\n', false]);
	remove();
});

test('a cached SweetPad CLI gets its Rust notices offline and rejects another pin or a damaged notice', () => {
	const product = JSON.parse(readFileSync(join(root, 'port/product.json'), 'utf8'));
	const { name, version, download } = product.portBuiltInExtensions.find((item: any) => item.name === 'sweetpad.sweetpad');
	const { fetch, out, remove, tmp } = checkout([{ name, version }], { 'package.json': JSON.stringify({ version }), 'out/extension.js': dsn + lookup + rest });
	try {
		const resource = 'port/tools/build/sweetpad-cli-NOTICE.txt';
		for (const path of [resource, 'port/tools/build/sweetpad-bsp.js', 'port/tools/build/sweetpad-launch.sh']) cpSync(join(root, path), join(tmp, path));
		expect(fetch('darwin-arm64').exitCode).toBe(0);
		const extensions = join(tmp, 'port/product.json');
		const pin = (cli: typeof download) => {
			writeFileSync(extensions, JSON.stringify({ portBuiltInExtensions: [{ name, version, sha256: vsix, download: cli }] }));
			writeFileSync(join(out, `.${name}.sha256`), `${vsix} ${cli.sha256}\n`);
		};
		const cli = join(out, name, download.folder);
		const notice = join(cli, 'NOTICE.txt');
		mkdirSync(join(cli, 'licenses/lzraven'), { recursive: true });
		writeFileSync(join(cli, 'licenses/lzraven/LICENSE'), 'original');
		writeFileSync(join(cli, 'sweetpad'), 'binary');
		const requests = () => readFileSync(join(tmp, 'curl.log'), 'utf8');
		const before = requests();
		pin(download);
		expect(fetch('darwin-arm64').exitCode).toBe(0);
		const text = readFileSync(join(root, resource), 'utf8');
		expect(readFileSync(notice, 'utf8')).toBe(text);
		expect([statSync(join(cli, 'launch')).mode & 0o777, existsSync(join(cli, '../out/sweetpad-bsp.js'))]).toEqual([0o755, true]);
		expect(text).toStartWith(`SweetPad CLI ${download.version}\nArchive SHA-256 ${download.sha256}\n`);
		writeFileSync(notice, 'stale');
		expect(fetch('darwin-x64').exitCode).toBe(0);
		expect(readFileSync(notice, 'utf8')).toBe(text);
		expect(readFileSync(join(cli, 'licenses/lzraven/LICENSE'), 'utf8')).toBe('original');
		for (const change of [{ version: '99' }, { sha256: '0'.repeat(64) }]) {
			pin({ ...download, ...change });
			expect(fetch('darwin-arm64').exitCode).not.toBe(0);
		}
		pin(download);
		writeFileSync(join(tmp, resource), text.slice(0, 180));
		expect(fetch('darwin-arm64').exitCode).not.toBe(0);
		expect(requests()).toBe(before);
	} finally {
		remove();
	}
});

test('an extension without a pinned hash for the target is refused', () => {
	for (const sha256 of [null, { 'linux-x64': vsix }]) {
		const { fetch, out, remove } = checkout([{ name: 'a.b', version: '1.0.0', sha256 }], { 'package.json': '{"version":"1.0.0"}' });
		const run = fetch('darwin-arm64');
		expect([run.exitCode === 0, run.stderr.toString()]).toEqual([false, expect.stringContaining('a.b 1.0.0: no sha256 for darwin-arm64')]);
		expect(existsSync(join(out, 'a.b'))).toBe(false);
		remove();
	}
	const { fetch, remove } = checkout([{ name: 'a.b', version: '1.0.0', sha256: { 'linux-x64': vsix } }], { 'package.json': '{"version":"1.0.0"}' });
	expect(fetch('linux-x64').exitCode).toBe(0);
	remove();
});

test('a folder of the right version is kept only when it came from the pinned hash', () => {
	const { tmp, fetch, out, remove } = checkout([{ name: 'a.b', version: '1.0.0' }], { 'package.json': '{"version":"1.0.0"}' });
	const planted = join(out, 'a.b/planted');
	const plant = () => {
		mkdirSync(join(out, 'a.b'), { recursive: true });
		writeFileSync(join(out, 'a.b/package.json'), '{"version":"1.0.0"}');
		writeFileSync(planted, '');
	};
	// No record of its hash, as a folder from before the records.
	plant();
	expect(fetch('darwin-arm64').exitCode).toBe(0);
	expect(existsSync(planted)).toBe(false);
	// With its record it stays, and the record is not in the extension, so it does not ship.
	plant();
	expect(fetch('darwin-arm64').exitCode).toBe(0);
	expect([existsSync(planted), readdirSync(join(out, 'a.b')).sort()]).toEqual([true, ['package.json', 'planted']]);
	// Another pin of the same version: not what is in place, and the download does not match it either.
	writeFileSync(join(tmp, 'port/product.json'), JSON.stringify({ portBuiltInExtensions: [{ name: 'a.b', version: '1.0.0', sha256: 'f'.repeat(64) }] }));
	expect(fetch('darwin-arm64').exitCode).not.toBe(0);
	remove();
});

test('every request stays on HTTPS, its redirects included', () => {
	const { tmp, fetch, remove } = checkout([], { 'package.json': '{"version":"1.0.0"}' });
	writeFileSync(join(tmp, 'port/product.json'), JSON.stringify({ portBuiltInExtensions: [{ name: 'a.b', version: '1.0.0', sha256: vsix, download: packCli(tmp, '2.0.0') }] }));
	expect(fetch('darwin-arm64').exitCode).toBe(0);
	const requests = readFileSync(join(tmp, 'curl.log'), 'utf8').trim().split('\n');
	expect(requests.length).toBe(3);
	for (const request of requests) {
		expect(request).toContain('--proto =https --proto-redir =https');
	}
	remove();
});

test('port/product.json pins every extension on every target a package is built for', () => {
	const product = JSON.parse(readFileSync(join(root, 'port/product.json'), 'utf8'));
	for (const { name, sha256, platforms, download } of product.portBuiltInExtensions) {
		const targets = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-arm64', 'win32-x64'].filter(target => platforms?.includes(target.split('-')[0]) ?? true);
		for (const target of targets) {
			expect([name, target, typeof sha256 === 'string' ? sha256 : sha256?.[target]]).toEqual([name, target, expect.stringMatching(/^[0-9a-f]{64}$/)]);
		}
		if (download) {
			expect(download.sha256).toMatch(/^[0-9a-f]{64}$/);
		}
	}
});

test('a package without a file its manifest names is fetched again when in place, and refused when the VSIX lacks it', () => {
	const manifest = JSON.stringify({ version: '1.0.0', main: './src/extension' });
	const whole = checkout([{ name: 'a.b', version: '1.0.0' }], { 'package.json': manifest, 'src/extension.js': '' });
	expect(whole.fetch('linux-x64').exitCode).toBe(0);
	// As an extraction that dropped the subfolders left it (rscode#1187).
	rmSync(join(whole.out, 'a.b/src'), { recursive: true });
	expect(whole.fetch('linux-x64').exitCode).toBe(0);
	expect(existsSync(join(whole.out, 'a.b/src/extension.js'))).toBe(true);
	whole.remove();

	const partial = checkout([{ name: 'a.b', version: '1.0.0' }], { 'package.json': manifest });
	const run = partial.fetch('linux-x64');
	expect([run.exitCode === 0, run.stderr.toString()]).toEqual([false, expect.stringContaining('a.b 1.0.0: package.json names ./src/extension, which the VSIX does not hold')]);
	partial.remove();
});
