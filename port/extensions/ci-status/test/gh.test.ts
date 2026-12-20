import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fakeSpawn, enoent, SIGNED_OUT, RATE_LIMITED } from './fake-gh';
const { createGh, classify, LogFormatter, cutToBytes, MESSAGES, RUNS_JQ } = require('../lib/gh');

const repo = { host: 'github.com', owner: 'example-org', name: 'widgets' };
const fixture = (name: string) => readFileSync(join(import.meta.dir, 'fixtures', name), 'utf8');

test('runs of a branch are one gh api call with the branch encoded, pull requests left out and the fields trimmed', async () => {
	const fake = fakeSpawn(() => ({ stdout: fixture('runs-branch.json') }));
	const gh = createGh({ spawn: fake.spawn, ghPath: '/opt/gh', cwd: '/w' });
	expect(JSON.parse(await gh.listRuns(repo, { branch: 'feature/login', perPage: 5 })).length).toBe(3);
	expect(fake.calls[0].file).toBe('/opt/gh');
	expect(fake.calls[0].args).toEqual(['api', 'repos/example-org/widgets/actions/runs?per_page=5&exclude_pull_requests=true&branch=feature%2Flogin', '--jq', RUNS_JQ]);
	// gh prompts for nothing, and no token passes through the arguments.
	expect(fake.calls[0].env.GH_PROMPT_DISABLED).toBe('1');
	expect(fake.calls[0].args.join(' ')).not.toMatch(/token/i);
});

test('jobs, the default branch, re-run and cancel call gh with the repository', async () => {
	const fake = fakeSpawn(args => ({ stdout: args.includes('.default_branch') ? 'main\n' : '[]' }));
	const gh = createGh({ spawn: fake.spawn });
	await gh.listJobs(repo, 9001);
	expect(await gh.defaultBranch(repo)).toBe('main');
	await gh.rerunFailed(repo, 9001);
	await gh.cancel({ ...repo, host: 'git.example.com' }, 9003);
	expect(fake.calls.map(call => call.args.slice(0, 4))).toEqual([
		['api', 'repos/example-org/widgets/actions/runs/9001/jobs?per_page=100', '--jq', fake.calls[0].args[3]],
		['api', 'repos/example-org/widgets', '--jq', '.default_branch'],
		['run', 'rerun', '9001', '--failed'],
		['run', 'cancel', '9003', '-R'],
	]);
	expect(fake.calls[3].args.at(-1)).toBe('git.example.com/example-org/widgets');
});

test('a missing gh says so and how to get it', async () => {
	const gh = createGh({ spawn: fakeSpawn(() => ({ error: enoent() })).spawn });
	const error = await gh.listRuns(repo).catch((e: any) => e);
	expect([error.kind, error.message]).toEqual(['missing', 'GitHub CLI (gh) was not found. Install it to see CI runs.']);
});

test('a gh that is not signed in asks for a sign-in', async () => {
	const gh = createGh({ spawn: fakeSpawn(() => SIGNED_OUT).spawn });
	const error = await gh.listRuns(repo).catch((e: any) => e);
	expect([error.kind, error.message]).toEqual(['signedOut', MESSAGES.signedOut]);
	expect(classify({ code: 1, stderr: 'gh: Bad credentials (HTTP 401)' }).kind).toBe('signedOut');
});

test('the rate limit, a log of a running job and other failures are told apart', () => {
	expect(classify(RATE_LIMITED).kind).toBe('rateLimited');
	expect(classify({ code: 1, stderr: 'gh: You have exceeded a secondary rate limit (HTTP 429)' }).kind).toBe('rateLimited');
	expect(classify({ code: 1, stderr: 'run 9003 is still in progress; logs will be available when it is complete\n' })).toMatchObject({ kind: 'inProgress', message: 'run 9003 is still in progress; logs will be available when it is complete' });
	expect(classify({ code: 1, stderr: 'gh: Not Found (HTTP 404)' }).kind).toBe('notFound');
	expect(classify({ code: 1, stderr: 'some hint\ngh: Resource not accessible by integration (HTTP 403)\n' })).toMatchObject({ kind: 'failed', message: 'Resource not accessible by integration (HTTP 403)' });
	expect(classify({ code: 2, stderr: '' }).message).toBe('gh exited with code 2');
});

test('a log streams formatted, chunks split inside lines and characters', async () => {
	const bytes = Buffer.from(fixture('log.txt'));
	const chunks = [bytes.subarray(0, 7), bytes.subarray(7, 100), bytes.subarray(100, 101), bytes.subarray(101)];
	const fake = fakeSpawn(() => ({ stdout: chunks }));
	const texts: string[] = [];
	const result = await createGh({ spawn: fake.spawn }).streamLog(repo, { runId: 9001, jobId: 7001, failed: true }, { maxBytes: 1e6, onText: (text: string) => texts.push(text) });
	expect(result).toEqual({ truncated: false });
	expect(fake.calls[0].args).toEqual(['run', 'view', '--job', '7001', '--log-failed', '-R', 'example-org/widgets']);
	expect(texts.join('')).toBe(["=== build (macos) \u203a Set up job ===", "Current runner version: '2.300.0'", '\u25b8 Operating System', 'macOS', '', '=== build (macos) \u203a Run tests ===', 'swift test', 'Error: Process completed with exit code 1.', ''].join('\n'));
});

test('a log longer than the cap stops gh at a line end and says it was cut', async () => {
	const line = 'job\tstep\t2026-03-01T16:00:10.0000000Z 0123456789\n';
	const fake = fakeSpawn(() => ({ stdout: Array.from({ length: 1000 }, () => line) }));
	let text = '';
	const result = await createGh({ spawn: fake.spawn }).streamLog(repo, { runId: 9001 }, { maxBytes: 100, onText: (chunk: string) => (text += chunk) });
	expect(result).toEqual({ truncated: true });
	expect(fake.calls[0].args).toEqual(['run', 'view', '9001', '--log', '-R', 'example-org/widgets']);
	expect(fake.killed()).toBe(1);
	expect(Buffer.byteLength(text)).toBeLessThanOrEqual(100);
	expect(text.endsWith('0123456789\n')).toBe(true);
});

test('a failed log download rejects with gh\'s reason', async () => {
	const fake = fakeSpawn(() => ({ code: 1, stderr: 'run 9003 is still in progress; logs will be available when it is complete' }));
	const error = await createGh({ spawn: fake.spawn }).streamLog(repo, { runId: 9003 }, { maxBytes: 100, onText: () => {} }).catch((e: any) => e);
	expect(error.kind).toBe('inProgress');
});

test('a cut keeps whole characters and whole lines', () => {
	expect(cutToBytes('ab\ncd\u00e9f', 6)).toBe('ab\n');
	expect(cutToBytes('abc\u00e9', 4)).toBe('abc');
	expect(cutToBytes('abc', 0)).toBe('');
	const formatter = new LogFormatter();
	expect(formatter.push('plain line without prefix\nrest')).toBe('plain line without prefix\n');
	expect(formatter.end()).toBe('rest\n');
});
