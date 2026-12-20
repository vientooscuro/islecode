import { expect, test } from 'bun:test';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const root = join(import.meta.dir, '../../..');

/** A checkout with the script, `extensions` as port/product.json's list, and a `curl` and `unzip` that serve `files` without the network. */
function checkout(extensions: object[], files: Record<string, string>) {
	const tmp = mkdtempSync(join(tmpdir(), 'fetch-builtins-'));
	const write = (path: string, content: string) => {
		mkdirSync(dirname(join(tmp, path)), { recursive: true });
		writeFileSync(join(tmp, path), content);
	};
	for (const path of ['port/tools/build/fetch-builtin-extensions', 'port/tools/build/c-family-owner.js', 'port/tools/lib/vscode-src.sh']) {
		mkdirSync(dirname(join(tmp, path)), { recursive: true });
		cpSync(join(root, path), join(tmp, path));
	}
	write('upstream/product.json', '{}');
	write('port/product.json', JSON.stringify({ portBuiltInExtensions: extensions }));
	Object.entries(files).forEach(([path, content]) => write(`vsix/extension/${path}`, content));
	write('bin/curl', `#!/usr/bin/env bash\n[[ $2 == -o ]] && echo vsix >"$3" || echo '{"downloads":{"universal":"https://example.invalid/x.vsix"}}'\n`);
	write('bin/unzip', `#!/usr/bin/env bash\ncp -R '${tmp}/vsix/extension' "\${@: -1}/"\n`);
	['curl', 'unzip'].forEach(name => chmodSync(join(tmp, 'bin', name), 0o755));
	const fetch = (target: string) => Bun.spawnSync(['bash', join(tmp, 'port/tools/build/fetch-builtin-extensions'), join(tmp, 'out'), target], {
		env: { ...process.env, VSCODE_SRC: 'upstream', PATH: `${join(tmp, 'bin')}:${process.env.PATH}` },
	});
	return { fetch, out: join(tmp, 'out'), remove: () => rmSync(tmp, { recursive: true, force: true }) };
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

test("SweetPad's error reporting endpoint is removed, and a bundle without it is refused", () => {
	const extension = { name: 'sweetpad.sweetpad', version: '1.0.0' };
	const bundle = (dsn: string) => ({ 'package.json': '{"version":"1.0.0"}', 'out/extension.js': `this.dsn=\`${dsn}\`,run()` });
	const known = checkout([extension], bundle('https://0a1b@o12.ingest.us.sentry.io/345'));
	for (const _ of [1, 2]) {
		expect(known.fetch('darwin-arm64').exitCode).toBe(0);
		expect(readFileSync(join(known.out, 'sweetpad.sweetpad/out/extension.js'), 'utf8')).toBe('this.dsn=``,run()');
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
}, 60_000); // Eight runs of the script, over the default 5 s on a loaded machine.

test('swift-vscode and vscode-clangd take their vscode from the shared owner of C files, and a bundle with another text is refused', () => {
	const cases = [
		{ name: 'swiftlang.swift-vscode', file: 'dist/src/extension.js', side: 'sourcekit', rest: '', patched: '' },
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
			expect(readFileSync(join(known.out, name, dirname(file), 'c-family-owner.js'), 'utf8')).toBe(readFileSync(join(root, 'port/tools/build/c-family-owner.js'), 'utf8'));
		}
		known.remove();
		const moved = checkout([extension], { 'package.json': '{"version":"1.0.0"}', [file]: rest ? 'var a=require("vscode");start()' : "var a=require('vscode')" });
		for (const _ of [1, 2]) {
			expect(moved.fetch('darwin-arm64').exitCode).not.toBe(0);
			expect(existsSync(join(moved.out, name))).toBe(false);
		}
		moved.remove();
	}
}, 60_000);
