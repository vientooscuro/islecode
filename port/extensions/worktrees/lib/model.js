'use strict';
const path = require('path');

const GROUPS = [
	{ id: 'unsaved', label: 'Has Unsaved Work', icon: 'warning', color: 'list.warningForeground', open: true },
	{ id: 'ready', label: 'Ready to Clean', icon: 'check', color: 'testing.iconPassed', open: true },
	{ id: 'notMerged', label: 'Pushed, Not Merged', icon: 'repo-push', color: undefined, open: true },
	{ id: 'inUse', label: 'In Use', icon: 'lock', color: undefined, open: true },
	{ id: 'missing', label: 'Missing', icon: 'question', color: 'disabledForeground', open: true },
];

function formatSize(bytes) {
	const units = ['B', 'KB', 'MB', 'GB', 'TB'];
	let value = bytes;
	let unit = 0;
	while (value >= 1000 && unit < units.length - 1) {
		value /= 1000;
		unit++;
	}
	return `${value < 10 && unit ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

function formatAge(time, now = Date.now()) {
	const minutes = Math.max(0, Math.floor((now - time) / 60_000));
	if (minutes < 60) {
		return `${minutes}m`;
	}
	const hours = Math.floor(minutes / 60);
	if (hours < 24) {
		return `${hours}h`;
	}
	const days = Math.floor(hours / 24);
	return days < 60 ? `${days}d` : `${Math.floor(days / 30)}mo`;
}

const HOW = {
	ancestor: base => `Merged into ${base}`,
	'patch-id': base => `Its commits are in ${base} under other ids (same patch ids)`,
	'empty-merge': base => `Its changes are already in ${base} (merging would change nothing)`,
	squash: base => `Squash-merged into ${base} (same patch id)`,
};

const mergedText = merged => (merged ? HOW[merged.how](merged.base) : undefined);

const name = item => item.branch ?? (item.lastCommit?.short ?? item.head?.slice(0, 7) ?? path.basename(item.path));

/** The muted text of a row, the most telling facts first since a narrow view cuts the end. */
function description(item, size, now = Date.now()) {
	const parts = [...item.reasons];
	if (size) {
		parts.push(formatSize(size.total));
		if (size.build > size.total / 10) {
			parts.push(`${formatSize(size.build)} build`);
		}
	}
	if (item.group === 'ready' && item.merged && item.merged.how !== 'ancestor') {
		parts.push('squashed');
	}
	const distance = [item.ahead ? `↑${item.ahead}` : '', item.behind ? `↓${item.behind}` : ''].join('');
	if (distance) {
		parts.push(distance);
	}
	if (item.activity) {
		parts.push(formatAge(item.activity, now));
	}
	return parts.join(' · ');
}

module.exports = { GROUPS, formatSize, formatAge, mergedText, description, name };
