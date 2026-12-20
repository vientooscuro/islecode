import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
const c = require('../lib/crash');
const fixture = (name: string) => readFileSync(`${import.meta.dir}/fixtures/${name}`, 'utf8');
// crash.ips is the report macOS wrote for a Swift program of our own that traps on an array index, scrubbed.
const parsed = () => c.parseIps(fixture('crash.ips'));

test('an .ips is a header line and a report', () => {
	const { header, report } = parsed();
	expect(header.app_name).toBe('rscodecrashprog');
	expect(report.exception.type).toBe('EXC_BREAKPOINT');
	expect(() => c.parseIps('not json')).toThrow(/not a crash report/i);
	expect(c.parseIps(JSON.stringify({ procName: 'x', threads: [] })).report.procName).toBe('x');
});

test('the report reads like a crash log, frames resolved from the report itself', () => {
	const text = c.render(parsed());
	expect(text).toContain('Process:             rscodecrashprog [');
	expect(text).toContain('OS Version:          macOS 27.3 (26C60)');
	expect(text).toContain('Exception Type:      EXC_BREAKPOINT (SIGTRAP)');
	expect(text).toContain('Termination Reason:  SIGNAL 5 Trace/BPT trap: 5');
	expect(text).toContain('Triggered by Thread: 0');
	expect(text).toContain('Thread 0 Crashed:: Dispatch queue: com.apple.main-thread');
	expect(text).toMatch(/4 {2,}rscodecrashprog {2,}0x[0-9a-f]+ explode\(_:at:\) \+ 188/);
	expect(text).toContain('Binary Images:');
	expect(text).toMatch(/0x100690000 - 0x[0-9a-f]+ rscodecrashprog arm64 <5aa75de85ab43f22ba5261913d0ca90e>/);
});

test('only the images of the user are worth a dSYM, with the offsets they need', () => {
	const need = c.imagesToSymbolicate(parsed().report);
	expect(need).toEqual([{ index: 0, name: 'rscodecrashprog', uuid: '5AA75DE8-5AB4-3F22-BA52-61913D0CA90E', arch: 'arm64', base: 0x100690000, offsets: [1848, 2076, 2448] }]);
});

test('atos gets the runtime load address and runtime addresses, as hex', () => {
	expect(c.atosArgs({ dwarf: '/d/prog', arch: 'arm64', base: 0x100690000, offsets: [1848, 2076] })).toEqual(['atos', '-fullPath', '-o', '/d/prog', '-arch', 'arm64', '-l', '0x100690000', '0x100690738', '0x10069081c']);
});

test('atos output gives symbol, file and line, and skips what it could not resolve', () => {
	const found = c.parseAtos(fixture('atos-output.txt'), [2448, 2076, 1848, 99999999]);
	expect([...found.keys()]).toEqual([2448, 2076, 1848]);
	expect(found.get(2448)).toEqual({ symbol: 'explode(_:at:)', file: '/Users/USER/proj/main.swift', line: 3 });
	expect(found.get(1848)).toEqual({ symbol: 'main', file: '/Users/USER/proj/main.swift', line: 10 });
	expect(c.parseAtos('foo (in x) + 12\n', [1]).get(1)).toEqual({ symbol: 'foo', file: undefined, line: undefined });
});

test('a symbolicated report carries file and line on its frames', () => {
	const symbols = new Map([[0, c.parseAtos(fixture('atos-output.txt'), [2448, 2076, 1848])]]);
	const text = c.render(parsed(), { symbols });
	expect(text).toContain('explode(_:at:) + 188 (/Users/USER/proj/main.swift:3)');
	expect(text).toContain('level2(_:) + 96 (/Users/USER/proj/main.swift:7)');
});

test('dSYMs are found by UUID: Spotlight, then dwarfdump of the candidates', () => {
	expect(c.spotlightArgs('5AA75DE8-5AB4-3F22-BA52-61913D0CA90E')).toEqual(['com_apple_xcode_dsym_uuids == 5AA75DE8-5AB4-3F22-BA52-61913D0CA90E']);
	expect(() => c.spotlightArgs('x; rm -rf')).toThrow(/uuid/i);
	expect(c.parseDwarfUuids(fixture('dwarfdump-uuid.txt'))).toEqual([{ uuid: '5AA75DE8-5AB4-3F22-BA52-61913D0CA90E', arch: 'arm64', path: '/Users/USER/proj/rscodecrashprog.dSYM/Contents/Resources/DWARF/rscodecrashprog' }]);
	expect(c.pickDwarf(c.parseDwarfUuids(fixture('dwarfdump-uuid.txt')), '5AA75DE8-5AB4-3F22-BA52-61913D0CA90E', 'arm64')).toContain('DWARF/rscodecrashprog');
	expect(c.pickDwarf([], 'x', 'arm64')).toBeUndefined();
});

test('links point at the file and line of a frame', () => {
	const text = '4  prog  0x1 explode(_:at:) + 188 (/Users/USER/proj/main.swift:3)\nplain /not/a/frame';
	const start = text.indexOf('/Users');
	expect(c.findLinks(text)).toEqual([{ line: 0, start, end: start + '/Users/USER/proj/main.swift:3'.length, file: '/Users/USER/proj/main.swift', fileLine: 3 }]);
});
