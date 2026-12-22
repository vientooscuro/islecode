import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The whole flow over a local fake GitHub API: a stand-in gh asks it over HTTP and answers as gh does.
const { createGh } = require('../lib/gh');
const { createLocator } = require('../lib/locate');
const { FailureStore } = require('../lib/failures');
const { parseRun, parseJobs } = require('../lib/model');

const scratch = mkdtempSync(join(tmpdir(), 'ci-flow-'));
const git = async (args: string[]) => {
	const run = Bun.spawnSync(['git', '-C', scratch, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args]);
	if (!run.success) throw new Error(run.stderr.toString());
	return run.stdout.toString();
};
const repo = { host: 'github.com', owner: 'example-org', name: 'widgets' };
const requests: { path: string; match: string | null }[] = [];
let sha = '';
let server: ReturnType<typeof Bun.serve>;

const raw = (id: number, extra: object = {}) => ({ id, run_id: id, name: 'CI', workflow_id: 5, run_number: id, run_attempt: 1, status: 'completed', conclusion: 'failure', head_branch: 'feature', head_sha: sha, path: '.github/workflows/ci.yml', event: 'push', ...extra });
const rawJob = (id: number, conclusion = 'failure') => ({ id, run_id: 1, run_attempt: 1, name: 'test', status: 'completed', conclusion, steps: [{ number: 2, name: 'Unit tests', status: 'completed', conclusion }] });
const FILLER = `2026-01-02T03:04:05.0000000Z ${'x'.repeat(1000)}\n`.repeat(100);

function route(request: Request) {
	const url = new URL(request.url);
	const path = url.pathname + url.search;
	requests.push({ path, match: request.headers.get('if-none-match') });
	if (url.pathname.endsWith('/logs')) {
		const id = Number(url.pathname.split('/').at(-2));
		if (id === 403) return new Response('{"message":"Must have admin rights to Repository."}', { status: 403 });
		if (id === 404) return new Response('BlobNotFound', { status: 404 });
		if (id === 502) return new Response('Bad gateway', { status: 502 });
		if (id === 410) return new Response('Gone', { status: 410 });
		if (id === 100) return new Response('2026-01-02T03:04:06.0Z src/main.rs:2:1: error: at the very end\n');
		return new Response('##[group]Run cargo test\ncargo test\n##[endgroup]\nerror[E0425]: cannot find value `x`\n --> src/main.rs:2:5\n##[error]Process completed with exit code 101.\n');
	}
	if (url.pathname === '/repos/example-org/widgets') return new Response('main\n');
	if (url.pathname.endsWith('/workflows/5/runs')) {
		const etag = url.searchParams.has('branch') ? 'W/"main"' : 'W/"all"';
		if (request.headers.get('if-none-match') === etag) return new Response(null, { status: 304 });
		return Response.json(url.searchParams.has('branch') ? [raw(50, { head_branch: 'main', head_sha: 'b'.repeat(40) })] : [raw(1)], { headers: { etag } });
	}
	if (url.pathname.endsWith('/jobs')) return Response.json([rawJob(500)]);
	return new Response('{"message":"Not Found"}', { status: 404 });
}

beforeAll(async () => {
	await git(['init', '-q']);
	Bun.spawnSync(['mkdir', '-p', join(scratch, 'src'), join(scratch, '.github/workflows')]);
	writeFileSync(join(scratch, 'src/main.rs'), 'fn main() {\n    x\n}\n');
	writeFileSync(join(scratch, '.github/workflows/ci.yml'), 'jobs:\n  test:\n    steps:\n      - name: Unit tests\n        run: cargo test\n');
	await git(['add', '-A']);
	await git(['commit', '-qm', 'one']);
	sha = (await git(['rev-parse', 'HEAD'])).trim();
	writeFileSync(join(scratch, 'src/main.rs'), '// new\nfn main() {\n    x\n}\n');
	server = Bun.serve({ port: 0, fetch: route });
	writeFileSync(
		join(scratch, 'gh'),
		`#!${process.execPath}
const args = process.argv.slice(2);
const include = args.includes('--include');
const header = args.includes('-H') ? args[args.indexOf('-H') + 1] : undefined;
const path = args.find(arg => arg.startsWith('repos/'));
if (path.endsWith('/logs') && !args.includes('--allow-escape-sequences')) {
	process.stderr.write('the response contains terminal escape sequences; pass --allow-escape-sequences to output it anyway\\n');
	process.exit(1);
}
const response = await fetch('http://localhost:${server.port}/' + path, { headers: header ? { 'if-none-match': header.split(': ')[1] } : {} });
if (include) process.stdout.write('HTTP/2.0 ' + response.status + '\\r\\n' + (response.headers.get('etag') ? 'Etag: ' + response.headers.get('etag') + '\\r\\n' : '') + '\\r\\n');
if (response.status === 304) {
	process.stderr.write('unexpected end of JSON input\\n', () => process.exit(1));
} else if (!response.ok) {
	process.stderr.write('gh: HTTP ' + response.status + '\\n', () => process.exit(1));
} else {
	// Generate the bulk of the log in the child so the reader's RSS excludes HTTP server buffers.
	async function write(chunk) {
		if (!process.stdout.write(chunk)) await new Promise(resolve => process.stdout.once('drain', resolve));
	}
	if (path.endsWith('/jobs/100/logs')) {
		const filler = Buffer.from(${JSON.stringify(FILLER)});
		for (let i = 0; i < 1000; i++) await write(filler);
	}
	for await (const chunk of response.body ?? []) await write(chunk);
}
`,
	);
	chmodSync(join(scratch, 'gh'), 0o755);
});
afterAll(() => {
	server.stop(true);
	rmSync(scratch, { recursive: true, force: true });
});

let clock = 0;
const store = () => {
	const gh = createGh({ cwd: scratch, ghPath: join(scratch, 'gh') });
	return new FailureStore({ gh, git, locator: createLocator({ git, folder: scratch }), now: () => clock });
};
const analyze = (failures: any, id: number) => failures.analyze(repo, parseRun(raw(1)), parseJobs([rawJob(id)])[0]);

test('a failed job: its causes, the line in the working tree, the history and the command; asked once', async () => {
	const failures = store();
	const result = await analyze(failures, 500);
	expect(result).toMatchObject({ step: 'Unit tests', exitCode: 101, label: 'also fails on main', command: 'cargo test', error: undefined });
	expect(result.causes[0]).toMatchObject({ message: 'cannot find value `x`', location: { status: 'ok', line: 3, repoPath: 'src/main.rs' } });
	const before = requests.length;
	await analyze(failures, 500);
	expect(requests.length).toBe(before);
});

test('later history is asked with the ETag, and a 304 keeps the answer', async () => {
	const failures = store();
	await analyze(failures, 500);
	clock += 10 * 60_000;
	requests.length = 0;
	const result = await analyze(failures, 501);
	expect(result.label).toBe('also fails on main');
	expect(requests.filter(request => request.path.includes('/workflows/5/runs')).map(request => request.match)).toEqual(['W/"all"', 'W/"main"']);
});

test('403, 404 and 410 say why there is no log', async () => {
	const failures = store();
	expect((await analyze(failures, 403)).error).toBe('GitHub does not let this account read the log.');
	for (const id of [404, 410]) {
		expect((await analyze(failures, id)).error).toBe('The log has expired or was deleted.');
	}
});

test('a read that may work later is not asked again by a redraw, only after a while or a new look', async () => {
	const failures = store();
	const logs = () => requests.filter(request => request.path.endsWith('/502/logs')).length;
	requests.length = 0;
	expect((await analyze(failures, 502)).error).toStartWith('Could not read the log:');
	await analyze(failures, 502);
	expect([failures.get(502).retry, logs()]).toEqual([true, 1]);
	clock += 2 * 60_000;
	expect(failures.get(502)).toBeUndefined();
	await analyze(failures, 502);
	failures.cancel({ jobId: 502 });
	await analyze(failures, 502);
	expect(logs()).toBe(3);
});

test('a 100 MB log is read through, and cancelling stops the download', async () => {
	const failures = store();
	const before = process.memoryUsage().rss;
	const result = await analyze(failures, 100);
	expect(result.causes.map((cause: any) => cause.message)).toEqual(['at the very end']);
	expect(process.memoryUsage().rss - before).toBeLessThan(150 * 1024 * 1024);
	const other = store();
	const reading = analyze(other, 100);
	setTimeout(() => other.cancel({ jobId: 100 }), 50);
	await expect(reading).rejects.toThrow('Cancelled');
	expect(other.get(100)).toBeUndefined();
}, 30_000);
