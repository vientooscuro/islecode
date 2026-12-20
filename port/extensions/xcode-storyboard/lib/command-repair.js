'use strict';
// Xcode 27.3 can write shortcuts and images on UICommand, but its nib compiler rejects
// the input, modifierFlags and image keys. Only touch them on an explicit inspector edit.
const xml = require('./xml');
const { attr, elements } = xml;
const { labelOf } = require('./schema');
const { stringProperty } = require('./model');
const { idFactory, insertSpec } = require('./scenes');
const { systemItem, responderId } = require('./main-menu');
const { shortcutFlags } = require('./command-alternates');
const { shortcutTitle, singleKey, acceptsShortcut } = require('./key-commands');

function shortcutField(doc, entry) {
	const el = entry.el;
	const input = attr(el, 'input') ?? '';
	const flags = shortcutFlags(el);
	if (!flags || (!input && !flags.node && !flags.legacy) || elements(el).some(kid => attr(kid, 'key') === 'input')) return;
	const title = shortcutTitle(input, bit => flags.mask & (1 << bit)) || 'Modifiers';
	const labels = { keep: title, remove: 'None' };
	const targets = new Map();
	const actions = entry.connections.filter(item => item.kind === 'action');
	const action = actions[0];
	if (actions.length === 1 && action.destination && /^[A-Za-z_]\w*:$/.test(action.selector) && singleKey(input)) {
		const responder = responderId(doc, entry);
		const owners = action.destination === responder && entry.scene?.menu ? doc.scenes.map(s => s.controller) :
			[action.destination === responder ? entry.scene?.controller : doc.objects.get(action.destination)];
		for (const owner of owners) {
			if (!owner?.id || doc.objects.get(owner.id) !== owner || doc.constraints.has(owner.id) || doc.connections.has(owner.id) ||
				(!entry.scene?.menu && owner.scene !== entry.scene) || !acceptsShortcut(doc, owner, input, flags.mask)) continue;
			const name = attr(owner.el, 'userLabel') || attr(owner.el, 'customClass') || stringProperty(owner, 'storyboardIdentifier') || labelOf(owner.tag);
			const value = 'move-' + owner.id;
			labels[value] = 'Move to ' + name + (owners.length > 1 ? ' · ' + owner.id : '');
			targets.set(value, owner);
		}
	}
	return {
		id: 'commandShortcut', label: 'Key Equivalent', type: 'enum', required: true, values: Object.keys(labels), labels,
		repair: { input, flags, targets, selector: action?.selector },
		reason: targets.size ? 'Xcode 27.3 cannot compile this shortcut here. Move it to a controller to keep the key and selector.' :
			'Xcode 27.3 cannot compile this shortcut here. Choose None and add a Key Command to a controller.',
	};
}

function imageField(el) {
	const nodes = elements(el).filter(child => attr(child, 'key') === 'image');
	const node = nodes[0];
	const raw = attr(el, 'image');
	if (node && (nodes.length > 1 || raw !== undefined || node.name !== 'imageReference' || node.kids.length ||
		node.attrs.some(a => !['key', 'image', 'catalog', 'symbolScale'].includes(a.n)))) return;
	const name = node ? attr(node, 'image') : raw;
	if (!name) return;
	return {
		id: 'commandImage', label: 'Image', type: 'enum', required: true,
		values: ['keep', 'remove'], labels: { keep: name, remove: 'None' }, repair: { node },
		reason: 'Xcode 27.3 cannot compile this menu image. Choosing None keeps the asset in the catalog.',
	};
}

function commandRepairs(doc, entry) {
	if (systemItem(entry)) return [];
	return [shortcutField(doc, entry), imageField(entry.el)].filter(Boolean);
}

function repairCommand(doc, entry, field, value) {
	const { node, input, flags, targets, selector } = field.repair;
	const owner = targets?.get(value);
	if (value !== 'remove' && !owner) throw new Error('Choose None or a compatible controller.');
	const el = entry.el;
	if (field.id === 'commandImage') return node ? xml.removeElement(doc.xml, node) : xml.removeAttr(doc.xml, el, 'image');
	const edits = xml.removeAttr(doc.xml, el, 'input');
	if (flags.legacy) edits.push(...xml.removeAttr(doc.xml, el, 'modifierFlags'));
	if (flags.node) edits.push(...xml.removeElement(doc.xml, flags.node));
	if (!owner) return edits;
	const title = stringProperty(entry, 'discoverabilityTitle') || stringProperty(entry, 'title') || selector;
	const spec = { name: 'keyCommand', attrs: [
		['input', input], ['modifierFlags', String(flags.mask)], ['actionName', selector], ['discoverabilityTitle', title], ['id', idFactory(doc)()],
	] };
	const holder = xml.child(owner.el, 'keyCommands');
	if (holder) edits.push(...insertSpec(doc, holder, spec));
	else {
		const at = elements(owner.el).findIndex(item => ['userDefinedRuntimeAttributes', 'connections', 'variation'].includes(item.name));
		edits.push(...insertSpec(doc, owner.el, { name: 'keyCommands', kids: [spec] }, at < 0 ? undefined : at));
	}
	return edits;
}

module.exports = { commandRepairs, repairCommand };
