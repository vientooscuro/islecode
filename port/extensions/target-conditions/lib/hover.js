'use strict';
// The hover of an `#if`, `#elseif` or `#else` line: which application targets of the project compile its branch for
// the chosen configuration and destination. Markdown with theme icons, no HTML.

const SDK_LABEL = {
	iphoneos: 'iOS Device', iphonesimulator: 'iOS Simulator', macosx: 'macOS', appletvos: 'tvOS Device', appletvsimulator: 'tvOS Simulator',
	watchos: 'watchOS Device', watchsimulator: 'watchOS Simulator', xros: 'visionOS Device', xrsimulator: 'visionOS Simulator',
};

const escape = text => String(text).replace(/[\\`*_{}[\]()#+\-.!|<>]/g, '\\$&');

/** A short label of the SDK the settings are for; no SDK means each target's own device SDK. */
function sdkLabel(sdk) {
	return sdk ? SDK_LABEL[sdk] ?? sdk : 'No Destination';
}

/**
 * Markdown for the hover. `rows` from model.branchRows; `chosen` is { target, configuration, sdk } or undefined;
 * `note` explains why nothing is dimmed in this file, when that is the case.
 */
function hoverText({ kind, rows, chosen, note, loading }) {
	const lines = [];
	const header = chosen ? `${escape(chosen.target)} · ${escape(chosen.configuration)} · ${escape(sdkLabel(chosen.sdk))}` : 'No target chosen';
	lines.push(`**Target Conditions** (${header})`);
	if (note) lines.push('', escape(note));
	if (loading) lines.push('', '$(loading~spin) Reading the build settings…');
	if (rows.length) {
		lines.push('', `Application targets taking this \`#${kind}\` branch:`, '');
		for (const row of rows) {
			const chosenMark = chosen && row.name === chosen.target ? ' (chosen)' : '';
			let text;
			if (!row.member) text = `$(circle-slash) ${escape(row.name)}${chosenMark}: this file is not in the target`;
			else if (row.state === 'active') text = `$(check) ${escape(row.name)}${chosenMark}: takes it`;
			else if (row.state === 'inactive') text = `$(close) ${escape(row.name)}${chosenMark}: skips it`;
			else if (row.unknowns.length) text = `$(question) ${escape(row.name)}${chosenMark}: depends on ${row.unknowns.map(name => `\`${name.replace(/`/g, '')}\``).join(', ')}`;
			else text = `$(question) ${escape(row.name)}${chosenMark}: depends on an enclosing condition that is not known`;
			lines.push(`- ${text}`);
		}
	}
	return lines.join('\n');
}

module.exports = { hoverText, sdkLabel };
