import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';

const indexFolder = require('./sweetpad-index.js');
const { defaultDerivedData, projectLocation } = indexFolder;

test("the build server's folder is inside the project's own derived data, never the folder Run builds in", () => {
	expect(indexFolder('/dd', '/w/App.xcodeproj')).toBe('/dd/Index.noindex/SweetPad');
	const { container, settings, remove } = project();
	settings('AbsolutePath', '/Volumes/Build');
	expect(indexFolder(null, container)).toBe(`${defaultDerivedData(container)}/Index.noindex/SweetPad`);
	expect(indexFolder(null, container)).toStartWith('/Volumes/Build/App-');
	remove();
});

// The folders xcodebuild -showBuildSettings (27.3) names for a project at this path, without a location and with the two
// kinds of -IDECustomDerivedDataLocation.
test("the default folder is the one xcodebuild picks, and follows Xcode's custom location", () => {
	const container = '/Users/Shared/rscode-sweetpad-dev/JourneyApp.xcodeproj';
	const hash = 'fyeabhvbycrhlwckpbuygfnilivu';
	expect(defaultDerivedData(container, '/Volumes/Build')).toBe(`/Volumes/Build/JourneyApp-${hash}`);
	expect(defaultDerivedData(container, 'DerivedData')).toBe('/Users/Shared/rscode-sweetpad-dev/DerivedData/JourneyApp');
	expect(defaultDerivedData(container, '')).toBe(join(homedir(), 'Library/Developer/Xcode/DerivedData', `JourneyApp-${hash}`));
});

function project() {
	const root = mkdtempSync(join(tmpdir(), 'sweetpad-index-'));
	const container = join(root, 'App.xcodeproj');
	const settings = (style: string, location: string, workspace = join(container, 'project.xcworkspace')) => {
		const file = join(workspace, 'xcuserdata', `${userInfo().username}.xcuserdatad`, 'WorkspaceSettings.xcsettings');
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, `<plist version="1.0"><dict>\n\t<key>DerivedDataCustomLocation</key>\n\t<string>${location}</string>\n\t<key>DerivedDataLocationStyle</key>\n\t<string>${style}</string>\n</dict></plist>\n`);
	};
	return { root, container, settings, remove: () => rmSync(root, { recursive: true, force: true }) };
}

test("the project's own setting comes before Xcode's", () => {
	const { root, container, settings, remove } = project();
	expect(projectLocation(container)).toBeUndefined();
	settings('WorkspaceRelativePath', 'Build');
	expect([projectLocation(container), defaultDerivedData(container)]).toEqual(['Build', join(root, 'Build/App')]);
	settings('Default', 'Build');
	expect(projectLocation(container)).toBeUndefined();
	const workspace = join(root, 'App.xcworkspace');
	settings('AbsolutePath', '/Volumes/Build', workspace);
	expect(projectLocation(workspace)).toBe('/Volumes/Build');
	remove();
});

test('an index build leaves out x86_64 unless the user chose the architectures', () => {
	const { buildArgs } = require('./sweetpad-index.js');
	const args = buildArgs(['-quiet'], 'arm64');
	expect(args[0]).toBe('-quiet');
	expect(args[1]).toStartWith('EXCLUDED_ARCHS=$(inherited) ');
	expect(buildArgs(undefined, 'x64')).toEqual([]);
	for (const own of ['ARCHS=x86_64', 'EXCLUDED_ARCHS[sdk=iphonesimulator*]=arm64', 'ONLY_ACTIVE_ARCH=NO', '-arch']) {
		expect(buildArgs([own], 'arm64')).toEqual([own]);
	}
});
