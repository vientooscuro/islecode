'use strict';
// The findings as Markdown, for an issue or an agent. Names and facts only.
const escape = text => String(text).replace(/\s+/g, ' ').replace(/[\\`*_[\]<>|#~&]/g, '\\$&');
const code = text => `\`${String(text).replace(/[`\s]+/g, ' ')}\``;

function report(folder, findings, { trusted = true } = {}) {
	const lines = [`## Project setup: ${escape(folder)}`, ''];
	if (!trusted) {
		lines.push('The workspace is not trusted: only static checks ran.', '');
	}
	if (!findings.length) {
		lines.push('No setup problems found.');
	}
	findings.forEach((finding, index) => {
		lines.push(`${index + 1}. **${escape(finding.title)}**${finding.detail ? ` (${escape(finding.detail)})` : ''}`);
		if (finding.action?.kind === 'terminal') {
			lines.push(`   - Run: ${code(finding.action.command)}`);
		}
		for (const item of finding.items ?? []) {
			lines.push(`   - ${escape(item.label)}${item.description ? `: ${escape(item.description)}` : ''}`);
		}
	});
	return `${lines.join('\n')}\n`;
}

module.exports = { report };
