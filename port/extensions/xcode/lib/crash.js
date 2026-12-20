'use strict';
// Crash reports (.ips): parsed, rendered as the text of a .crash file, and symbolicated with `atos` against the dSYM of
// the image. `xcrun crashlog` (lldb's crashlog.py) was tried too: it reads the report but its own option parser and
// output are made for lldb, while atos takes an image, an arch, a load address and addresses and prints one line each.

const SYSTEM_PATH = /^\/(System|usr\/lib|Library\/Apple|usr\/libexec|AppleInternal)\//;
const UUID = /^[0-9A-Fa-f]{8}-(?:[0-9A-Fa-f]{4}-){3}[0-9A-Fa-f]{12}$/;

// A report is a one-line JSON header and the report as JSON; very old ones are the report alone.
function parseIps(text) {
	const newline = text.indexOf('\n');
	try {
		if (newline >= 0) {
			const header = JSON.parse(text.slice(0, newline));
			const rest = text.slice(newline + 1).trim();
			if (rest) {
				return { header, report: JSON.parse(rest) };
			}
		}
		return { header: {}, report: JSON.parse(text) };
	} catch {
		throw new Error('This is not a crash report (.ips) that RSCode can read.');
	}
}

const hex = (value, width = 0) => `0x${value.toString(16).padStart(width, '0')}`;
const dashless = uuid => uuid.replaceAll('-', '').toLowerCase();

function operatingSystem(header, report) {
	if (header.os_version) {
		return header.os_version;
	}
	const os = report.osVersion;
	return typeof os === 'object' && os ? `${os.train ?? ''} (${os.build ?? ''})`.trim() : (os ?? '');
}

function frameLine(report, images, thread, frame, index, symbols) {
	const image = images[frame.imageIndex];
	const name = image?.name ?? '???';
	const address = (image?.base ?? 0) + (frame.imageOffset ?? 0);
	const found = symbols?.get(frame.imageIndex)?.get(frame.imageOffset);
	const symbol = found?.symbol ?? frame.symbol;
	const where = symbol ? `${symbol}${frame.symbolLocation !== undefined ? ` + ${frame.symbolLocation}` : ''}` : `${name} + ${frame.imageOffset}`;
	const source = found?.file ? ` (${found.file}:${found.line})` : frame.sourceFile ? ` (${frame.sourceFile}:${frame.sourceLine})` : '';
	return `${String(index).padEnd(4)}${name.padEnd(24)}  ${hex(address, 16)} ${where}${source}`;
}

// The text of a .crash file; `symbols` maps image index -> offset -> {symbol, file, line} from a symbolication.
function render({ header, report }, { symbols } = {}) {
	const images = report.usedImages ?? [];
	const exception = report.exception ?? {};
	const termination = report.termination;
	const lines = [
		`Process:             ${report.procName ?? header.app_name ?? ''} [${report.pid ?? ''}]`,
		`Path:                ${report.procPath ?? ''}`,
		...(report.codeSigningID ? [`Identifier:          ${report.codeSigningID}`] : []),
		...(header.app_version ? [`Version:             ${header.app_version}${header.build_version ? ` (${header.build_version})` : ''}`] : []),
		`Date/Time:           ${report.captureTime ?? header.timestamp ?? ''}`,
		`OS Version:          ${operatingSystem(header, report)}`,
		...(report.parentProc ? [`Parent Process:      ${report.parentProc} [${report.parentPid ?? ''}]`] : []),
		'',
		`Exception Type:      ${exception.type ?? ''}${exception.signal ? ` (${exception.signal})` : ''}`,
		...(exception.codes ? [`Exception Codes:     ${exception.codes}`] : []),
		...(termination ? [`Termination Reason:  ${termination.namespace ?? ''} ${termination.code ?? ''} ${termination.indicator ?? ''}`.trimEnd()] : []),
		`Triggered by Thread: ${report.faultingThread ?? ''}`,
	];
	(report.threads ?? []).forEach((thread, index) => {
		lines.push('', `Thread ${index}${thread.name ? ` name: ${thread.name}` : ''}${thread.triggered ? ' Crashed' : ''}:${thread.queue ? `: Dispatch queue: ${thread.queue}` : ''}`);
		(thread.frames ?? []).forEach((frame, frameIndex) => lines.push(frameLine(report, images, thread, frame, frameIndex, symbols)));
	});
	lines.push('', 'Binary Images:');
	for (const image of images.filter(item => item.name)) {
		lines.push(`${hex(image.base)} - ${hex(image.base + image.size - 1)} ${image.name} ${image.arch ?? ''} <${dashless(image.uuid)}> ${image.path ?? ''}`.replace(/ {2,}/g, ' '));
	}
	return `${lines.join('\n')}\n`;
}

// The images of the user's own code with a frame in the report, and the offsets of those frames.
function imagesToSymbolicate(report) {
	const images = report.usedImages ?? [];
	const offsets = new Map();
	for (const thread of report.threads ?? []) {
		for (const frame of thread.frames ?? []) {
			const set = offsets.get(frame.imageIndex) ?? new Set();
			set.add(frame.imageOffset);
			offsets.set(frame.imageIndex, set);
		}
	}
	return [...offsets]
		.filter(([index]) => images[index]?.name && images[index].source === 'P' && !SYSTEM_PATH.test(images[index].path ?? ''))
		.map(([index, set]) => ({ index, name: images[index].name, uuid: images[index].uuid.toUpperCase(), arch: images[index].arch, base: images[index].base, offsets: [...set].sort((a, b) => a - b) }));
}

function atosArgs({ dwarf, arch, base, offsets }) {
	return ['atos', '-fullPath', '-o', dwarf, '-arch', arch, '-l', hex(base), ...offsets.map(offset => hex(base + offset))];
}

// One line per address, in order: `symbol (in image) (file:line)`, `symbol (in image) + n` or the address itself.
function parseAtos(text, offsets) {
	const found = new Map();
	text.split('\n').filter(line => line.trim()).forEach((line, index) => {
		const match = /^(.+?) \(in [^)]*\)(?: \((.+):(\d+)\)| \+ \d+)?\s*$/.exec(line);
		if (match && offsets[index] !== undefined) {
			found.set(offsets[index], { symbol: match[1], file: match[2], line: match[2] ? Number(match[3]) : undefined });
		}
	});
	return found;
}

function spotlightArgs(uuid) {
	if (!UUID.test(uuid)) {
		throw new Error(`Not a UUID: ${uuid}`);
	}
	return [`com_apple_xcode_dsym_uuids == ${uuid.toUpperCase()}`];
}

// `dwarfdump --uuid x.dSYM`: one line per architecture.
function parseDwarfUuids(text) {
	return [...text.matchAll(/^UUID: ([0-9A-Fa-f-]{36}) \((\w+)\) (.+)$/gm)].map(match => ({ uuid: match[1].toUpperCase(), arch: match[2], path: match[3] }));
}

const pickDwarf = (entries, uuid, arch) => entries.find(entry => entry.uuid === uuid.toUpperCase() && (!arch || entry.arch === arch))?.path;

// `file:line` after a frame's text, for the editor to link.
function findLinks(text) {
	const links = [];
	text.split('\n').forEach((line, index) => {
		const match = /\((\/[^()\n]+):(\d+)\)\s*$/.exec(line);
		if (match) {
			const start = match.index + 1;
			links.push({ line: index, start, end: start + match[1].length + 1 + match[2].length, file: match[1], fileLine: Number(match[2]) });
		}
	});
	return links;
}

module.exports = { parseIps, render, imagesToSymbolicate, atosArgs, parseAtos, spotlightArgs, parseDwarfUuids, pickDwarf, findLinks };
