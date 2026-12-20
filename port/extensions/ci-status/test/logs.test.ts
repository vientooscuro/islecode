import { expect, test } from 'bun:test';
const { LogStore, logLocation, parseLogQuery, formatBytes } = require('../lib/logs');
const { GhError } = require('../lib/gh');

const repo = { host: 'github.com', owner: 'example-org', name: 'widgets' };
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

/** A gh whose log stream the test drives. */
function fakeGh() {
	const streams: any[] = [];
	return {
		streams,
		streamLog: (r: any, request: any, options: any) => new Promise((resolve, reject) => streams.push({ repo: r, request, options, resolve, reject })),
	};
}

function timers() {
	const pending = new Map<number, () => void>();
	let next = 1;
	return { pending, setTimeout: (fn: () => void) => (pending.set(next, fn), next++), clearTimeout: (id: number) => void pending.delete(id), run: () => [...pending.entries()].forEach(([id, fn]) => (pending.delete(id), fn())) };
}

test('a log document names the run and job and carries what to fetch', () => {
	const location = logLocation({ repo, runId: 9001, jobId: 7001, failed: true, title: 'CI #57 - build (macos/arm64)' });
	expect(location.path).toBe('/CI #57 - build (macos arm64) (Failed Steps).log');
	expect(parseLogQuery(location.query)).toEqual({ repo, runId: '9001', jobId: '7001', failed: true });
	expect(parseLogQuery(logLocation({ repo, runId: 9001, title: 'CI #57' }).query)).toEqual({ repo, runId: '9001', jobId: undefined, failed: false });
});

test('a log streams into its document, updates are throttled, and the end tells the editor once more', async () => {
	const gh = fakeGh();
	const clock = timers();
	const fired: string[] = [];
	const store = new LogStore({ gh, fire: (key: string) => fired.push(key), maxBytes: () => 1000, timers: clock });
	const { query } = logLocation({ repo, runId: 9001, jobId: 7001, title: 'CI #57' });
	expect(store.text('k', query)).toBe('Loading log...\n');
	expect(gh.streams.length).toBe(1);
	expect(gh.streams[0].request).toMatchObject({ runId: '9001', jobId: '7001', failed: false });
	expect(gh.streams[0].options.maxBytes).toBe(1000);
	gh.streams[0].options.onText('line 1\n');
	gh.streams[0].options.onText('line 2\n');
	expect(clock.pending.size).toBe(1);
	expect(store.text('k', query)).toBe('line 1\nline 2\n\n[Loading...]\n');
	clock.run();
	expect(fired).toEqual(['k']);
	gh.streams[0].resolve({ truncated: false });
	await flush();
	expect(fired).toEqual(['k', 'k']);
	expect(store.text('k', query)).toBe('line 1\nline 2\n');
	// The second read starts no second download.
	expect(gh.streams.length).toBe(1);
});

test('a log cut at the cap says so and how to see the rest', async () => {
	const gh = fakeGh();
	const store = new LogStore({ gh, fire: () => {}, maxBytes: () => 10 * 1024 * 1024, timers: timers() });
	const { query } = logLocation({ repo, runId: 1, title: 'x' });
	store.text('k', query);
	gh.streams[0].options.onText('a\n');
	gh.streams[0].resolve({ truncated: true });
	await flush();
	expect(store.text('k', query)).toBe('a\n\n[Log truncated at 10 MB. The whole log: Open in Browser, or raise rscode.ciStatus.logMaxSizeMB.]\n');
	expect(formatBytes(512 * 1024)).toBe('512 KB');
});

test('a log of a running job, or a failed download, says why in the document', async () => {
	const gh = fakeGh();
	const store = new LogStore({ gh, fire: () => {}, maxBytes: () => 100, timers: timers() });
	const { query } = logLocation({ repo, runId: 1, title: 'x' });
	store.text('a', query);
	store.text('b', query);
	gh.streams[0].reject(new GhError('inProgress', 'run 1 is still in progress; logs will be available when it is complete'));
	gh.streams[1].reject(new GhError('signedOut', 'GitHub CLI is not signed in. Sign in to see CI runs.'));
	await flush();
	expect(store.text('a', query)).toBe('run 1 is still in progress; logs will be available when it is complete\n\nThe log of a running job is in the browser (Open in Browser).\n');
	expect(store.text('b', query)).toBe('Could not load the log: GitHub CLI is not signed in. Sign in to see CI runs.\n');
});

test('closing a document stops its download and frees its text', async () => {
	const gh = fakeGh();
	const store = new LogStore({ gh, fire: () => {}, maxBytes: () => 100, timers: timers() });
	const { query } = logLocation({ repo, runId: 1, title: 'x' });
	store.text('k', query);
	const { signal } = gh.streams[0].options;
	store.close('k');
	expect(signal.aborted).toBe(true);
	expect(store.logs.size).toBe(0);
	store.text('k', query);
	expect(gh.streams.length).toBe(2);
});
