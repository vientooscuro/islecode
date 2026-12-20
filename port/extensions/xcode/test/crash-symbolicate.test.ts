import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
const s = require('../lib/crash-symbolicate');
const c = require('../lib/crash');
const fixture = (name: string) => readFileSync(`${import.meta.dir}/fixtures/${name}`, 'utf8');
const report = c.parseIps(fixture('crash.ips')).report;
const UUID = '5AA75DE8-5AB4-3F22-BA52-61913D0CA90E';

function fakeRun(options: { spotlight?: string[]; known?: string[] } = {}) {
	const calls: string[][] = [];
	const run = async (file: string, args: string[]) => {
		calls.push([file, ...args]);
		if (file === '/usr/bin/mdfind') return { code: 0, stdout: (options.spotlight ?? []).join('\n') };
		if (args[0] === 'dwarfdump') return (options.known ?? []).includes(args.at(-1)!) ? { code: 0, stdout: fixture('dwarfdump-uuid.txt') } : { code: 1, stdout: '' };
		// Offsets go to atos in ascending order, one answer line each, in that order.
		if (args[0] === 'atos') return { code: 0, stdout: fixture('atos-output.txt').split('\n').filter(Boolean).slice(0, 3).reverse().join('\n') };
		return { code: 1, stdout: '' };
	};
	return { run, calls };
}

test('a dSYM Spotlight knows by UUID gives file and line', async () => {
	const { run, calls } = fakeRun({ spotlight: ['/d/App.dSYM'], known: ['/d/App.dSYM'] });
	const result = await s.symbolicate({ report, run });
	expect(result.missing).toEqual([]);
	expect(result.symbols.get(0).get(2448)).toEqual({ symbol: 'explode(_:at:)', file: '/Users/USER/proj/main.swift', line: 3 });
	expect(calls[0]).toEqual(['/usr/bin/mdfind', `com_apple_xcode_dsym_uuids == ${UUID}`]);
	const atos = calls.find(call => call[1] === 'atos')!;
	expect(atos).toContain('-l');
	expect(atos.at(-1)).toBe('0x100690990');
	expect(calls.every(call => !call.includes('sh') && !call.includes('-c'))).toBe(true);
});

test('a dSYM of the archives folder or one the user picked is tried when Spotlight knows none', async () => {
	const fromArchives = fakeRun({ known: ['/archives/A.dSYM'] });
	expect((await s.symbolicate({ report, run: fromArchives.run, archiveDsyms: async () => ['/archives/A.dSYM'] })).missing).toEqual([]);
	const picked = fakeRun({ known: ['/picked/P.dSYM'] });
	expect((await s.symbolicate({ report, run: picked.run, picked: ['/picked/P.dSYM'] })).missing).toEqual([]);
});

test('without a dSYM the image is named, and nothing else is claimed', async () => {
	const { run } = fakeRun();
	const result = await s.symbolicate({ report, run });
	expect(result.missing).toEqual([{ name: 'rscodecrashprog', uuid: UUID }]);
	expect(result.symbols.size).toBe(0);
});

test('a dSYM of another build is not used', async () => {
	const other = readFileSync(`${import.meta.dir}/fixtures/dwarfdump-uuid.txt`, 'utf8').replace('5AA75DE8', '00000000');
	const result = await s.symbolicate({ report, run: async (file: string, args: string[]) => (args[0] === 'dwarfdump' ? { code: 0, stdout: other } : { code: 0, stdout: file === '/usr/bin/mdfind' ? '/d/Other.dSYM' : '' }) });
	expect(result.missing).toHaveLength(1);
});
