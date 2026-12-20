'use strict';
// A missing metrics element inherits the container's bars. An explicit <nil> hides that bar.
const xml = require('./xml');
const { attr, elements } = xml;
const { SIMULATED_CONTROLLERS } = require('./schema');
const METRICS = {
	status: {
		label: 'Status Bar', key: 'simulatedStatusBarMetrics',
		tags: { default: 'simulatedStatusBarMetrics', lightContent: 'simulatedStatusBarMetrics', darkContent: 'simulatedStatusBarMetrics' },
	},
	top: { label: 'Top Bar', key: 'simulatedTopBarMetrics', tags: { navigationBar: 'simulatedNavigationBarMetrics' } },
	bottom: { label: 'Bottom Bar', key: 'simulatedBottomBarMetrics', tags: { toolbar: 'simulatedToolbarMetrics', tabBar: 'simulatedTabBarMetrics' } },
};

function metric(el, name) {
	const { key, tags } = METRICS[name];
	if (attr(el, key) !== undefined) return;
	const values = elements(el).filter(node => attr(node, 'key') === key);
	if (!values.length) return { mode: 'inferred' };
	const node = values[0];
	if (values.length !== 1 || node.attrs.some(a => ['id', 'ref', 'reference', 'source', 'target', 'destination'].includes(a.n))) return;
	if (node.name === 'nil') return { mode: 'none', node };
	const mode = Object.keys(tags).find(key => tags[key] === node.name);
	if (!mode) return;
	if (name === 'status') return { mode: attr(node, 'statusBarStyle') ?? 'default', node };
	const bar = { mode, node, style: attr(node, 'barStyle') ?? 'default', translucent: attr(node, 'translucent') !== 'NO' };
	if (name === 'top') bar.prompted = attr(node, 'prompted') !== 'NO';
	return bar;
}

/** Preview settings, separate from a navigation controller's real bars. */
function simulatedBars(el) {
	const result = {};
	for (const name of Object.keys(METRICS)) {
		const { node, ...value } = (el && metric(el, name)) ?? { mode: 'inferred' };
		result[name] = value;
	}
	return result;
}

function simulatedBarSection(doc, entry) {
	if (entry.tag === 'window') return;
	if (entry.kind === 'controller' && !SIMULATED_CONTROLLERS.includes(entry.tag)) return;
	const fields = [];
	for (const [name, { label, tags }] of Object.entries(METRICS)) {
		if (doc.platform === 'tvos' && name !== 'top') continue;
		if (doc.kind === 'xib' && name === 'status') continue;
		const bar = metric(entry.el, name);
		if (!bar) continue;
		const id = 'simulated' + label.replace(' ', '');
		fields.push({ id, type: 'enum', label, simulatedBar: name, def: bar.mode, values: ['inferred', 'none', ...Object.keys(tags)] });
		if (!bar.style) continue;
		fields.push(
			{ id: id + 'Style', type: 'enum', label: label + ' Style', source: bar.node, attr: 'barStyle', values: ['default', 'black'], def: 'default' },
			{ id: id + 'Translucent', type: 'bool', label: label + ' Translucent', source: bar.node, attr: 'translucent', def: true },
		);
		if (name === 'top') fields.push({ id: id + 'Prompted', type: 'bool', label: 'Show Prompt', source: bar.node, attr: 'prompted', def: true });
	}
	if (fields.length) return { section: 'Simulated Bars', fields };
}

function editSimulatedBar(doc, el, name, value, addChild) {
	const old = metric(el, name);
	const { key, tags } = METRICS[name];
	if (!old) throw new Error('This bar has an ambiguous representation.');
	const mode = value || 'inferred';
	if (old.mode === mode) return [];
	const node = old.node;
	const tag = mode === 'none' ? 'nil' : tags[mode];
	if (node && node.name === tag && name === 'status') {
		return mode === 'default' ? xml.removeAttr(doc.xml, node, 'statusBarStyle') : xml.setAttr(doc.xml, node, 'statusBarStyle', mode);
	}
	const known = name === 'status' ? ['key', 'statusBarStyle'] : name === 'top' ? ['key', 'barStyle', 'translucent', 'prompted'] : ['key', 'barStyle', 'translucent'];
	if (node && (node.kids.length || node.attrs.some(a => !known.includes(a.n)))) throw new Error('This simulated bar contains additional properties.');
	if (mode === 'inferred') return xml.removeElement(doc.xml, node);
	const attrs = [['key', key]];
	if (mode !== 'none') {
		if (name === 'status' && mode !== 'default') attrs.push(['statusBarStyle', mode]);
		if (old.style && old.style !== 'default') attrs.push(['barStyle', old.style]);
		if (old.translucent === false) attrs.push(['translucent', 'NO']);
	}
	const spec = { name: tag, attrs };
	return node ? [{ start: node.s, end: node.e, text: xml.render(spec, '') }] : addChild(doc, el, spec);
}

module.exports = { simulatedBars, simulatedBarSection, editSimulatedBar };
