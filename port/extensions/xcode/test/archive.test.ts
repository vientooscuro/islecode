import { expect, test } from 'bun:test';
const a = require('../lib/archive');
const container = { kind: 'project', path: '/w/App.xcodeproj' };

test('the archive destination is the platform of the chosen one, never a simulator', () => {
	expect(a.genericDestination({ id: 'U', type: 'iOSSimulator' })).toBe('generic/platform=iOS');
	expect(a.genericDestination({ id: 'D', type: 'iOSDevice' })).toBe('generic/platform=iOS');
	expect(a.genericDestination({ id: 'M', type: 'macOS' })).toBe('generic/platform=macOS');
	expect(a.genericDestination({ type: 'macCatalyst' })).toBe('generic/platform=macOS,variant=Mac Catalyst');
	expect(a.genericDestination({ id: 'V', type: 'visionOSDevice' })).toBe('generic/platform=visionOS');
	expect(() => a.genericDestination({ id: 'x', type: 'plan9' })).toThrow(/archive/);
});

test('archive arguments carry the chosen scheme, and the configuration only when one was asked for', () => {
	const args = a.archiveArgs({ container, scheme: 'Other Scheme', destination: { id: 'U', type: 'iOSSimulator' }, archivePath: '/a/X.xcarchive' });
	expect(args).toEqual(['-project', '/w/App.xcodeproj', '-scheme', 'Other Scheme', '-destination', 'generic/platform=iOS', '-archivePath', '/a/X.xcarchive', 'archive']);
	const full = a.archiveArgs({ container: { kind: 'workspace', path: '/w/A.xcworkspace' }, scheme: 'S', configuration: 'Release', destination: { id: 'D', type: 'iOSDevice' }, archivePath: '/a/X.xcarchive', derivedDataPath: '/dd', extra: ['-allowProvisioningUpdates'] });
	expect(full).toEqual(['-workspace', '/w/A.xcworkspace', '-scheme', 'S', '-configuration', 'Release', '-destination', 'generic/platform=iOS', '-archivePath', '/a/X.xcarchive', '-derivedDataPath', '/dd', '-allowProvisioningUpdates', 'archive']);
});

test('archives are filed where Xcode Organizer looks', () => {
	const path = a.archivePathFor({ home: '/Users/x', scheme: 'My/App:1', date: new Date(2026, 11, 20, 13, 5) });
	expect(path).toBe('/Users/x/Library/Developer/Xcode/Archives/2026-12-20/My_App_1 12-20-26, 1.05 PM.xcarchive');
});

test('export options are a plist with the method, the destination and the team', () => {
	const plist = a.exportOptionsPlist({ method: 'app-store-connect', destination: 'upload', teamId: 'AB12<&>' });
	expect(plist).toContain('<key>method</key>\n\t<string>app-store-connect</string>');
	expect(plist).toContain('<key>destination</key>\n\t<string>upload</string>');
	expect(plist).toContain('<string>AB12&lt;&amp;&gt;</string>');
	expect(plist).toContain('<key>signingStyle</key>\n\t<string>automatic</string>');
	expect(a.exportOptionsPlist({ method: 'debugging', destination: 'export' })).not.toContain('teamID');
	expect(() => a.exportOptionsPlist({ method: 'rm -rf', destination: 'export' })).toThrow(/method/);
	expect(() => a.exportOptionsPlist({ method: 'debugging', destination: 'sideways' })).toThrow(/destination/);
});

test('export arguments', () => {
	expect(a.exportArgs({ archivePath: '/a/X.xcarchive', exportPath: '/e', optionsPath: '/o.plist', auth: ['-allowProvisioningUpdates'] })).toEqual(['-exportArchive', '-archivePath', '/a/X.xcarchive', '-exportPath', '/e', '-exportOptionsPlist', '/o.plist', '-allowProvisioningUpdates']);
});

test('the Xcode account is the default, an API key is passed through as a path and ids, half a key is refused', () => {
	expect(a.authArgs({})).toEqual({ args: ['-allowProvisioningUpdates'], source: 'Xcode account' });
	// Turned off in sweetpad.build.allowProvisioningUpdates: no change to the profiles and certificates of the account.
	expect(a.authArgs({ provisioning: false })).toEqual({ args: [], source: 'Xcode account' });
	expect(a.authArgs({ keyPath: '/k/AuthKey.p8', keyId: 'K1', issuerId: 'I1', provisioning: false }).args).not.toContain('-allowProvisioningUpdates');
	expect(a.authArgs({ keyPath: '/k/AuthKey.p8', keyId: 'K1', issuerId: 'I1' })).toEqual({ args: ['-allowProvisioningUpdates', '-authenticationKeyPath', '/k/AuthKey.p8', '-authenticationKeyID', 'K1', '-authenticationKeyIssuerID', 'I1'], source: 'App Store Connect API key' });
	expect(a.authArgs({ keyPath: '/k/AuthKey.p8' })).toEqual({ error: expect.stringMatching(/rscode\.xcode\.distribution\.apiKeyId.*apiKeyIssuerId/s) });
	expect(a.authArgs({ keyId: 'K1', issuerId: 'I1' })).toEqual({ error: expect.stringMatching(/apiKeyPath/) });
});

test('methods depend on the platform of the archive', () => {
	expect(a.exportMethods('iphoneos').map((m: any) => m.method)).toEqual(['debugging', 'release-testing', 'enterprise', 'app-store-connect']);
	expect(a.exportMethods('macosx').map((m: any) => m.method)).toEqual(['developer-id', 'mac-application', 'debugging', 'app-store-connect']);
	expect(a.exportMethods(undefined).map((m: any) => m.method)).toContain('app-store-connect');
});

test('an archive is summarized from its two plists', () => {
	const summary = a.summarize({ path: '/a/X.xcarchive', info: { Name: 'App', SchemeName: 'Sch', ApplicationProperties: { CFBundleIdentifier: 'dev.x.app', Team: 'TEAM1' } }, created: '2026-12-20T01:02:16Z', app: { CFBundleShortVersionString: '1.2.3', CFBundleVersion: '45', DTPlatformName: 'iphoneos' } });
	expect(summary).toEqual({ path: '/a/X.xcarchive', name: 'App', scheme: 'Sch', bundleId: 'dev.x.app', team: 'TEAM1', version: '1.2.3', build: '45', platform: 'iphoneos', created: '2026-12-20T01:02:16Z' });
	expect(a.summarize({ path: '/p', info: {}, app: {} })).toMatchObject({ name: 'p', version: '', build: '', team: '' });
});

test('an upload names app, version, build, team and where it goes', () => {
	const text = a.uploadConfirmation({ name: 'App', bundleId: 'dev.x.app', version: '1.2.3', build: '45', team: 'TEAM1' }, 'Xcode account');
	for (const part of ['App (dev.x.app)', 'Version 1.2.3', 'Build 45', 'Team TEAM1', 'App Store Connect', 'cannot be undone', 'Xcode account']) expect(text).toContain(part);
	expect(a.uploadConfirmation({ name: 'App', bundleId: 'b', version: '', build: '', team: '' }, 'x')).toContain('Team unknown');
});

test('issues of xcodebuild output become problems', () => {
	expect(a.parseIssue('/w/A.swift:12:5: error: cannot find x in scope')).toEqual({ file: '/w/A.swift', line: 12, column: 5, severity: 'error', message: 'cannot find x in scope' });
	expect(a.parseIssue('/w/B.m:3:1: warning: unused')).toMatchObject({ severity: 'warning' });
	expect(a.parseIssue('error: Signing for "App" requires a development team.')).toEqual({ severity: 'error', message: 'Signing for "App" requires a development team.' });
	expect(a.parseIssue('** ARCHIVE SUCCEEDED **')).toBeUndefined();
});

test('the key goes beside the provisioning updates of a build, and nothing else changes one', () => {
	const args = ['-scheme', 'A', '-allowProvisioningUpdates', 'build'];
	const key = { keyPath: '/k/AuthKey.p8', keyId: 'K1', issuerId: 'I1' };
	expect(a.withKey(args, {})).toEqual({ args, source: 'Xcode account' });
	expect(a.withKey(args, key)).toEqual({ args: ['-scheme', 'A', '-allowProvisioningUpdates', '-authenticationKeyPath', '/k/AuthKey.p8', '-authenticationKeyID', 'K1', '-authenticationKeyIssuerID', 'I1', 'build'], source: 'App Store Connect API key' });
	expect(a.withKey(args, { keyPath: '/k' }).error).toMatch(/apiKeyId.*apiKeyIssuerId/);
	for (const other of [['-scheme', 'A', 'build'], ['-allowProvisioningUpdates', '-authenticationKeyPath', '/mine', 'build']]) expect(a.withKey(other, key)).toEqual({ args: other });
});

test('a manual export names the certificate and a profile for the app and both extensions', () => {
	const uuid = (digit: string) => `${digit.repeat(8)}-1111-1111-1111-111111111111`;
	const manual = { certificate: 'C3ABFA6149447DFA2D65CE68D5A4631A9F1B8AAA', profiles: ['com.example.app', 'com.example.app.widget', 'com.example.app.share'].map((bundleId, index) => ({ bundleId, uuid: uuid(String(index)) })) };
	const options = require('../lib/xmlplist').toJs(require('../lib/xmlplist').parse(a.exportOptionsPlist({ method: 'app-store-connect', destination: 'export', teamId: 'TEAM123456', manual })).root);
	expect(options).toEqual({ method: 'app-store-connect', destination: 'export', signingStyle: 'manual', teamID: 'TEAM123456', signingCertificate: manual.certificate, provisioningProfiles: { 'com.example.app': uuid('0'), 'com.example.app.widget': uuid('1'), 'com.example.app.share': uuid('2') } });
	for (const broken of [{ ...manual, certificate: 'Apple Distribution' }, { ...manual, profiles: [] }, { ...manual, profiles: [{ bundleId: 'a</key>', uuid: uuid('0') }] }, { ...manual, profiles: [{ bundleId: 'com.a', uuid: 'Name' }] }]) {
		expect(() => a.exportOptionsPlist({ method: 'app-store-connect', destination: 'export', teamId: 'TEAM123456', manual: broken })).toThrow(/certificate/);
	}
});
