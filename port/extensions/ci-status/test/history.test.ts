import { expect, test } from 'bun:test';

const { verdict, verdictLabel } = require('../lib/history');

const job = (conclusion: string, attempt = 1, name = 'test') => ({ name, attempt, conclusion, state: conclusion === 'success' ? 'success' : 'failure' });
const item = (id: number, extra: object = {}) => ({ id, sha: `sha${id}`, attempt: 1, status: 'completed', conclusion: 'success', branch: 'feature', event: 'push', ...extra });

async function judge(recent: any[], jobs: Record<number, any[]>, onDefault: any[] = []) {
	const asked: number[] = [];
	const result = await verdict({ run: item(1, { sha: 'head', conclusion: 'failure' }), job: job('failure'), defaultBranch: 'main', runs: async (branch?: string) => (branch ? onDefault : recent), jobs: async (run: any) => (asked.push(run.id), jobs[run.id] ?? []) });
	return { label: verdictLabel(result), asked };
}

test('a job that fails on the default branch too', async () => {
	expect((await judge([], { 5: [job('failure')] }, [item(5, { branch: 'main', conclusion: 'failure' })])).label).toBe('also fails on main');
});

test('a job the default branch passes is new, also when its run failed elsewhere', async () => {
	expect((await judge([item(5, { branch: 'main' })], {})).label).toBe('new, passes on main');
	expect((await judge([item(5, { branch: 'main', conclusion: 'failure' })], { 5: [job('success'), job('failure', 1, 'lint')] })).label).toBe('new, passes on main');
});

test('a pull request run of a fork branch named main says nothing of main', async () => {
	expect((await judge([item(5, { branch: 'main', event: 'pull_request', conclusion: 'failure' })], { 5: [job('failure')] })).label).toBe('');
});

test('the same job passing on a rerun or on the same commit marks it flaky', async () => {
	expect((await judge([item(6, { attempt: 2 })], { 6: [job('failure', 1), job('success', 2)] })).label).toBe('passed on rerun');
	expect((await judge([item(7, { sha: 'head' })], { 7: [job('success')] })).label).toBe('passed on this commit');
	expect((await judge([item(6, { attempt: 2 })], { 6: [job('success', 1), job('success', 2)] })).label).toBe('');
	const many = [2, 3, 4, 5, 6, 7].map(id => item(id, { attempt: 2 }));
	expect((await judge(many, {})).asked).toEqual([2, 3, 4]);
});
