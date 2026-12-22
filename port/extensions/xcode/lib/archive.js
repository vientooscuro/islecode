'use strict';
// Archive and distribution: `xcodebuild archive`, `xcodebuild -exportArchive` with a generated ExportOptions.plist.
// Pure functions; the commands that run them are in distribution.js. Credentials are never read here: an API key is a
// path and two ids handed to xcodebuild, which reads the key itself.
const path = require('node:path');
const { containerArgs } = require('./xcodebuild');

const PLATFORMS = { iOS: 'iOS', tvOS: 'tvOS', watchOS: 'watchOS', visionOS: 'visionOS', macOS: 'macOS' };
const EXPORT_DESTINATIONS = ['export', 'upload'];
const METHODS = {
	debugging: 'Development',
	'release-testing': 'Release Testing (Ad Hoc)',
	enterprise: 'Enterprise',
	'app-store-connect': 'App Store Connect',
	'developer-id': 'Developer ID',
	'mac-application': 'Mac Application',
	validation: 'Validation',
};

// An archive is built for the platform, never for one simulator or device.
function genericDestination(destination) {
	if (destination?.type === 'macCatalyst') return 'generic/platform=macOS,variant=Mac Catalyst';
	const platform = PLATFORMS[/^(iOS|tvOS|watchOS|visionOS|macOS)/.exec(destination?.type ?? '')?.[1]];
	if (!platform) {
		throw new Error(`Cannot archive for ${destination?.type ?? 'this destination'}. Choose an iOS, macOS, tvOS, watchOS or visionOS destination.`);
	}
	return `generic/platform=${platform}`;
}

// Without a configuration the scheme's own Archive action decides (Release in a new project).
function archiveArgs({ container, scheme, configuration, destination, archivePath, derivedDataPath, extra = [] }) {
	return [
		...containerArgs(container),
		'-scheme',
		scheme,
		...(configuration ? ['-configuration', configuration] : []),
		'-destination',
		genericDestination(destination),
		'-archivePath',
		archivePath,
		...(derivedDataPath ? ['-derivedDataPath', derivedDataPath] : []),
		...extra,
		'archive',
	];
}

const pad = value => String(value).padStart(2, '0');

// Where Xcode's Organizer looks: Archives/<day>/<name> <MM-dd-yy>, <h.mm a>.xcarchive.
function archivePathFor({ home, scheme, date }) {
	const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
	const hours = date.getHours() % 12 || 12;
	const stamp = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}-${pad(date.getFullYear() % 100)}, ${hours}.${pad(date.getMinutes())} ${date.getHours() < 12 ? 'AM' : 'PM'}`;
	return path.join(home, 'Library/Developer/Xcode/Archives', day, `${scheme.replace(/[/:\\]/g, '_')} ${stamp}.xcarchive`);
}

const escapeXml = value => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const TEAM = /^[A-Z0-9]{10}$/;
const BUNDLE = /^[A-Za-z0-9.-]+$/;
const FINGERPRINT = /^[0-9A-F]{40}$/;
const UUID = /^[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}$/;

/**
 * `manual` signs with an identity of the Keychain, by its SHA-1, and one profile for each bundle id of the archive:
 * { certificate, cloudKit, profiles: [{ bundleId, uuid }] }. Without it Xcode signs by itself.
 */
function exportOptionsPlist({ method, destination, teamId, manual }) {
	if (!Object.hasOwn(METHODS, method)) {
		throw new Error(`Unknown export method: ${method}`);
	}
	if (!EXPORT_DESTINATIONS.includes(destination)) {
		throw new Error(`Unknown export destination: ${destination}`);
	}
	if (manual && (!TEAM.test(teamId ?? '') || !FINGERPRINT.test(manual.certificate) || manual.profiles.length === 0
		|| manual.profiles.some(({ bundleId, uuid }) => !BUNDLE.test(bundleId) || !UUID.test(uuid)))) {
		throw new Error('The export needs the team, the signing certificate and a provisioning profile for each bundle id.');
	}
	const entries = [['method', method], ['destination', destination], ['signingStyle', manual ? 'manual' : 'automatic'], ...(teamId ? [['teamID', teamId]] : []), ...(manual ? [['signingCertificate', manual.certificate]] : []),
		// Xcode asks for the environment of CloudKit when it does not sign by itself.
		...(manual?.cloudKit ? [['iCloudContainerEnvironment', method === 'debugging' ? 'Development' : 'Production']] : [])];
	const profiles = manual ? `\n\t<key>provisioningProfiles</key>\n\t<dict>\n${manual.profiles.map(({ bundleId, uuid }) => `\t\t<key>${bundleId}</key>\n\t\t<string>${uuid}</string>`).join('\n')}\n\t</dict>` : '';
	return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n${entries.map(([key, value]) => `\t<key>${key}</key>\n\t<string>${escapeXml(value)}</string>`).join('\n')}${profiles}\n</dict>\n</plist>\n`;
}

function exportArgs({ archivePath, exportPath, optionsPath, auth = [] }) {
	return ['-exportArchive', '-archivePath', archivePath, '-exportPath', exportPath, '-exportOptionsPlist', optionsPath, ...auth];
}

const keySettings = config => ({ keyPath: config.get('apiKeyPath') || undefined, keyId: config.get('apiKeyId') || undefined, issuerId: config.get('apiKeyIssuerId') || undefined });

/**
 * The arguments of a build with the API key beside -allowProvisioningUpdates: { args, source } or { error }. A build that
 * asks for no updates, or brings its own key, stays as it is and has no source to name.
 */
function withKey(args, key) {
	const at = args.indexOf('-allowProvisioningUpdates');
	if (at < 0 || args.includes('-authenticationKeyPath')) return { args };
	const auth = authArgs({ ...key, provisioning: false });
	return auth.error ? auth : { args: [...args.slice(0, at + 1), ...auth.args, ...args.slice(at + 1)], source: auth.source };
}

// The Xcode account signed in on this Mac is the default. An API key is the user's own setting: its path and ids go to
// xcodebuild as given, and a half-set key is refused instead of falling back to another credential.
function authArgs({ keyPath, keyId, issuerId, provisioning = true }) {
	const updates = provisioning ? ['-allowProvisioningUpdates'] : [];
	if (!keyPath && !keyId && !issuerId) {
		return { args: updates, source: 'Xcode account' };
	}
	const missing = [keyPath ? undefined : 'rscode.xcode.distribution.apiKeyPath', keyId ? undefined : 'rscode.xcode.distribution.apiKeyId', issuerId ? undefined : 'rscode.xcode.distribution.apiKeyIssuerId'].filter(Boolean);
	if (missing.length > 0) {
		return { error: `An App Store Connect API key needs its path, key ID and issuer ID. Set ${missing.join(' and ')}, or clear the others to use the Xcode account.` };
	}
	return { args: [...updates, '-authenticationKeyPath', keyPath, '-authenticationKeyID', keyId, '-authenticationKeyIssuerID', issuerId], source: 'App Store Connect API key' };
}

function exportMethods(platformName) {
	const order = platformName === 'macosx' ? ['developer-id', 'mac-application', 'debugging', 'app-store-connect'] : ['debugging', 'release-testing', 'enterprise', 'app-store-connect'];
	return order.map(method => ({ method, label: METHODS[method] }));
}

function summarize({ path: archive, info, created, app }) {
	return {
		path: archive,
		name: info.Name ?? path.basename(archive, '.xcarchive'),
		scheme: info.SchemeName ?? '',
		bundleId: info.ApplicationProperties?.CFBundleIdentifier ?? app.CFBundleIdentifier ?? '',
		team: info.ApplicationProperties?.Team ?? '',
		version: app.CFBundleShortVersionString ?? '',
		build: app.CFBundleVersion ?? '',
		platform: app.DTPlatformName,
		created,
	};
}

function uploadConfirmation(summary, source) {
	return [
		`Upload ${summary.name} (${summary.bundleId || 'unknown bundle id'}) to App Store Connect?`,
		`Version ${summary.version || 'unknown'}, Build ${summary.build || 'unknown'}, Team ${summary.team || 'unknown'}.`,
		`Destination: App Store Connect (TestFlight and App Store), signed in with the ${source}.`,
		'An upload cannot be undone: a build number that was uploaded cannot be used again.',
	].join('\n');
}

// `path:line:col: error: message` or a bare `error: message` of xcodebuild.
function parseIssue(line) {
	const located = /^(\/.+?):(\d+):(\d+): (error|warning): (.*)$/.exec(line);
	if (located) {
		return { file: located[1], line: Number(located[2]), column: Number(located[3]), severity: located[4], message: located[5] };
	}
	const bare = /^(error|warning): (.*)$/.exec(line);
	return bare ? { severity: bare[1], message: bare[2] } : undefined;
}

module.exports = { METHODS, genericDestination, archiveArgs, archivePathFor, exportOptionsPlist, exportArgs, authArgs, keySettings, withKey, exportMethods, summarize, uploadConfirmation, parseIssue };
