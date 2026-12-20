// Profiles signed here with a throwaway certificate (openssl), decoded with the real `security cms -D`: nothing of a real account.
import { beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

beforeAll(async () => {
	const child = require('node:child_process').spawn('/usr/bin/true');
	await Promise.race([new Promise(resolve => child.on('close', resolve)), Bun.sleep(500)]);
});

const profiles = require('../lib/profiles');
const exec = require('../lib/exec');

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'xc-prof-')));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const haveTools = existsSync('/usr/bin/openssl') && existsSync('/usr/bin/security');

const plist = (entries: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>${entries}</dict></plist>\n`;
const DAY = 86400000;
const date = (time: number) => new Date(time).toISOString().replace(/\.\d+Z$/, 'Z');

function body({ name, uuid, team = 'TEAM123456', appId, created, expires, devices = 0, extra = '', task = true }: any) {
	return plist(`<key>Name</key><string>${name}</string><key>UUID</key><string>${uuid}</string><key>TeamIdentifier</key><array><string>${team}</string></array><key>TeamName</key><string>Example Team</string><key>Platform</key><array><string>iOS</string></array>`
		+ `<key>CreationDate</key><date>${date(created)}</date><key>ExpirationDate</key><date>${date(expires)}</date>`
		+ `<key>ProvisionedDevices</key><array>${'<string>00000000-0000000000000000</string>'.repeat(devices)}</array>`
		+ `<key>DeveloperCertificates</key><array><data>AAAA</data></array>`
		+ `<key>Entitlements</key><dict><key>application-identifier</key><string>${team}.${appId}</string>${task ? '<key>get-task-allow</key><true/>' : ''}${extra}</dict>`);
}

async function sign(file: string, xml: string) {
	const source = `${file}.plist`;
	writeFileSync(source, xml);
	const result = await exec.capture('/usr/bin/openssl', ['smime', '-sign', '-signer', `${dir}/c.pem`, '-inkey', `${dir}/k.pem`, '-in', source, '-out', file, '-outform', 'DER', '-nodetach'], {});
	expect(result.code).toBe(0);
}

async function decode(file: string) {
	const result = await exec.capture('/usr/bin/security', ['cms', '-D', '-i', file], {});
	expect(result.code).toBe(0);
	return profiles.summarize(result.stdout);
}

describe.skipIf(!haveTools)('profiles signed with a throwaway certificate', () => {
	beforeAll(async () => {
		const made = await exec.capture('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${dir}/k.pem`, '-out', `${dir}/c.pem`, '-days', '2', '-subj', '/CN=Throwaway'], {});
		expect(made.code).toBe(0);
	});

	test('decodes what the view shows: team, app id, expiry, device count, entitlements', async () => {
		const now = Math.floor(Date.now() / 1000) * 1000;
		await sign(`${dir}/a.mobileprovision`, body({ name: 'iOS Team Provisioning Profile: com.example.app', uuid: 'AAAAAAAA-0000-0000-0000-000000000001', appId: 'com.example.app', created: now - DAY, expires: now + 30 * DAY, devices: 3, extra: '<key>aps-environment</key><string>development</string>' }));
		const summary = await decode(`${dir}/a.mobileprovision`);
		expect(summary).toMatchObject({ name: 'iOS Team Provisioning Profile: com.example.app', team: 'TEAM123456', appId: 'TEAM123456.com.example.app', devices: 3, certificates: 1, managed: true, kind: 'development' });
		expect(summary.expires).toBeGreaterThan(now);
		expect(profiles.expiryLabel(summary, now)).toBe('Expires in 30 days');
		expect(summary.entitlements['aps-environment']).toBe('development');
	});

	test('a file that is not a profile is refused', () => {
		expect(() => profiles.summarize(plist('<key>Other</key><string>x</string>'))).toThrow('not a provisioning profile');
	});

	test('chooses the newest unexpired profile that covers the bundle id, preferring an exact app id over a wildcard', async () => {
		const now = Math.floor(Date.now() / 1000) * 1000;
		const make = async (file: string, spec: any) => {
			await sign(`${dir}/${file}`, body(spec));
			return decode(`${dir}/${file}`);
		};
		const list = [
			await make('w.mobileprovision', { name: 'Wildcard', uuid: 'AAAAAAAA-0000-0000-0000-000000000002', appId: '*', created: now - DAY, expires: now + 90 * DAY }),
			await make('o.mobileprovision', { name: 'Old exact', uuid: 'AAAAAAAA-0000-0000-0000-000000000003', appId: 'com.example.app', created: now - 40 * DAY, expires: now + 10 * DAY }),
			await make('n.mobileprovision', { name: 'New exact', uuid: 'AAAAAAAA-0000-0000-0000-000000000004', appId: 'com.example.app', created: now - 2 * DAY, expires: now + 20 * DAY }),
			await make('e.mobileprovision', { name: 'Expired exact', uuid: 'AAAAAAAA-0000-0000-0000-000000000005', appId: 'com.example.app', created: now - 5 * DAY, expires: now - DAY }),
			await make('x.mobileprovision', { name: 'Other team', uuid: 'AAAAAAAA-0000-0000-0000-000000000006', team: 'OTHER00000', appId: 'com.example.app', created: now, expires: now + 90 * DAY }),
		];
		expect(profiles.choose(list, { team: 'TEAM123456', bundleId: 'com.example.app', now }).profile.name).toBe('New exact');
		expect(profiles.choose(list, { team: 'TEAM123456', bundleId: 'com.example.other', now }).profile.name).toBe('Wildcard');
		expect(profiles.choose(list, { team: 'TEAM123456', manual: true, specifier: 'AAAAAAAA-0000-0000-0000-000000000003', bundleId: 'com.example.app', now }).profile.name).toBe('Old exact');
		const onlyExpired = profiles.choose([list[3]], { team: 'TEAM123456', bundleId: 'com.example.app', now });
		expect(onlyExpired.profile).toBeUndefined();
		expect(onlyExpired.expired.map((item: any) => item.name)).toEqual(['Expired exact']);
		expect(profiles.expiryLabel(list[3], now)).toBe('Expired 1 day ago');
	});

	test('the difference between the entitlements of a target and of the profile', async () => {
		const now = Math.floor(Date.now() / 1000) * 1000;
		await sign(`${dir}/d.mobileprovision`, body({ name: 'P', uuid: 'AAAAAAAA-0000-0000-0000-000000000007', appId: 'com.example.app', created: now, expires: now + DAY, extra: '<key>aps-environment</key><string>development</string><key>com.apple.security.application-groups</key><array><string>group.com.example.one</string></array>' }));
		const profile = await decode(`${dir}/d.mobileprovision`);
		const rows = profiles.diffEntitlements({
			'aps-environment': 'development',
			'com.apple.security.application-groups': ['group.com.example.one', 'group.com.example.two'],
			'com.apple.developer.associated-domains': ['applinks:example.com'],
			'com.apple.security.app-sandbox': true,
			'keychain-access-groups': ['$(AppIdentifierPrefix)com.example.app'],
		}, profile, { bundleId: 'com.example.app' });
		const by = Object.fromEntries(rows.map((row: any) => [row.key, row]));
		expect(by['aps-environment'].status).toBe('ok');
		expect(by['com.apple.security.application-groups']).toMatchObject({ status: 'missing', lacking: ['group.com.example.two'] });
		expect(by['com.apple.developer.associated-domains'].status).toBe('missing');
		expect(by['keychain-access-groups'].status).toBe('missing');
		expect(by['com.apple.security.app-sandbox']).toBeUndefined();
	});
});

test('both folders where Xcode keeps profiles are searched', () => {
	expect(profiles.profileDirs('/Users/example')).toEqual(['/Users/example/Library/MobileDevice/Provisioning Profiles', '/Users/example/Library/Developer/Xcode/UserData/Provisioning Profiles']);
	expect(profiles.isProfileFile('0A1B2C3D-0000-0000-0000-00000000AAAA.mobileprovision')).toBe(true);
	expect(profiles.isProfileFile('../x.mobileprovision')).toBe(false);
	void mkdirSync;
});
