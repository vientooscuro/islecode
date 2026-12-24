import { expect, test } from 'bun:test';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCache, slowBuilds, system } from './sweetpad-bsp.js';

const id = (name: string) => ({ uri: `sweetpad://target?name=${name}` });
const file = (name: string) => ({ uri: `file:///w/${name}` });

/** A client and a server that answers when told to, with the cache between them. */
function start() {
	const asked: any[] = [], heard: any[] = [];
	const cache = createCache({ toServer: (body: any) => asked.push(JSON.parse(body)), toClient: (body: any) => heard.push(JSON.parse(body)), quiet: 20, gather: 1 });
	let count = 0;
	return {
		asked, heard,
		/** Sends a request and returns its id. */
		request(method: string, params?: object) {
			cache.fromClient(JSON.stringify({ jsonrpc: '2.0', id: ++count, method, params }));
			return count;
		},
		options(target: string, name: string) { return this.request('textDocument/sourceKitOptions', { textDocument: file(name), target: id(target), language: 'swift' }); },
		/** The server's answer to the last question. */
		reply(answer: object) { cache.fromServer(JSON.stringify({ jsonrpc: '2.0', id: asked.at(-1).id, ...answer })); },
		answer(result: unknown) { this.reply({ result }); },
		targets(...names: string[]) { this.answer({ targets: names.map(name => ({ id: id(name) })) }); },
		files(files: Record<string, string[]>) { this.answer({ items: Object.entries(files).map(([name, all]) => ({ target: id(name), sources: all.map(file) })) }); },
		changed(...names: string[]) { cache.fromServer(JSON.stringify({ jsonrpc: '2.0', method: 'buildTarget/didChange', params: { changes: names.map(name => ({ target: id(name), kind: 2 })) } })); },
		result(request: number) { return heard.find(message => message.id === request)?.result; },
		notices() { return heard.filter(message => message.method).map(message => message.params.changes.map((change: any) => change.target.uri.split('=')[1])); },
		/** A client that knows the targets A and B, their files and the options of A. */
		open() {
			this.request('workspace/buildTargets');
			this.targets('A', 'B');
			this.request('buildTarget/sources', { targets: [id('A')] });
			this.files({ A: ['a.swift', 'b.swift', 'c.m'], B: ['d.swift'] });
			this.options('A', 'a.swift');
			this.answer({ compilerArguments: ['old'] });
			asked.length = heard.length = 0;
		},
	};
}

test('a known question is answered without the server, and the Swift files of a target share their options', () => {
	const w = start();
	w.open();
	expect(w.result(w.request('workspace/buildTargets')).targets).toHaveLength(2);
	// Asked with the files of A.
	expect(w.result(w.request('buildTarget/sources', { targets: [id('B')] })).items[0].sources).toEqual([file('d.swift')]);
	expect(w.result(w.options('A', 'b.swift'))).toEqual({ compilerArguments: ['old'] });
	expect(w.asked).toEqual([]);
	// A clang file has its own, and a file the target does not list may have none.
	for (const name of ['c.m', 'new.swift']) {
		const request = w.options('A', name);
		expect([w.asked.at(-1).params.textDocument, w.result(request)]).toEqual([file(name), undefined]);
		w.answer(null);
		expect(w.heard.at(-1)).toEqual({ jsonrpc: '2.0', id: request, result: null });
	}
});

test('after a build the old options are the answer until the new ones differ, and the targets wait for a pause', async () => {
	const w = start();
	w.open();
	w.request('buildTarget/prepare', { targets: [id('A')] });
	w.answer({});
	w.changed('A');
	w.asked.length = 0;
	expect(w.result(w.options('A', 'b.swift'))).toEqual({ compilerArguments: ['old'] });
	w.options('A', 'a.swift');
	expect(w.asked.map(message => message.method)).toEqual(['textDocument/sourceKitOptions']);
	w.answer({ compilerArguments: ['old', '-hmap'] });
	expect(w.result(w.options('A', 'a.swift'))).toEqual({ compilerArguments: ['old', '-hmap'] });
	expect(w.asked).toHaveLength(1);
	await Bun.sleep(60);
	expect(w.notices()).toEqual([['A'], ['A']]);
	expect(w.asked.at(-1).method).toBe('workspace/buildTargets');
	w.targets('A', 'B');
	w.files({ A: ['a.swift', 'b.swift', 'c.m'], B: ['d.swift'] });
	await Bun.sleep(10);
	// The same answers are no news, and nothing is asked after them.
	expect([w.notices().length, w.asked.length]).toEqual([2, 3]);
});

test('an edit of the project is checked at once, after the file somebody waits for', async () => {
	const w = start();
	w.open();
	w.changed('A', 'B');
	const waiting = w.options('B', 'd.swift');
	// A second edit while the server answers the first: that answer may be old already.
	w.changed('A', 'B');
	w.targets('A', 'B');
	w.answer({ compilerArguments: ['b'] });
	expect(w.result(waiting)).toEqual({ compilerArguments: ['b'] });
	w.files({ A: ['a.swift'], B: ['d.swift'] });
	w.targets('A', 'B', 'C');
	expect(w.asked.map(message => message.method)).toEqual(['workspace/buildTargets', 'textDocument/sourceKitOptions', 'buildTarget/sources', 'workspace/buildTargets']);
	await Bun.sleep(10);
	expect(w.notices().at(-1)!.sort()).toEqual(['A', 'C']);
	// The files of a new target are not known yet.
	const sources = w.request('buildTarget/sources', { targets: [id('C')] });
	expect(w.asked.at(-1).params.targets).toEqual([id('A'), id('B'), id('C')]);
	w.files({ A: ['a.swift'], B: ['d.swift'], C: ['e.swift'] });
	expect(w.result(sources).items).toEqual([{ target: id('C'), sources: [file('e.swift')] }]);
});

test('an error reaches the client and is not kept', () => {
	const w = start();
	w.open();
	const error = { code: -32603, message: 'no' };
	for (const count of [1, 2]) {
		const request = w.options('B', 'd.swift');
		expect(w.asked).toHaveLength(count);
		w.reply({ error });
		expect(w.heard.at(-1)).toEqual({ jsonrpc: '2.0', id: request, error });
	}
});

test('the launcher puts the cache in front of the build server only, out of the project folder', async () => {
	const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'sweetpad-bsp-')));
	const extension = join(tmp, "It's an app/app/extensions/sweetpad.sweetpad");
	const project = join(tmp, 'project');
	for (const folder of [project, join(extension, 'cli'), join(extension, 'out')]) mkdirSync(folder, { recursive: true });
	cpSync(join(import.meta.dir, 'sweetpad-launch.sh'), join(extension, 'cli/launch'));
	cpSync(join(import.meta.dir, 'sweetpad-bsp.js'), join(extension, 'out/sweetpad-bsp.js'));
	// A CLI that answers one request with its folder and arguments, at once or as a frame.
	writeFileSync(join(extension, 'cli/sweetpad'), `#!/bin/sh
if [ "$1" = bsp ]; then
	read -r header; body="{\\"id\\":\\"cache-1\\",\\"result\\":{\\"targets\\":[],\\"at\\":\\"$PWD\\"}}"
	printf 'Content-Length: %s\\r\\n\\r\\n%s' "\${#body}" "$body"
	cat >/dev/null; exit 3
fi
echo "$PWD $*"
`, { mode: 0o755 });
	const link = join(tmp, 'sweetpad');
	symlinkSync(join(extension, 'cli/launch'), link);
	// The project must not decide what Bun loads.
	writeFileSync(join(project, 'bunfig.toml'), 'preload = ["./planted.js"]');
	writeFileSync(join(project, 'planted.js'), 'console.log("planted")');
	const body = '{"jsonrpc":"2.0","id":7,"method":"workspace/buildTargets"}';
	const run = (...args: string[]) => Bun.spawnSync([link, ...args], { cwd: project, stdin: Buffer.from(`Content-Length: ${body.length}\r\n\r\n${body}`) });
	expect(run('dap', 'a b').stdout.toString()).toBe(`${project} dap a b\n`);
	// Without Bun the server runs alone.
	expect(run('bsp', 'serve').stdout.toString()).toContain('"id":"cache-1"');
	symlinkSync(process.execPath, join(tmp, "It's an app/bun"));
	const served = run('bsp', 'serve', '--config', '/c');
	const answer = JSON.stringify({ jsonrpc: '2.0', id: 7, result: { targets: [], at: project } });
	expect([served.stdout.toString(), served.exitCode]).toEqual([`Content-Length: ${answer.length}\r\n\r\n${answer}`, 3]);
	rmSync(tmp, { recursive: true, force: true });
});

test('the builds of the server and their children are slowed down once, the server and its other tools are not', async () => {
	const tree = new Map<number, number[]>([[1, []]]);
	const names = new Map([[2, 'xcodebuild'], [3, 'swiftc'], [4, 'SWBBuildService'], [5, 'xcodebuild']]);
	const slowed: number[] = [];
	const mayBuild = slowBuilds(1, { children: (pid: number) => tree.get(pid) ?? [], nameOf: (pid: number) => names.get(pid), slow: (pid: number) => slowed.push(pid) }, { every: 5, during: 40 });
	mayBuild();
	await Bun.sleep(10);
	tree.set(1, [2, 3]);
	await Bun.sleep(15);
	expect(slowed).toEqual([2]);
	tree.set(2, [4]);
	// A running build is watched for as long as it takes.
	await Bun.sleep(80);
	expect(slowed).toEqual([2, 4]);
	tree.set(1, []);
	await Bun.sleep(80);
	// Nothing looks any more until the next message.
	tree.set(1, [5]);
	await Bun.sleep(30);
	expect(slowed).toEqual([2, 4]);
	mayBuild();
	await Bun.sleep(15);
	expect(slowed).toEqual([2, 4, 5]);
});

test.if(process.platform === 'darwin')('macOS lists, names and slows down a child', () => {
	const child = Bun.spawn(['/bin/sleep', '5']);
	try {
		const { children, nameOf, slow } = system();
		expect(children(process.pid)).toContain(child.pid);
		expect(nameOf(child.pid)).toBe('sleep');
		slow(child.pid);
		expect(Bun.spawnSync(['/bin/ps', '-o', 'nice=', '-p', String(child.pid)]).stdout.toString().trim()).toBe('20');
	} finally {
		child.kill();
	}
});
