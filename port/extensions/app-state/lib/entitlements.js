'use strict';
// The keychain access groups an app may use, from its entitlements: a simulator build keeps them in the executable's
// __TEXT,__entitlements section (Xcode links them there; the ad-hoc signature has none), a signed build in its code
// signature (`codesign -d --entitlements - --xml` in a child). The Mach-O is read with a few positioned reads.
const { join } = require('node:path');
const { parseXml } = require('./plist');

const FAT_MAGIC = 0xcafebabe;
const FAT_MAGIC_64 = 0xcafebabf;
const MH_MAGIC_64 = 0xfeedfacf;
const LC_SEGMENT_64 = 0x19;
const CPU_ARM64 = 0x0100000c;
const CPU_X86_64 = 0x01000007;
const MAX_COMMANDS = 1024 * 1024;

const name16 = (buffer, at) => buffer.toString('latin1', at, at + 16).replace(/\0.*$/s, '');

/** The slices of a universal binary as { cpu, offset }, or one slice at 0 for a thin one; undefined for no Mach-O. */
function slices(header) {
	if (header.length < 8) return undefined;
	const magic = header.readUInt32BE(0);
	if (magic === FAT_MAGIC || magic === FAT_MAGIC_64) {
		const count = header.readUInt32BE(4);
		const size = magic === FAT_MAGIC ? 20 : 32;
		const list = [];
		for (let index = 0; index < count && 8 + (index + 1) * size <= header.length; index++) {
			const at = 8 + index * size;
			list.push({ cpu: header.readUInt32BE(at), offset: magic === FAT_MAGIC ? header.readUInt32BE(at + 8) : Number(header.readBigUInt64BE(at + 8)) });
		}
		return list;
	}
	if (header.readUInt32LE(0) === MH_MAGIC_64) return [{ cpu: header.readUInt32LE(4), offset: 0 }];
	return undefined;
}

/** The arm64 slice first, as the simulator on Apple silicon runs it, then x86_64. */
function pickSlice(list) {
	return list.find(slice => slice.cpu === CPU_ARM64) ?? list.find(slice => slice.cpu === CPU_X86_64) ?? list[0];
}

/** { offset, size } of __TEXT,__entitlements in a 64-bit Mach-O's load commands (`commands` from its offset 0). */
function findSection(commands, segment = '__TEXT', section = '__entitlements') {
	if (commands.length < 32 || commands.readUInt32LE(0) !== MH_MAGIC_64) return undefined;
	const count = commands.readUInt32LE(16);
	let at = 32;
	for (let index = 0; index < count && at + 8 <= commands.length; index++) {
		const cmd = commands.readUInt32LE(at);
		const size = commands.readUInt32LE(at + 4);
		if (size < 8) return undefined;
		if (cmd === LC_SEGMENT_64 && at + 72 <= commands.length && name16(commands, at + 8) === segment) {
			const sections = commands.readUInt32LE(at + 64);
			for (let item = 0; item < sections; item++) {
				const base = at + 72 + item * 80;
				if (base + 80 > commands.length) break;
				if (name16(commands, base) === section) return { offset: commands.readUInt32LE(base + 48), size: Number(commands.readBigUInt64LE(base + 40)) };
			}
		}
		at += size;
	}
	return undefined;
}

/** The entitlements plist text in an executable's __TEXT,__entitlements, or undefined. `fs` is node:fs/promises. */
async function sectionEntitlements(executable, fs) {
	let file;
	try {
		file = await fs.open(executable, 'r');
		const read = async (position, length) => {
			const buffer = Buffer.alloc(length);
			const { bytesRead } = await file.read(buffer, 0, length, position);
			return buffer.subarray(0, bytesRead);
		};
		const list = slices(await read(0, 4096));
		if (!list?.length) return undefined;
		const slice = pickSlice(list);
		const header = await read(slice.offset, 32);
		if (header.length < 32 || header.readUInt32LE(0) !== MH_MAGIC_64) return undefined;
		const commandsSize = header.readUInt32LE(20);
		if (commandsSize > MAX_COMMANDS) return undefined;
		const section = findSection(await read(slice.offset, 32 + commandsSize));
		if (!section || !section.size || section.size > MAX_COMMANDS) return undefined;
		return (await read(slice.offset + section.offset, section.size)).toString('utf8');
	} catch {
		return undefined;
	} finally {
		await file?.close().catch(() => {});
	}
}

const strings = value => (value?.t === 'array' ? value.v.filter(item => item.t === 'string').map(item => item.v) : value?.t === 'string' ? [value.v] : []);

/** The groups an entitlements dictionary grants: keychain-access-groups, application-identifier, app groups. */
function groupsOf(xml) {
	if (!xml || !xml.includes('<dict')) return [];
	let value;
	try {
		value = parseXml(xml.slice(xml.indexOf('<')));
	} catch {
		return [];
	}
	if (value.t !== 'dict') return [];
	const get = key => value.v.find(([name]) => name === key)?.[1];
	return [...strings(get('keychain-access-groups')), ...strings(get('application-identifier')), ...strings(get('com.apple.security.application-groups'))];
}

/** The access groups of an app: its entitlements in both places and its app group containers. */
async function accessGroups(app, { fs, capture }) {
	const groups = new Set((app.groups ?? []).map(group => group.id));
	if (app.path && app.executable) {
		for (const group of groupsOf(await sectionEntitlements(join(app.path, app.executable), fs))) groups.add(group);
	}
	if (app.path) {
		const signed = await capture('codesign', ['-d', '--entitlements', '-', '--xml', app.path], { timeoutMs: 15000 });
		if (signed.code === 0) for (const group of groupsOf(signed.stdout)) groups.add(group);
	}
	return [...groups].filter(Boolean).sort();
}

/** Whether a keychain item's access group belongs to the app: one of its groups, or "<team>.<bundle id>". */
function ownsGroup(group, groups, bundleId) {
	return groups.includes(group) || group === bundleId || group.endsWith(`.${bundleId}`);
}

module.exports = { slices, pickSlice, findSection, sectionEntitlements, groupsOf, accessGroups, ownsGroup };
