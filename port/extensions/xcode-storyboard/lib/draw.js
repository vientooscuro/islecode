'use strict';
// What the canvas needs to draw a view as Interface Builder would show it: the text, font, colors, images and the few
// attributes that change the picture. Small plain objects; the page turns them into HTML (webview/canvas.js).
const xml = require('./xml');
const { readColor, readFont } = require('./props');

const { attr, child } = xml;
const yes = (el, name, fallback) => (attr(el, name) === undefined ? fallback : attr(el, name) === 'YES');
const keyed = (el, key) => el.kids.find(kid => kid.t === 'e' && attr(kid, 'key') === key);
const color = (el, key) => {
	const found = keyed(el, key);
	return found ? readColor(found) : undefined;
};
const keep = value => (value && value.kind !== 'default' ? value : undefined);
const num = (el, name) => (attr(el, name) === undefined ? undefined : Number(attr(el, name)));

function runtimeValue(el, keyPath) {
	const holder = child(el, 'userDefinedRuntimeAttributes');
	const found = holder && xml.childrenNamed(holder, 'userDefinedRuntimeAttribute').find(item => attr(item, 'keyPath') === keyPath);
	return found ? attr(found, 'value') : undefined;
}

function fontOf(el) {
	const font = readFont(keyed(el, 'fontDescription'));
	return font.kind === 'default' ? undefined : font;
}

/** The label of a state of a button: `<state key="normal" title=...>` or the configuration's. */
function buttonParts(el) {
	const normal = el.kids.find(kid => kid.t === 'e' && kid.name === 'state' && attr(kid, 'key') === 'normal');
	const configuration = el.kids.find(kid => kid.t === 'e' && kid.name === 'buttonConfiguration');
	const source = configuration && (attr(configuration, 'image') || child(configuration, 'imageReference')) ? configuration : normal;
	const image = source && child(source, 'imageReference');
	const background = configuration && keyed(configuration, 'background');
	return {
		title: (configuration && attr(configuration, 'title')) ?? (normal && attr(normal, 'title')),
		titleColor: (configuration && keep(color(configuration, 'baseForegroundColor'))) ?? (normal && keep(color(normal, 'titleColor'))),
		subtitle: configuration && attr(configuration, 'subtitle'),
		titleFont: configuration && keep(readFont(keyed(configuration, 'titleFontDescription'))),
		subtitleFont: configuration && keep(readFont(keyed(configuration, 'subtitleFontDescription'))),
		titlePadding: configuration && num(configuration, 'titlePadding'),
		imagePadding: configuration && num(configuration, 'imagePadding'),
		titleAlign: configuration && attr(configuration, 'titleAlignment'),
		fill: (background && keep(color(background, 'backgroundColor'))) ?? (configuration && keep(color(configuration, 'baseBackgroundColor'))),
		stroke: background && keep(color(background, 'strokeColor')),
		strokeWidth: background && num(background, 'strokeWidth'),
		radius: background && num(background, 'cornerRadius'),
		style: configuration && attr(configuration, 'style'),
		corner: configuration && attr(configuration, 'cornerStyle'),
		image: (source && attr(source, 'image')) ?? (image && attr(image, 'image')),
		symbol: Boolean(image && attr(image, 'catalog') === 'system'),
	};
}

function segments(el) {
	const holder = child(el, 'segments');
	return holder ? xml.childrenNamed(holder, 'segment').map(segment => attr(segment, 'title') ?? '') : [];
}

/** Draw properties of a view element; the tag decides which are present. */
function drawOf(entry) {
	const el = entry.el;
	const d = {};
	const set = (name, value) => {
		if (value !== undefined) {
			d[name] = value;
		}
	};
	set('bg', keep(color(el, 'backgroundColor')));
	set('tint', keep(color(el, 'tintColor')));
	set('alpha', num(el, 'alpha'));
	if (attr(el, 'hidden') === 'YES') {
		d.hidden = true;
	}
	if (attr(el, 'clipsSubviews') === 'YES') {
		d.clip = true;
	}
	set('radius', runtimeValue(el, 'layer.cornerRadius') === undefined ? undefined : Number(runtimeValue(el, 'layer.cornerRadius')));
	switch (entry.tag) {
		case 'label':
			set('text', attr(el, 'text') ?? '');
			set('font', fontOf(el));
			set('color', keep(color(el, 'textColor')));
			set('align', attr(el, 'textAlignment'));
			set('lines', num(el, 'numberOfLines'));
			break;
		case 'textField':
			set('text', attr(el, 'text'));
			set('placeholder', attr(el, 'placeholder'));
			set('font', fontOf(el));
			set('color', keep(color(el, 'textColor')));
			set('align', attr(el, 'textAlignment'));
			set('border', attr(el, 'borderStyle') ?? 'none');
			break;
		case 'textView': {
			const text = el.kids.find(kid => kid.t === 'e' && kid.name === 'string' && attr(kid, 'key') === 'text');
			set('text', text && !text.self ? xml.decode(entry.source.slice(text.oe, text.cs)) : attr(el, 'text'));
			set('font', fontOf(el));
			set('color', keep(color(el, 'textColor')));
			break;
		}
		case 'button': {
			const parts = buttonParts(el);
			set('text', parts.title);
			set('color', parts.titleColor);
			set('font', parts.titleFont ?? fontOf(el));
			for (const key of ['subtitle', 'subtitleFont', 'titlePadding', 'imagePadding', 'titleAlign', 'fill', 'stroke', 'strokeWidth', 'radius']) set(key, parts[key]);
			set('style', parts.style);
			set('corner', parts.corner);
			set('image', parts.image);
			set('symbol', parts.symbol || undefined);
			break;
		}
		case 'imageView':
			set('image', attr(el, 'image') ?? (child(el, 'imageReference') && attr(child(el, 'imageReference'), 'image')));
			set('symbol', attr(el, 'catalog') === 'system' || (child(el, 'imageReference') && attr(child(el, 'imageReference'), 'catalog') === 'system') || undefined);
			set('mode', attr(el, 'contentMode'));
			break;
		case 'switch':
			d.on = yes(el, 'on', false);
			break;
		case 'slider':
			set('value', num(el, 'value'));
			set('min', num(el, 'minValue'));
			set('max', num(el, 'maxValue'));
			break;
		case 'progressView':
			set('value', num(el, 'progress'));
			break;
		case 'segmentedControl':
			d.segments = segments(el);
			set('selected', num(el, 'selectedSegmentIndex') ?? -1);
			break;
		case 'pageControl':
			set('pages', num(el, 'numberOfPages'));
			set('page', num(el, 'currentPage'));
			break;
		case 'stackView':
			set('axis', attr(el, 'axis'));
			set('spacing', num(el, 'spacing'));
			set('distribution', attr(el, 'distribution'));
			set('alignment', attr(el, 'alignment'));
			break;
		case 'tableView':
			set('style', attr(el, 'style'));
			set('rowHeight', num(el, 'rowHeight'));
			set('separator', attr(el, 'separatorStyle'));
			break;
		case 'tableViewSection':
			set('header', attr(el, 'headerTitle'));
			set('footer', attr(el, 'footerTitle'));
			break;
		case 'tableViewCell':
			set('rowHeight', num(el, 'rowHeight'));
			set('accessory', attr(el, 'accessoryType'));
			d.cell = true;
			break;
		case 'navigationBar':
		case 'tabBar':
		case 'toolbar':
		case 'searchBar':
			d.bar = entry.tag;
			break;
		default:
	}
	const mask = child(el, 'autoresizingMask');
	if (mask) {
		d.ar = ['flexibleMinX', 'widthSizable', 'flexibleMaxX', 'flexibleMinY', 'heightSizable', 'flexibleMaxY'].map(name => (attr(mask, name) === 'YES' ? 1 : 0)).join('');
	}
	const margins = keyed(el, 'directionalLayoutMargins');
	if (margins) d.margins = { left: num(margins, 'leading'), right: num(margins, 'trailing'), top: num(margins, 'top'), bottom: num(margins, 'bottom') };
	if (attr(el, 'fixedFrame') !== 'YES' && attr(el, 'translatesAutoresizingMaskIntoConstraints') === 'NO') {
		d.al = 1;
	}
	return d;
}

module.exports = { drawOf };
