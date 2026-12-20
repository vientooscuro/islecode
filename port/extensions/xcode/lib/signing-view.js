'use strict';
// The Signing view of a target: per configuration the team, style, bundle id and entitlements as the project says them,
// and, once the profiles were read on request, the profile a build would use against those entitlements. Pure: the
// caller reads files and runs `security`.
const { layers, effective } = require('./build-settings');
const profiles = require('./profiles');
const provisioning = require('./provisioning');

const PLATFORMS = { iphoneos: 'iOS', macosx: 'macOS', watchos: 'watchOS', appletvos: 'tvOS', xros: 'visionOS' };

/** What the project file says about signing, for each configuration of `target`. `external` holds loaded xcconfigs. */
function configurationsOf(project, target, external) {
	const attributes = project.root.attributes?.TargetAttributes?.[target.id];
	return project.configurations(target.id).map(config => {
		const values = effective(layers(project, target.id, config.name, external));
		const get = key => values.get(key)?.value;
		return {
			name: config.name,
			team: get('DEVELOPMENT_TEAM') ?? '',
			style: get('CODE_SIGN_STYLE') ?? attributes?.ProvisioningStyle ?? 'Automatic',
			bundleId: get('PRODUCT_BUNDLE_IDENTIFIER') ?? '',
			specifier: get('PROVISIONING_PROFILE_SPECIFIER') ?? '',
			identity: get('CODE_SIGN_IDENTITY') ?? '',
			entitlementsFile: get('CODE_SIGN_ENTITLEMENTS') ?? '',
			platform: PLATFORMS[get('SDKROOT')] ?? 'iOS',
			signingAllowed: get('CODE_SIGNING_ALLOWED') !== 'NO',
		};
	});
}

/** The state of one configuration once profiles are known. `entitlements` is the target's, as a plain object. */
function assess(config, entitlements, found, now = Date.now()) {
	const manual = config.style === 'Manual';
	const choice = profiles.choose(found, { team: config.team || undefined, bundleId: config.bundleId, specifier: config.specifier, manual, now, platform: config.platform });
	const profile = choice.profile;
	const diff = profile ? profiles.diffEntitlements(entitlements, profile, { bundleId: config.bundleId }) : [];
	const lacking = diff.filter(row => row.status !== 'ok');
	const problems = [];
	if (!config.team) {
		problems.push('The target has no development team. Choose one in Target Settings.');
	}
	if (!profile) {
		problems.push(choice.expired.length > 0 ? `The only matching profile expired (${choice.expired.map(item => item.name).join(', ')}).` : manual ? `No profile named "${config.specifier || '(none set)'}" is installed for this team.` : `No installed profile covers ${config.bundleId || 'this bundle id'}.`);
	} else {
		const days = profile.expires === undefined ? Infinity : (profile.expires - now) / 86400000;
		if (days < 14) {
			problems.push(`${profiles.expiryLabel(profile, now)}.`);
		}
		if (lacking.length > 0) {
			problems.push(`The profile lacks: ${lacking.map(row => row.key).join(', ')}.`);
		}
	}
	return {
		profile: profile && { name: profile.name, uuid: profile.uuid, team: profile.team, teamName: profile.teamName, appId: profile.appId, kind: profile.kind, managed: profile.managed, expires: profile.expires, expiry: profiles.expiryLabel(profile, now), devices: profile.devices, allDevices: profile.allDevices, certificates: profile.certificates },
		candidates: choice.candidates,
		diff: diff.map(row => ({ key: row.key, status: row.status, wanted: row.wanted, granted: row.granted })),
		outside: provisioning.outsideXcodebuild(entitlements),
		problems,
		next: problems.length > 0 && config.signingAllowed ? (manual ? 'Download the profile from the account, or switch to automatic signing, then read the profiles again.' : 'Run Create or Update Provisioning Profile, then read the profiles again.') : undefined,
	};
}

module.exports = { configurationsOf, assess };
