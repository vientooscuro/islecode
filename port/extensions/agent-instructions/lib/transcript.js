'use strict';
// "What the agent sees": the always-loaded files in load order, each under a header.
const { flatten } = require('./agents');
const { agentName } = require('./kinds');
const { formatTokens } = require('./tokens');

function transcript(agent, active, { always, onDemand }) {
	const parts = [`# What ${agentName(agent)} sees${active ? ` for ${active}` : ''}`];
	for (const { file } of flatten(always)) {
		parts.push(file.outside
			? `===== ${file.path} (outside the workspace, not copied, ${formatTokens(file.tokens)} tokens) =====`
			: `===== ${file.path} =====\n${file.text.trimEnd()}`);
	}
	const skills = onDemand.filter(item => item.file.type?.kind === 'skill' && item.file.front);
	if (skills.length) {
		parts.push(`===== Skills listed by name and description =====\n${skills.map(({ file }) => `- ${file.front.get('name')?.value || file.type.skill}: ${file.front.get('description')?.value ?? ''}`).join('\n')}`);
	}
	return `${parts.join('\n\n')}\n`;
}

module.exports = { transcript };
