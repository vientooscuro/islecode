import { expect, mock, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { vscode } from './vscode-mock';

mock.module('vscode', () => vscode);

test('every path inside a model folder is the folder, and nothing else is', () => {
	const { modelFolders } = require('../model-events');
	expect(modelFolders(['/w/A/S.xcdatamodeld/S.xcdatamodel/contents', '/w/A/S.xcdatamodeld/.xccurrentversion', '/w/A/S.xcdatamodeld', '/w/A/B.swift', '/w/A/S.xcdatamodel/contents'])).toEqual(['/w/A/S.xcdatamodeld']);
});

test('the versions on disk and the current one are read, and links are not followed', async () => {
	const { readModel } = require('../model-events');
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'xc-model-')));
	try {
		const folder = `${root}/S.xcdatamodeld`;
		mkdirSync(`${folder}/S.xcdatamodel`, { recursive: true });
		mkdirSync(`${folder}/S 2.xcdatamodel`);
		mkdirSync(`${root}/elsewhere`);
		symlinkSync(`${root}/elsewhere`, `${folder}/Link.xcdatamodel`);
		writeFileSync(`${folder}/.xccurrentversion`, '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n\t<key>_XCCurrentVersionName</key>\n\t<string>S 2.xcdatamodel</string>\n</dict>\n</plist>\n');
		expect(await readModel(folder)).toEqual({ versions: ['S 2.xcdatamodel', 'S.xcdatamodel'], current: 'S 2.xcdatamodel' });
		expect(await readModel(`${root}/missing.xcdatamodeld`)).toBeUndefined();
		symlinkSync(folder, `${root}/Alias.xcdatamodeld`);
		expect(await readModel(`${root}/Alias.xcdatamodeld`)).toBeUndefined();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
