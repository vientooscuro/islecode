'use strict';
// Provisioning profiles as the signing view needs them: what a profile says (team, app id, expiry, devices, entitlements)
// and how a target's entitlements compare. A profile is decoded with `security cms -D -i` only when the user asks; its
// content goes nowhere but this summary, never to a log. The certificates inside are counted, not read.
const path = require('node:path');
const { parse, toJs } = require('./xmlplist');

/** The folders Xcode keeps profiles in: the old MobileDevice folder and the newer UserData one. */
const profileDirs = home => [path.join(home, 'Library/MobileDevice/Provisioning Profiles'), path.join(home, 'Library/Developer/Xcode/UserData/Provisioning Profiles')];

const PROFILE_FILE = /^[0-9A-Fa-f-]{8,64}\.(mobileprovision|provisionprofile)$/;
const isProfileFile = name => PROFILE_FILE.test(name);

const asDate = value => {
	const time = Date.parse(typeof value === 'string' ? value : String(value?.raw ?? '').replace(/<[^>]+>/g, ''));
	return Number.isNaN(time) ? undefined : time;
};

/** The summary of a decoded profile (the XML plist `security cms -D` prints). Throws when it is not a profile. */
function summarize(xml) {
	const document = toJs(parse(xml).root);
	if (typeof document?.UUID !== 'string' || typeof document?.Name !== 'string') {
		throw new Error('This is not a provisioning profile.');
	}
	const entitlements = document.Entitlements && typeof document.Entitlements === 'object' ? document.Entitlements : {};
	const devices = Array.isArray(document.ProvisionedDevices) ? document.ProvisionedDevices.length : 0;
	return {
		name: document.Name,
		uuid: document.UUID,
		team: Array.isArray(document.TeamIdentifier) ? String(document.TeamIdentifier[0] ?? '') : '',
		teamName: typeof document.TeamName === 'string' ? document.TeamName : '',
		appIdName: typeof document.AppIDName === 'string' ? document.AppIDName : '',
		appId: String(entitlements['application-identifier'] ?? entitlements['com.apple.application-identifier'] ?? ''),
		appPrefix: document.ApplicationIdentifierPrefix?.[0],
		platforms: Array.isArray(document.Platform) ? document.Platform.map(String) : [],
		created: asDate(document.CreationDate),
		expires: asDate(document.ExpirationDate),
		devices,
		allDevices: document.ProvisionsAllDevices === 'true' || document.ProvisionsAllDevices === true,
		certificates: Array.isArray(document.DeveloperCertificates) ? document.DeveloperCertificates.length : 0,
		managed: /^(iOS|Mac|tvOS|watchOS|visionOS|XR)( Team)? (Provisioning|Development)/.test(document.Name) || /Team Provisioning Profile/.test(document.Name),
		kind: entitlements['get-task-allow'] === true || entitlements['get-task-allow'] === 'true' ? 'development' : document.ProvisionsAllDevices ? 'enterprise' : devices > 0 ? 'ad hoc' : 'distribution',
		entitlements,
	};
}

/** Does the profile's application identifier ("TEAM.com.example.app" or "TEAM.com.example.*") cover the bundle id? */
function coversBundle(profile, bundleId) {
	const prefix = `${profile.appPrefix || profile.team}.`;
	if (!profile.appId.startsWith(prefix) || !bundleId) {
		return false;
	}
	const pattern = profile.appId.slice(prefix.length);
	return pattern === '*' || pattern === bundleId || (pattern.endsWith('*') && bundleId.startsWith(pattern.slice(0, -1)));
}

const specificity = (profile, bundleId) => (profile.appId.endsWith(`.${bundleId}`) ? 2 : 1);

/**
 * The profile a build would pick. `specifier` is PROVISIONING_PROFILE_SPECIFIER (a name or a UUID) for manual signing;
 * automatic signing takes the newest profile of the team that covers the bundle id. Expired profiles are not chosen but
 * reported through `expired`.
 */
function choose(profiles, { team, bundleId, specifier, manual, now = Date.now(), platform }) {
	const usable = profile => profile.expires === undefined || profile.expires > now;
	const forPlatform = profile => !platform || profile.platforms.length === 0 || profile.platforms.some(item => item.toLowerCase() === platform.toLowerCase());
	const pool = profiles.filter(profile => (!team || profile.team === team) && forPlatform(profile) && coversBundle(profile, bundleId)
		&& (!manual || (specifier && (profile.name === specifier || profile.uuid === specifier))));
	const live = pool.filter(usable);
	const best = live.sort((a, b) => specificity(b, bundleId) - specificity(a, bundleId) || (b.created ?? 0) - (a.created ?? 0))[0];
	return { profile: best, expired: best ? [] : pool.filter(profile => !usable(profile)), candidates: pool.length };
}

// Entitlements a profile has to grant; the others (sandbox, hardened runtime) are the app's own business.
const NEEDS_PROFILE = key => key === 'aps-environment' || key === 'application-identifier' || key === 'keychain-access-groups' || key === 'com.apple.security.application-groups' || key.startsWith('com.apple.developer.');

const covers = (granted, wanted) => granted === wanted || (typeof granted === 'string' && granted.endsWith('*') && typeof wanted === 'string' && wanted.startsWith(granted.slice(0, -1)));

/** `target` is the entitlements of the target as a plain object; variables are filled in with the team. */
function diffEntitlements(target, profile, { team = profile?.team, bundleId } = {}) {
	const fill = value => (typeof value === 'string' ? value.replaceAll('$(AppIdentifierPrefix)', `${profile?.appPrefix || team}.`).replaceAll('$(TeamIdentifierPrefix)', `${team}.`).replaceAll('$(CFBundleIdentifier)', bundleId ?? '') : value);
	const rows = [];
	for (const [key, raw] of Object.entries(target ?? {})) {
		if (!NEEDS_PROFILE(key)) {
			continue;
		}
		const wanted = Array.isArray(raw) ? raw.map(fill) : fill(raw);
		const granted = profile?.entitlements?.[key];
		if (granted === undefined) {
			rows.push({ key, status: 'missing', wanted, granted });
		} else if (Array.isArray(wanted)) {
			const list = Array.isArray(granted) ? granted : [granted];
			const lacking = wanted.filter(item => !list.some(entry => covers(entry, item)));
			rows.push({ key, status: lacking.length > 0 ? 'missing' : 'ok', wanted, granted, lacking });
		} else {
			rows.push({ key, status: Array.isArray(granted) ? (granted.some(item => covers(item, wanted)) ? 'ok' : 'different') : covers(granted, wanted) ? 'ok' : 'different', wanted, granted });
		}
	}
	// The other direction: a capability the profile has and the target does not use is harmless, so it is not listed.
	return rows;
}

/** A line of text for a profile's state against a time. */
function expiryLabel(profile, now = Date.now()) {
	if (profile.expires === undefined) {
		return 'No expiry date';
	}
	const diff = profile.expires - now;
	const days = Math.floor(Math.abs(diff) / 86400000);
	if (diff < 0) {
		return days === 0 ? 'Expired today' : `Expired ${days} day${days === 1 ? '' : 's'} ago`;
	}
	return days === 0 ? 'Expires today' : `Expires in ${days} day${days === 1 ? '' : 's'}`;
}

module.exports = { profileDirs, isProfileFile, summarize, coversBundle, choose, diffEntitlements, expiryLabel };
