'use strict';
// The tree's rows as plain data.
const { AGENTS } = require('./kinds');
const { plan, readers, totalTokens, flatten } = require('./agents');
const { formatTokens, formatBytes } = require('./tokens');
const { sharePlans } = require('./share');
const { posix } = require('path');

const files = count => `${count} ${count === 1 ? 'file' : 'files'}`;

function fileRow(model, item, seenBy, key) {
	const { file, reason } = item;
	const agents = !file.outside && file.type ? seenBy.get(file) : [];
	const partial = agents.length > 0 && agents.length < AGENTS.length;
	const names = agents.map(id => AGENTS.find(agent => agent.id === id).name);
	const skill = file.type?.kind === 'skill';
	// The name first and the folder last: a narrow side bar cuts the end.
	const shown = skill ? `${file.type.skill} (skill)` : file.outside ? file.path : posix.basename(file.path);
	const folder = file.outside ? '' : posix.dirname(file.path).replace(/^\.$/, '');
	// The action shows only where there is a link or an import to offer.
	const shareable = partial && sharePlans(model, file.path, AGENTS.map(agent => agent.id).filter(id => !agents.includes(id))).length > 0;
	const only = partial ? `only ${names.map(name => name.replace(' Code', '')).join(', ')}` : '';
	const description = [formatTokens(file.tokens), file.link ? `→ ${file.link}` : '', only, folder].filter(Boolean).join(' · ');
	return {
		id: `${key}/${file.path}`,
		kind: 'file',
		label: shown,
		description,
		icon: file.outside ? 'account' : file.link ? 'file-symlink-file' : skill ? 'tools' : file.type ? 'markdown' : 'file',
		partial,
		tooltip: [file.path, `${formatBytes(file.bytes)}, ${formatTokens(file.tokens)} tokens`, reason, file.link ? `Link to ${file.link}` : '', partial ? `Seen by ${names.join(', ')}` : '',
			file.outside ? 'Outside the workspace: listed by size, never read' : ''].filter(Boolean),
		context: ['instruction', shareable ? 'shareable' : ''].filter(Boolean).join(' '),
		abs: file.abs,
		path: file.outside ? undefined : file.path,
		expanded: true,
		children: item.imports.map(child => fileRow(model, child, seenBy, `${key}/${file.path}`)),
	};
}

function tree(model, active, options) {
	if (![...model.files.values()].length && !Object.values(model.outside).some(list => list.length)) {
		return [];
	}
	const seenBy = readers(model, options);
	return AGENTS.map(({ id, name }) => {
		const { always, onDemand } = plan(model, id, active, options);
		const rows = always.map(item => fileRow(model, item, seenBy, id));
		if (onDemand.length) {
			rows.push({
				id: `${id}/demand`, kind: 'group', label: 'On Demand', description: files(onDemand.length), icon: 'history',
				tooltip: ['Not in every request: the agent loads these when they apply'], children: onDemand.map(item => fileRow(model, item, seenBy, `${id}/demand`)),
			});
		}
		const count = flatten(always).length;
		return {
			id, kind: 'agent', agent: id, label: name, icon: 'hubot', context: 'agent',
			description: count ? `${formatTokens(totalTokens(always))} · ${files(count)}` : 'nothing always loaded',
			tooltip: [`Always loaded by ${name}${active ? ` for ${active}` : ''}`, 'Token counts are estimates'],
			children: rows,
		};
	});
}

module.exports = { tree };
