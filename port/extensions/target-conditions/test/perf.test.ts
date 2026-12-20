import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const { scan } = require('../lib/scan');
const { parseShowBuildSettings } = require('../lib/settings');
const { knownNames, envFor, regionsFor } = require('../lib/model');

// The hot path of an edit: scan the whole text and evaluate every directive for the chosen target. A 10 000-line
// Swift file with 200 directives (50 blocks of #if/#elseif/#else/#endif), strings and comments on most lines.
function document() {
	const lines: string[] = [];
	let block = 0;
	for (let step = 0; lines.length < 10000; step++) {
		if (step % 90 === 5 && block < 50) {
			lines.push(`#if APP_ALPHA && os(iOS) // block ${block}`, '    let a = "alpha"', `#elseif APP_BETA || canImport(Kit${block})`, '    let b = "beta /* not a comment */"', '#else', '    let c = 0', '#endif');
			block++;
		} else {
			lines.push(`    let value${lines.length} = compute("text \\(index)", 42) // trailing comment`, '    /* a block comment */ call(value)');
		}
	}
	return lines.join('\n');
}

test('recomputing a 10 000-line file with 200 directives stays far below a frame', () => {
	const text = document();
	const targets = parseShowBuildSettings(readFileSync(join(import.meta.dir, 'fixtures', 'settings', 'Debug-iphonesimulator.json'), 'utf8'));
	const alpha = targets.find((target: any) => target.name === 'Alpha');
	const context = { known: knownNames([targets]), compiler: '6.4.2', chosenSdk: true };
	const lineCount = text.split('\n').length;
	const run = () => {
		const scanned = scan(text, 'swift');
		return { scanned, regions: regionsFor(scanned, envFor(alpha, scanned, 'swift', context), lineCount) };
	};
	const { scanned, regions } = run();
	expect(scanned.directives.length).toBe(200);
	expect(regions.inactive.length).toBe(100);
	for (let warm = 0; warm < 20; warm++) run();
	const times: number[] = [];
	for (let round = 0; round < 50; round++) {
		const start = performance.now();
		run();
		times.push(performance.now() - start);
	}
	times.sort((a, b) => a - b);
	const median = times[25];
	const p95 = times[47];
	console.log(`target-conditions recompute, ${lineCount} lines, 200 directives: median ${median.toFixed(2)} ms, p95 ${p95.toFixed(2)} ms`);
	expect(median).toBeLessThan(8);
});
