'use strict';
// How a class is drawn. A class of the catalog names its look; a class of another vendor is drawn as the standard control
// it stands for: by the user's choice, by its base class in the code, then by its name. Only the drawing changes.
const LOOKS = ['form', 'button', 'label', 'link', 'edit', 'memo', 'checkbox', 'radio', 'switch', 'combo', 'listbox', 'group', 'panel', 'tabs', 'image', 'progress', 'slider', 'scrollbar', 'grid', 'tree', 'menubar', 'toolbar', 'statusbar', 'splitter', 'date', 'spin', 'shape', 'line', 'web', 'chart', 'calendar', 'spacer', 'component', 'unknown'];

const HINTS = [
	[/(data|image|action|string|tool|binding)?(source|dataset|query|connection|table(?!view|layout)|adapter|images?list|actionlist|manager|provider|timer|dialog|client|server|storage|socket|popupmenu|contextmenu|notifyicon|worker|watcher|stylebook)$/i, 'component'],
	[/radio.?(group|box)|check.?group|group.?box|titled/i, 'group'],
	[/radio/i, 'radio'],
	[/toggle.?switch|switch/i, 'switch'],
	[/check.?(list|combo)|list.?box|list.?view|^list$|checklist/i, 'listbox'],
	[/check/i, 'checkbox'],
	[/spin|up.?down|numeric|number|calc/i, 'spin'],
	[/combo|drop.?down(?!button)|lookup|choice/i, 'combo'],
	[/calendar(?!combo)/i, 'calendar'],
	[/date|time.?(edit|pick)/i, 'date'],
	[/link/i, 'link'],
	[/button|btn/i, 'button'],
	[/grid(?!panel|layout|pane)|table(?!layout)|spreadsheet|cells/i, 'grid'],
	[/tree/i, 'tree'],
	[/rich|memo|text.?area|code.?edit|syn.?edit|scintilla/i, 'memo'],
	[/edit|text.?(box|field)|mask|input/i, 'edit'],
	[/label|caption|^text$|html.?text/i, 'label'],
	[/progress|gauge|meter/i, 'progress'],
	[/track|slider/i, 'slider'],
	[/scroll.?bar/i, 'scrollbar'],
	[/page.?control|tab.?(control|bar|pane|widget|view)|notebook|pager/i, 'tabs'],
	[/chart|graph|plot/i, 'chart'],
	[/browser|web.?view|html/i, 'web'],
	[/menu.?(bar|strip)|main.?menu/i, 'menubar'],
	[/ribbon|tool.?(bar|strip)|nav.?bar|dock.?(control|bar)/i, 'toolbar'],
	[/status/i, 'statusbar'],
	[/splitter/i, 'splitter'],
	[/image|picture|photo|svg|bitmap|glyph|paint/i, 'image'],
	[/bevel|separator|divider|line/i, 'line'],
	[/shape|rectangle|circle|ellipse|round/i, 'shape'],
	[/panel|pane|box|layout|container|frame|card|widget|group/i, 'panel'],
];

/** `TcxDBButtonEdit`, `Guna.UI2.WinForms.Guna2Button`, `com.acme.JFancyTable`: the vendor's prefix is no hint. */
function guess(cls) {
	const name = String(cls).split(/[.:]/).at(-1).replace(/^(?:T(?=[A-Za-z]))/, '').replace(/^(?:cx|dx|adv|Rz|Jv|lmd|sp?|alphacontrols|Guna\d*|Bunifu|Krypton|Metro|Material|Telerik|Rad|Ultra|Xtra|JB|Q|J)(?=[A-Z])/, '');
	if (/button.?edit|edit.?button/i.test(name)) return 'edit';
	return HINTS.find(([pattern]) => pattern.test(name))?.[1] ?? 'unknown';
}

function lookFor(cls, { classes, standIns = {}, bases = new Map() }) {
	const known = name => classes[name]?.look ?? classes[name?.split(/[.:]+/).at(-1)]?.look;
	const chosen = standIns[cls];
	if (LOOKS.includes(chosen)) return { look: chosen, standIn: 'chosen' };
	if (known(cls)) return { look: known(cls) };
	let base = bases.get(cls);
	for (let depth = 0; base && depth < 16; depth++) {
		// The VCL keeps the behavior in TCustomEdit and publishes it in TEdit.
		const look = known(base) ?? known(base.replace(/^TCustom(?=[A-Z])/, 'T')) ?? (bases.has(base) || guess(base) === 'unknown' ? undefined : guess(base));
		if (look) return { look, standIn: base };
		base = bases.get(base);
	}
	const look = guess(cls);
	return look === 'unknown' ? { look } : { look, standIn: 'name' };
}

module.exports = { LOOKS, guess, lookFor };
