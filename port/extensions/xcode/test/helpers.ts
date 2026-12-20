// A copy of the ios-groups fixture in a temp folder and an editor that runs the real sweetpad CLI on it.
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const { createEditor } = require('../lib/pbxedit');
const { load } = require('../lib/pbxproj');
const exec = require('../lib/exec');

export const FIXTURE = resolve(import.meta.dir, '../../../fixtures/swift/ios-groups');
export const CLI = [process.env.SWEETPAD_CLI, '/private/tmp/claude-501/s/667339747991/scratchpad/product/integrated/sweetpad.sweetpad/cli/sweetpad'].find(candidate => candidate && existsSync(candidate));

export function workCopy() {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'xc-groups-')));
	cpSync(FIXTURE, dir, { recursive: true, filter: source => !/\/(build|DerivedData)(\/|$)/.test(source) });
	const xcodeproj = join(dir, 'GroupsApp.xcodeproj');
	const file = `${xcodeproj}/project.pbxproj`;
	const editor = createEditor({
		cliPath: () => CLI,
		capture: exec.capture,
		readFile: async (path: string) => readFileSync(path, 'utf8'),
		writeFile: async (path: string, content: string) => writeFileSync(path, content),
		isDirty: () => false,
	});
	const model = () => load(readFileSync(file, 'utf8'), xcodeproj);
	const write = (rel: string, content = '') => {
		mkdirSync(join(dir, rel, '..'), { recursive: true });
		writeFileSync(join(dir, rel), content);
		return join(dir, rel);
	};
	const apply = (work: any) => editor.apply(model(), work, { force: true });
	return { dir, xcodeproj, file, editor, model, write, apply, text: () => readFileSync(file, 'utf8') };
}
void copyFileSync;
