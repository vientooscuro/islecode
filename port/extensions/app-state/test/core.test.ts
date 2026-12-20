// The page's pure helpers: the defaults tree with sorting, filtering and expansion, tables, the file tree, the window.
import { expect, test } from 'bun:test';

const core = require('../webview/core');
const s = (v: string) => ({ t: 'string', v });
const i = (v: number) => ({ t: 'integer', v: String(v) });
const entries = () => [
	{ key: 'zeta', value: s('last') },
	{ key: 'Alpha', value: i(10), mark: 'changed' },
	{ key: 'item10', value: i(2) },
	{ key: 'item9', value: i(3) },
	{ key: 'config', value: { t: 'dict', v: [['token', s('gold')], ['list', { t: 'array', v: [i(1), s('two')] }]] }, mark: 'added' },
];

test('rows sort by key with numbers in order, by type or by value, and either way', () => {
	expect(core.treeRows(entries()).map((row: any) => row.key)).toEqual(['Alpha', 'config', 'item9', 'item10', 'zeta']);
	expect(core.treeRows(entries(), { direction: -1 }).map((row: any) => row.key)).toEqual(['zeta', 'item10', 'item9', 'config', 'Alpha']);
	expect(core.treeRows(entries(), { sort: 'type' }).map((row: any) => row.key)).toEqual(['config', 'Alpha', 'item9', 'item10', 'zeta']);
	expect(core.treeRows(entries(), { sort: 'value' }).map((row: any) => row.key)).toEqual(['item10', 'config', 'item9', 'Alpha', 'zeta']);
});

test('the filter matches keys, values and text inside containers, every word', () => {
	expect(core.treeRows(entries(), { query: 'ITEM' }).map((row: any) => row.key)).toEqual(['item9', 'item10']);
	expect(core.treeRows(entries(), { query: 'gold' }).map((row: any) => row.key)).toEqual(['config']);
	expect(core.treeRows(entries(), { query: 'config two' }).map((row: any) => row.key)).toEqual(['config']);
	expect(core.treeRows(entries(), { query: 'last 10' })).toEqual([]);
});

test('an expanded container shows its children with their paths and depth; marks stay on the top row', () => {
	const expanded = new Set([core.pathId(['config']), core.pathId(['config', 'list'])]);
	const rows = core.treeRows(entries(), { query: 'config', expanded });
	expect(rows.map((row: any) => [row.key, row.depth, row.path])).toEqual([
		['config', 0, ['config']], ['token', 1, ['config', 'token']], ['list', 1, ['config', 'list']], ['[0]', 2, ['config', 'list', 0]], ['[1]', 2, ['config', 'list', 1]],
	]);
	expect(rows[0]).toMatchObject({ expandable: true, expanded: true, mark: 'added', top: true });
	expect(rows[1]).toMatchObject({ expandable: false, mark: undefined, top: false });
});

test('tables sort numbers as numbers with missing values last, and filter on the listed columns', () => {
	const rows = [{ name: 'b', size: 10 }, { name: 'a', size: 9 }, { name: 'c' }, { name: 'A2', size: 100 }];
	expect(core.sortTable(rows, 'size').map((row: any) => row.name)).toEqual(['a', 'b', 'A2', 'c']);
	expect(core.sortTable(rows, 'size', -1).map((row: any) => row.name)).toEqual(['A2', 'b', 'a', 'c']);
	expect(core.filterTable(rows, ['name'], 'A')).toEqual([{ name: 'a', size: 9 }, { name: 'A2', size: 100 }]);
	expect(core.filterTable(rows, ['name'], '  ')).toBe(rows);
});

test('the window covers the rows in view and the overscan, never past the ends', () => {
	expect(core.visibleRange(0, 220, 22, 1000)).toEqual({ start: 0, end: 18 });
	expect(core.visibleRange(2200, 220, 22, 1000)).toEqual({ start: 92, end: 118 });
	expect(core.visibleRange(22000, 220, 22, 1000)).toEqual({ start: 992, end: 1000 });
	expect(core.visibleRange(0, 220, 22, 0)).toEqual({ start: 0, end: 0 });
});

test('the file tree lists expanded folders under their parent, a pending one as loading, and a cut listing', () => {
	const roots = [{ kind: 'dir', name: 'Data', path: '/c', root: true }, { kind: 'dir', name: 'group.x', path: '/g', root: true }];
	const children = { '/c': { entries: [{ kind: 'dir', name: 'Documents', path: '/c/Documents' }, { kind: 'file', name: 'a.db', path: '/c/a.db', store: true }], truncated: 3 } };
	const rows = core.fileRows(roots, children, new Set(['/c', '/c/Documents']));
	expect(rows.map((row: any) => [row.name, row.depth, row.kind])).toEqual([
		['Data', 0, 'dir'], ['Documents', 1, 'dir'], ['Loading\u2026', 2, 'loading'], ['a.db', 1, 'file'], ['3 more not shown', 1, 'more'], ['group.x', 0, 'dir'],
	]);
	expect(core.formatBytes(1536)).toBe('1.5 KB');
	expect(core.formatBytes(5 * 1024 * 1024 * 1024)).toBe('5.0 GB');
	expect(core.formatBytes(undefined)).toBe('');
});
