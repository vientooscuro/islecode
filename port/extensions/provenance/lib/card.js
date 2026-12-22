'use strict';
// The text of the card. Everything from a log or from git is data: it is escaped and never trusted.
const { EXACT } = require('./match');

const AGENTS = { claude: 'Claude Code', codex: 'Codex' };

const escape = text => text.replace(/[\\`*_{}[\]<>()#+\-.!|~&$:]/g, '\\$&');

function shorten(text, max) {
	const flat = text.replace(/\s+/g, ' ').trim();
	return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

const quote = (text, max) => `> ${escape(shorten(text, max))}`;

const when = time => {
	const date = new Date(time);
	const pad = value => String(value).padStart(2, '0');
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

const commitLine = blame =>
	(blame.sha
		? `Commit ${blame.sha.slice(0, 8)} by ${escape(shorten(blame.author ?? 'unknown', 40))}, ${escape(when(blame.authorTime))}: ${escape(shorten(blame.summary ?? '', 100))}`
		: 'Not committed yet.');

const resumeCommand = session => (session.provider === 'claude' ? `claude --resume ${session.id}` : `codex resume ${session.id}`);

const confidenceLabel = match => (!match ? 'No agent conversation found' : match.confidence === EXACT ? 'Exact match' : 'Likely');

function cardBody({ match, turn, blame, relative, covered, selected }) {
	if (!match) {
		return commitLine(blame);
	}
	const parts = [];
	const about = [turn.model && escape(turn.model), escape(when(match.time)), match.session.agent && 'subagent', selected > 1 && `${covered} of ${selected} selected lines`];
	parts.push(about.filter(Boolean).join(' · '));
	parts.push('**Request**', turn.request ? quote(turn.request, 400) : 'Not recorded.');
	if (turn.brief) {
		parts.push('**Brief to the subagent**', quote(turn.brief, 200));
	}
	if (turn.explanation) {
		parts.push('**Agent**', quote(turn.explanation, 300));
	}
	const names = turn.files.map(relative);
	const rest = names.length > 5 ? `, and ${names.length - 5} more` : '';
	parts.push('**Changed in this turn**', `${names.slice(0, 5).map(escape).join(', ')}${rest}`);
	parts.push(commitLine(blame));
	return parts.join('\n\n');
}

module.exports = { AGENTS, cardBody, confidenceLabel, escape, resumeCommand, shorten };
