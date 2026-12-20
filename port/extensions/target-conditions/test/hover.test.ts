import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const { scan } = require('../lib/scan');
const { parseShowBuildSettings } = require('../lib/settings');
const { knownNames, envFor, regionsFor, branchRows, directiveAt } = require('../lib/model');
const { hoverText } = require('../lib/hover');

const load = (name: string) => parseShowBuildSettings(readFileSync(join(import.meta.dir, 'fixtures', 'settings', `${name}.json`), 'utf8'));
const debug = load('Debug-iphonesimulator');
const release = load('Release-iphonesimulator');
const known = knownNames([debug, release]);
const context = { known, compiler: '6.4.2', chosenSdk: true };

const source = [
	'import SwiftUI',
	'#if APP_ALPHA',
	'let name = "Alpha"',
	'#elseif APP_BETA && DEBUG',
	'let name = "Beta debug"',
	'#elseif canImport(Mystery)',
	'let name = "?"',
	'#else',
	'let name = "other"',
	'#endif',
].join('\n');
const scanned = scan(source, 'swift');

describe('known names', () => {
	test('every condition and macro of every target and configuration', () => {
		expect([...known.swift].sort()).toEqual(['APP_ALPHA', 'APP_BETA', 'DEBUG', 'FEATURE_X', 'FEATURE_Y', 'SIM_TOOLS']);
		expect([...known.objc].sort()).toEqual(['APP_ALPHA', 'APP_BETA', 'DEBUG', 'LEVEL']);
	});
});

describe('ranges of the chosen target', () => {
	test('Alpha dims every branch but its own', () => {
		const alpha = debug.find((target: any) => target.name === 'Alpha');
		expect(regionsFor(scanned, envFor(alpha, scanned, 'swift', context), 10).inactive).toEqual([{ start: 4, end: 4 }, { start: 6, end: 6 }, { start: 8, end: 8 }]);
	});

	test('Beta in Release cannot tell canImport, so only the branches before and after it decide', () => {
		const beta = release.find((target: any) => target.name === 'Beta');
		expect(regionsFor(scanned, envFor(beta, scanned, 'swift', context), 10).inactive).toEqual([{ start: 2, end: 2 }, { start: 4, end: 4 }]);
	});
});

describe('hover', () => {
	const rows = (line: number, targets = debug, members = new Set(['Alpha', 'Beta'])) => branchRows(scanned, line, 'swift', { targets, members, chosen: 'Beta', context, lineCount: 10 });

	test('the directive under a line, continuation lines included', () => {
		expect(directiveAt(scanned, 3).kind).toBe('elseif');
		expect(directiveAt(scanned, 2)).toBeUndefined();
	});

	test('one row per application target, the chosen first, the test target left out', () => {
		expect(rows(3)).toEqual([
			{ name: 'Beta', member: true, state: 'active', unknowns: [] },
			{ name: 'Alpha', member: true, state: 'inactive', unknowns: [] },
		]);
	});

	test('a branch depending on canImport is unknown for the targets that reach it', () => {
		expect(rows(5, release)).toEqual([
			{ name: 'Beta', member: true, state: 'unknown', unknowns: ['canImport(Mystery)'] },
			{ name: 'Alpha', member: true, state: 'inactive', unknowns: [] },
		]);
	});

	test('the markdown names who takes the branch, who skips it and why some are unknown', () => {
		const text = hoverText({ kind: 'elseif', rows: rows(5, release, new Set(['Beta'])), chosen: { target: 'Beta', configuration: 'Release', sdk: 'iphonesimulator' } });
		expect(text).toBe([
			'**Target Conditions** (Beta · Release · iOS Simulator)',
			'',
			'Application targets taking this `#elseif` branch:',
			'',
			'- $(question) Beta (chosen): depends on `canImport(Mystery)`',
			'- $(circle-slash) Alpha: this file is not in the target',
		].join('\n'));
		expect(hoverText({ kind: 'if', rows: rows(1), chosen: { target: 'Beta', configuration: 'Debug', sdk: undefined } })).toContain('$(check) Alpha: takes it');
		expect(hoverText({ kind: 'if', rows: rows(1), chosen: { target: 'Beta', configuration: 'Debug', sdk: undefined } })).toContain('$(close) Beta (chosen): skips it');
	});

	test('a file in no chosen target says so and lists nothing as dimmed', () => {
		const text = hoverText({ kind: 'if', rows: [], chosen: { target: 'Beta', configuration: 'Debug', sdk: 'iphoneos' }, note: 'This file is not in Beta, so nothing is dimmed. It is in Alpha.' });
		expect(text).toBe('**Target Conditions** (Beta · Debug · iOS Device)\n\nThis file is not in Beta, so nothing is dimmed\\. It is in Alpha\\.');
	});
});
