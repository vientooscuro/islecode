// The access groups of a simulator build: entitlements from the executable's __TEXT,__entitlements section.
import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fs = require('node:fs/promises');
const entitlements = require('../lib/entitlements');
const root = mkdtempSync(join(tmpdir(), 'app-state-macho-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>application-identifier</key><string>TEAM123456.dev.example.probe</string>
<key>keychain-access-groups</key><array><string>TEAM123456.dev.example.probe</string><string>TEAM123456.dev.example.shared</string></array>
<key>com.apple.security.application-groups</key><array><string>group.dev.example.shared</string></array>
<key>get-task-allow</key><true/>
</dict></plist>`;

/** A 64-bit Mach-O with a __PAGEZERO segment, then __TEXT with __text and __entitlements sections. */
function macho(cpu = 0x0100000c) {
	const text = Buffer.from(PLIST);
	const zero = Buffer.alloc(72);
	zero.writeUInt32LE(0x19, 0);
	zero.writeUInt32LE(72, 4);
	zero.write('__PAGEZERO', 8, 'latin1');
	const segment = Buffer.alloc(72 + 80 * 2);
	segment.writeUInt32LE(0x19, 0);
	segment.writeUInt32LE(segment.length, 4);
	segment.write('__TEXT', 8, 'latin1');
	segment.writeUInt32LE(2, 64);
	const sizeofcmds = zero.length + segment.length;
	const dataAt = 32 + sizeofcmds;
	segment.write('__text', 72, 'latin1');
	segment.write('__TEXT', 72 + 16, 'latin1');
	segment.write('__entitlements', 152, 'latin1');
	segment.write('__TEXT', 152 + 16, 'latin1');
	segment.writeBigUInt64LE(BigInt(text.length), 152 + 40);
	segment.writeUInt32LE(dataAt, 152 + 48);
	const header = Buffer.alloc(32);
	header.writeUInt32LE(0xfeedfacf, 0);
	header.writeUInt32LE(cpu, 4);
	header.writeUInt32LE(2, 16);
	header.writeUInt32LE(sizeofcmds, 20);
	return Buffer.concat([header, zero, segment, text]);
}

function fat(slices: Buffer[], cpus: number[]) {
	const header = Buffer.alloc(8 + 20 * slices.length);
	header.writeUInt32BE(0xcafebabe, 0);
	header.writeUInt32BE(slices.length, 4);
	let offset = 4096;
	const parts: Buffer[] = [header];
	slices.forEach((slice, index) => {
		header.writeUInt32BE(cpus[index], 8 + index * 20);
		header.writeUInt32BE(offset, 8 + index * 20 + 8);
		header.writeUInt32BE(slice.length, 8 + index * 20 + 12);
		offset += 4096 * Math.ceil(slice.length / 4096);
	});
	let at = header.length;
	slices.forEach((slice, index) => {
		const start = 4096 + slices.slice(0, index).reduce((total, item) => total + 4096 * Math.ceil(item.length / 4096), 0);
		parts.push(Buffer.alloc(start - at), slice);
		at = start + slice.length;
	});
	return Buffer.concat(parts);
}

test('the entitlements of a thin and of a universal executable, the arm64 slice first', async () => {
	const thin = join(root, 'thin');
	writeFileSync(thin, macho());
	expect(await entitlements.sectionEntitlements(thin, fs)).toBe(PLIST);
	const universal = join(root, 'universal');
	writeFileSync(universal, fat([Buffer.alloc(64), macho()], [0x01000007, 0x0100000c]));
	expect(await entitlements.sectionEntitlements(universal, fs)).toBe(PLIST);
	const other = join(root, 'other');
	writeFileSync(other, 'not a binary at all');
	expect(await entitlements.sectionEntitlements(other, fs)).toBeUndefined();
	expect(await entitlements.sectionEntitlements(join(root, 'missing'), fs)).toBeUndefined();
});

test('the access groups of an app: keychain groups, the application identifier and app groups, without duplicates', async () => {
	expect(entitlements.groupsOf(PLIST)).toEqual(['TEAM123456.dev.example.probe', 'TEAM123456.dev.example.shared', 'TEAM123456.dev.example.probe', 'group.dev.example.shared']);
	expect(entitlements.groupsOf('Executable=/x\n')).toEqual([]);
	const app = join(root, 'Probe.app');
	mkdirSync(app);
	writeFileSync(join(app, 'Probe'), macho());
	const signed = async () => ({ code: 0, stdout: '<?xml version="1.0"?><plist version="1.0"><dict><key>keychain-access-groups</key><array><string>TEAM123456.signed</string></array></dict></plist>', stderr: '' });
	expect(await entitlements.accessGroups({ path: app, executable: 'Probe', groups: [{ id: 'group.other', path: '/g' }] }, { fs, capture: signed })).toEqual([
		'TEAM123456.dev.example.probe', 'TEAM123456.dev.example.shared', 'TEAM123456.signed', 'group.dev.example.shared', 'group.other',
	]);
	expect(entitlements.ownsGroup('ABCDE12345.dev.example.probe', [], 'dev.example.probe')).toBe(true);
	expect(entitlements.ownsGroup('dev.example.probe2', [], 'dev.example.probe')).toBe(false);
});
