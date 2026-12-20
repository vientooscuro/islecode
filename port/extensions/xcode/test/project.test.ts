import { expect, test } from 'bun:test';
const p = require('../lib/project');

test('activation globs name files, not folders', () => {
	expect(p.ACTIVATION_GLOBS).toEqual(['**/project.pbxproj', '**/contents.xcworkspacedata']);
});

test('containers from marker files, workspace before project, shallow first', () => {
	const found = p.containersFrom([
		'/w/App/App.xcodeproj/project.pbxproj',
		'/w/App/App.xcworkspace/contents.xcworkspacedata',
		'/w/App/App.xcodeproj/project.xcworkspace/contents.xcworkspacedata',
		'/w/App/Pods/Pods.xcodeproj/project.pbxproj',
		'/w/.build/checkouts/x/X.xcodeproj/project.pbxproj',
		'/w/Deep/er/Other.xcodeproj/project.pbxproj',
	]);
	expect(found).toEqual([
		{ kind: 'workspace', path: '/w/App/App.xcworkspace', name: 'App' },
		{ kind: 'project', path: '/w/App/App.xcodeproj', name: 'App' },
		{ kind: 'project', path: '/w/Deep/er/Other.xcodeproj', name: 'Other' },
	]);
});

test('configured path wins, relative to the folder', () => {
	const list = [{ kind: 'workspace', path: '/w/A.xcworkspace', name: 'A' }, { kind: 'project', path: '/w/B.xcodeproj', name: 'B' }];
	expect(p.preferred(list, 'B.xcodeproj', '/w').name).toBe('B');
	expect(p.preferred(list, '/w/A.xcworkspace', '/w').name).toBe('A');
	expect(p.preferred(list, 'missing.xcodeproj', '/w').name).toBe('A');
	expect(p.preferred([], undefined, '/w')).toBeUndefined();
});

test('the workspace Xcode keeps inside a Swift package is no Xcode project', () => {
	expect(require('../lib/project').containersFrom(['/w/Package/.swiftpm/xcode/package.xcworkspace/contents.xcworkspacedata'])).toEqual([]);
});
