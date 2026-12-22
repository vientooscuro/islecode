'use strict';
// Create or Update Provisioning Profile: the xcodebuild call, the words of the confirmation, what Apple's tools cannot
// create this way, and a readable cause for a signing error of xcodebuild. Nothing here runs anything or reads a secret.
const { authArgs } = require('./archive');

/** RSCode's own page, named before Xcode's in every message about an account. */
const ACCOUNTS = 'Settings > Build, Execution, Debugging > Xcode > Apple Accounts';

const PORTAL = 'https://developer.apple.com/account/resources';
const LINKS = {
	identifiers: `${PORTAL}/identifiers/list`,
	appGroups: `${PORTAL}/identifiers/list/applicationGroup`,
	iCloud: `${PORTAL}/identifiers/list/cloudContainer`,
	merchants: `${PORTAL}/identifiers/list/merchant`,
	certificates: `${PORTAL}/certificates/list`,
	profiles: `${PORTAL}/profiles/list`,
	devices: `${PORTAL}/devices/list`,
	keys: `${PORTAL}/authkeys/list`,
	requests: 'https://developer.apple.com/contact/request/',
};

// Capabilities Apple grants after a request: the entitlement is written here, the profile cannot carry it until then.
const NEEDS_REQUEST = [
	['com.apple.developer.family-controls', 'Family Controls'],
	['com.apple.developer.usernotifications.critical-alerts', 'Critical Alerts'],
	['com.apple.developer.networking.multicast', 'Multicast Networking'],
	['com.apple.developer.driverkit', 'DriverKit'],
	['com.apple.developer.carplay-', 'CarPlay'],
	['com.apple.developer.healthkit.recalibrate-estimates', 'HealthKit Recalibrate Estimates'],
];

/** The things in a target's entitlements that xcodebuild cannot create in the account, each with the page to do it on. */
function outsideXcodebuild(entitlements) {
	const found = [];
	const groups = entitlements?.['com.apple.security.application-groups'];
	if (Array.isArray(groups) && groups.length > 0) {
		found.push({ what: `App group identifiers (${groups.join(', ')})`, why: 'xcodebuild enables the capability on the app id, but the group itself is created in the account.', link: LINKS.appGroups });
	}
	const containers = entitlements?.['com.apple.developer.icloud-container-identifiers'];
	if (Array.isArray(containers) && containers.length > 0) {
		found.push({ what: `iCloud containers (${containers.join(', ')})`, why: 'A container is created in the account, then xcodebuild adds it to the profile.', link: LINKS.iCloud });
	}
	if (entitlements?.['aps-environment'] !== undefined) {
		found.push({ what: 'Push notifications: the key or certificate that sends them', why: 'The capability is enabled on the app id; the APNs authentication key (or push certificate) your server signs with is created in the account.', link: LINKS.keys });
	}
	const merchants = entitlements?.['com.apple.developer.in-app-payments'];
	if (Array.isArray(merchants) && merchants.length > 0) {
		found.push({ what: `Apple Pay merchant identifiers (${merchants.join(', ')})`, why: 'Merchant ids and their certificates are created in the account.', link: LINKS.merchants });
	}
	for (const key of Object.keys(entitlements ?? {})) {
		const match = NEEDS_REQUEST.find(([prefix]) => key.startsWith(prefix));
		if (match) {
			found.push({ what: match[1], why: 'Apple grants this capability on request; the profile cannot include it before.', link: LINKS.requests });
		}
	}
	return found;
}

/**
 * The arguments of the update: a build for a generic device, which signs the products and so makes Xcode's signing
 * machinery create or refresh the app id, the capabilities, the certificate and the profile. `register` adds device
 * registration, which is a change of the account of its own.
 */
function updateArgs({ project, scheme, configuration, platform = 'iOS', register = false, deviceId, key = {}, provisioning = true }) {
	if (!provisioning) {
		return { error: 'Provisioning updates are turned off by sweetpad.build.allowProvisioningUpdates. Turn it on to let xcodebuild talk to your Apple account.' };
	}
	const auth = authArgs({ keyPath: key.path || undefined, keyId: key.id || undefined, issuerId: key.issuer || undefined, provisioning: true });
	if (auth.error) {
		return { error: auth.error };
	}
	if (register && (typeof deviceId !== 'string' || !/^[A-Fa-f0-9]+(?:-[A-Fa-f0-9]+)*$/.test(deviceId))) {
		return { error: 'Choose a physical device to register.' };
	}
	const args = ['-project', project, '-scheme', scheme, ...(configuration ? ['-configuration', configuration] : []), '-destination', register ? `id=${deviceId}` : `generic/platform=${platform}`, ...auth.args, ...(register ? ['-allowProvisioningDeviceRegistration'] : []), 'build'];
	return { args, source: auth.source };
}

/** The text of the modal: exactly what may change in the Apple account. */
function confirmation({ target, scheme, additionalTargets = [], bundleId, team, capabilities, register, deviceName, source, outside }) {
	const lines = [
		`Target ${target}, bundle id ${bundleId || 'unknown'}${team ? `, team ${team}` : ''}.`,
		...(scheme ? [`Scheme ${scheme}. Signing can also update profiles for dependencies${additionalTargets.length ? ` and these build targets: ${additionalTargets.join(', ')}` : ''}.`] : []),
		`xcodebuild signs in with the ${source} and may, in the Apple Developer account:`,
		'  - register or update the app id of the bundle id above;',
		`  - turn on the capabilities of the target${capabilities.length > 0 ? ` (${capabilities.join(', ')})` : ''} on that app id;`,
		'  - create a development certificate if the team has none usable;',
		'  - create or renew the provisioning profile.',
		register ? `It may also register the destination device${deviceName ? ` (${deviceName})` : ''} in the account.` : 'Update Profile will not register any device. Registration requires choosing a device and confirming separately.',
		'It does not delete anything. Changes in the account are visible to your team and cannot be undone from here.',
	];
	if (outside.length > 0) {
		lines.push('', `It cannot create: ${outside.map(item => item.what).join('; ')}. Those are made on the Apple Developer website.`);
	}
	return lines.join('\n');
}

const CAUSES = [
	{ test: /No Accounts|no account for team|Add a new account|No account found/i, title: 'No Apple account is available to xcodebuild', next: `Add an App Store Connect API key in ${ACCOUNTS}, or sign in under Xcode > Settings > Accounts, then run the command again.` },
	{ test: /Your team has no devices|no devices from which to generate a provisioning profile/i, title: 'The team has no registered device', next: 'Register a device: run the command again with "Register this device" chosen, or add one on the Devices page.', link: LINKS.devices },
	{ test: /doesn.t include the currently selected device|does not include the currently selected device|doesn.t include .* device/i, title: 'The profile does not include this device', next: 'Run the command with device registration chosen, or add the device on the Devices page and update the profile.', link: LINKS.devices },
	{ test: /doesn.t include signing certificate|no signing certificate|No signing certificate|Failed to create provisioning profile.*certificate|valid signing identities/i, title: 'No usable signing certificate', next: 'Run the command to let xcodebuild create a development certificate, or create or download one on the Certificates page. The private key must be in this Mac\'s keychain.', link: LINKS.certificates },
	{ test: /cannot be registered to your development team because it is not available|bundle identifier .* is not available|already (been )?(registered|taken)/i, title: 'The bundle id belongs to another team', next: 'Choose a bundle id that is unique to your team in Target Settings, then run the command again.', link: LINKS.identifiers },
	{ test: /application-groups|App Groups?\b.*(not|isn.t|doesn.t)|group\.[A-Za-z0-9.-]+ .*(not|doesn.t)/i, title: 'The app group is missing from the account', next: 'Create the app group on the Identifiers page (App Groups), then run the command again.', link: LINKS.appGroups },
	{ test: /icloud-container|iCloud container/i, title: 'The iCloud container is missing from the account', next: 'Create the container on the Identifiers page (iCloud Containers), then run the command again.', link: LINKS.iCloud },
	{ test: /doesn.t (include|support) the .* (entitlement|capability)|doesn.t match the entitlements|entitlements? .* not (found|allowed|included)|Entitlement .* not permitted/i, title: 'The profile lacks a capability of the target', next: 'Run the command again: xcodebuild enables the capability on the app id and renews the profile. If it fails again, the capability may need a request to Apple.', link: LINKS.requests },
	{ test: /No profile for team .* matching|couldn.t find any provisioning profiles matching/i, title: 'The named provisioning profile is not installed', next: 'Download the profile from your account (Profiles page), install it by opening it, or switch the target to automatic signing and run Create or Update Provisioning Profile.', link: LINKS.profiles },
	{ test: /No profiles for .* were found|couldn.t find any .* provisioning profiles matching|Automatic signing is disabled|requires a provisioning profile/i, title: 'No provisioning profile matches the bundle id', next: 'Run Create or Update Provisioning Profile. For a manually signed target, download the profile or fix its name in Target Settings.', link: LINKS.profiles },
	{ test: /requires a development team|Signing for .* requires a development team/i, title: 'The target has no development team', next: 'Choose a team in Target Settings (Signing), then run the command again.' },
	{ test: /Communication with Apple failed|network|timed out|offline|could not connect/i, title: 'xcodebuild could not reach Apple', next: 'Check the network connection and try again.' },
	{ test: /PLA Update available|agreement/i, title: 'An agreement of the developer account is waiting', next: 'Accept the updated agreement on the Apple Developer website, then run the command again.', link: 'https://developer.apple.com/account' },
	{ test: /Unable to (authenticate|process request)|authentication key|Invalid .* key|401|403/i, title: 'The Apple account or the API key was refused', next: `Check the key in ${ACCOUNTS}, and that it has the Developer or Admin role. Without a key, sign in again under Xcode > Settings > Accounts.`, link: LINKS.keys },
];

/** Reads xcodebuild's output: `{ title, next, link, line }` for the first known signing error, else undefined. */
function explain(output) {
	const errors = String(output).split('\n').map(line => line.trim()).filter(line => /error:|BUILD FAILED/.test(line));
	for (const line of errors.length > 0 ? errors : String(output).split('\n')) {
		const cause = CAUSES.find(item => item.test.test(line));
		if (cause) {
			return { title: cause.title, next: cause.next, link: cause.link, line: line.replace(/^.*error: /, '') };
		}
	}
	return undefined;
}

module.exports = { ACCOUNTS, LINKS, outsideXcodebuild, updateArgs, confirmation, explain, NEEDS_REQUEST };
