'use strict';
// What the canvas needs to draw a view as Interface Builder would show it: the text, font, colors, images and the few
// attributes that change the picture. Small plain objects; the page turns them into HTML (webview/canvas.js).
const xml = require('./xml');
const { mapSettings } = require('./mapkit');
const { listContentOf } = require('./cell-fields');
const { autoshrinkMode } = require('./text-sizing');
const { symbolStyle } = require('./preferred-symbol');
const { readColor, readFont, imageValue, textValue, textRuns } = require('./props');

const { attr, child } = xml;
const yes = (el, name, fallback) => (attr(el, name) === undefined ? fallback : attr(el, name) === 'YES');
const keyed = (el, key) => el.kids.find(kid => kid.t === 'e' && attr(kid, 'key') === key);
const color = (el, key) => {
	const found = keyed(el, key);
	return found ? readColor(found) : undefined;
};
const keep = value => (value && value.kind !== 'default' ? value : undefined);
const num = (el, name) => (attr(el, name) === undefined ? undefined : Number(attr(el, name)));
const sizeOf = (el, key) => {
	const value = keyed(el, key);
	if (value?.name === 'size') return [num(value, 'width'), num(value, 'height')];
};
const positiveSize = size => size?.every(n => Number.isFinite(n) && n > 0) ? size : undefined;

function runtimeValue(el, keyPath) {
	const holder = child(el, 'userDefinedRuntimeAttributes');
	const found = holder && xml.childrenNamed(holder, 'userDefinedRuntimeAttribute').find(item => attr(item, 'keyPath') === keyPath);
	if (!found) return;
	const value = keyed(found, 'value');
	return (value && attr(value, 'value')) ?? attr(found, 'value');
}

function barText(source, appearance, key) {
	const text = (appearance && keyed(appearance, key)) ?? keyed(source, key);
	if (!text) return;
	const offset = keyed(text, 'textShadowOffset');
	return {
		font: keep(readFont(keyed(text, 'fontDescription'))), color: keep(color(text, 'textColor')),
		shadow: keep(color(text, 'textShadowColor')), x: offset && num(offset, 'horizontal'), y: offset && num(offset, 'vertical'),
	};
}

function fontOf(el) {
	const font = readFont(keyed(el, 'fontDescription'));
	return font.kind === 'default' ? undefined : font;
}

// Prefer each field of a modern configuration, then the current control state, then Normal.
function buttonParts(el, source) {
	const state = !yes(el, 'enabled', true) ? 'disabled' : yes(el, 'highlighted') ? 'highlighted' : yes(el, 'selected') ? 'selected' : 'normal';
	const byState = key => el.kids.find(kid => kid.t === 'e' && kid.name === 'state' && attr(kid, 'key') === key);
	const configuration = child(el, 'buttonConfiguration');
	const states = [byState(state), state !== 'normal' && byState('normal')].filter(Boolean);
	const sources = [configuration, ...states].filter(Boolean);
	const title = sources.find(item => textValue(item, source, 'title') !== undefined);
	const background = configuration && keyed(configuration, 'background');
	return {
		title: textValue(title, source, 'title'),
		runs: textRuns(title, source, 'title'),
		titleColor: (configuration && keep(color(configuration, 'baseForegroundColor'))) ?? states.map(item => keep(color(item, 'titleColor'))).find(Boolean),
		subtitle: textValue(configuration, source, 'subtitle'),
		subtitleRuns: textRuns(configuration, source, 'subtitle'),
		imagePlacement: configuration && attr(configuration, 'imagePlacement'),
		backgroundImage: imageValue(background) ?? states.map(item => imageValue(item, 'backgroundImage')).find(Boolean),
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
		...sources.map(item => configuredImage(item)).find(Boolean),
	};
}

function configuredImage(el, key) {
	const image = imageValue(el, key);
	if (!image?.symbol) return image;
	const style = symbolStyle(el);
	if (style?.scale) image.symbolScale = style.scale;
	if (style?.size) image.symbolPointSize = style.size;
	if (style?.font) image.symbolFont = readFont(style.font);
	if (style?.weight) image.symbolWeight = style.weight;
	return image;
}

function segments(el) {
	const holder = child(el, 'segments');
	return holder ? xml.childrenNamed(holder, 'segment').map(segment => ({
		title: attr(segment, 'title') ?? '',
		...imageValue(segment),
		disabled: !yes(segment, 'enabled', true) || undefined,
		width: num(segment, 'width'),
	})) : [];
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
	if (!yes(el, 'enabled', true)) d.disabled = true;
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
		case 'textField':
		case 'textView':
			set('text', textValue(el, entry.source) ?? (entry.tag === 'label' ? '' : undefined));
			set('runs', textRuns(el, entry.source));
			set('font', fontOf(el));
			set('color', (yes(el, 'highlighted') ? keep(color(el, 'highlightedColor')) : undefined) ?? keep(color(el, 'textColor')));
			set('align', d.runs?.[0]?.alignment ?? attr(el, 'textAlignment'));
			set('lines', num(el, 'numberOfLines'));
			if (entry.tag === 'label') {
				const mode = autoshrinkMode(el);
				if (mode === 'minimumScale') set('minScale', num(el, 'minimumScaleFactor'));
				if (mode === 'minimumSize') set('minSize', num(el, 'minimumFontSize'));
			}
			if (entry.tag === 'textField') {
				set('placeholder', textValue(el, entry.source, 'placeholder'));
				set('placeholderRuns', textRuns(el, entry.source, 'placeholder'));
				set('border', attr(el, 'borderStyle') ?? 'none');
				set('secure', yes(child(el, 'textInputTraits') ?? el, 'secureTextEntry') || undefined);
				set('backgroundImage', (d.disabled ? imageValue(el, 'disabledBackground') : undefined) ?? imageValue(el, 'background'));
			}
			break;
		case 'button': {
			const parts = buttonParts(el, entry.source);
			set('text', parts.title);
			set('color', parts.titleColor);
			set('font', parts.titleFont ?? fontOf(el));
			for (const key of ['runs', 'subtitle', 'subtitleRuns', 'backgroundImage', 'imagePlacement', 'symbolScale', 'symbolWeight', 'symbolFont', 'symbolPointSize', 'subtitleFont', 'titlePadding', 'imagePadding', 'titleAlign', 'fill', 'stroke', 'strokeWidth', 'radius']) set(key, parts[key]);
			set('style', parts.style);
			set('corner', parts.corner);
			set('image', parts.image);
			set('symbol', parts.symbol || undefined);
			break;
		}
		case 'imageView': {
			const image = (yes(el, 'highlighted') ? configuredImage(el, 'highlightedImage') : undefined) ?? configuredImage(el);
			set('image', image?.image);
			set('symbol', image?.symbol || undefined);
			for (const key of ['symbolScale', 'symbolWeight', 'symbolFont', 'symbolPointSize']) set(key, image?.[key]);
			set('mode', attr(el, 'contentMode'));
			break;
		}
		case 'switch':
			d.on = yes(el, 'on', false);
			set('onTint', keep(color(el, 'onTintColor')));
			set('thumbTint', keep(color(el, 'thumbTintColor')));
			set('style', attr(el, 'preferredStyle'));
			set('text', attr(el, 'title'));
			break;
		case 'slider':
			set('value', num(el, 'value'));
			set('min', num(el, 'minValue'));
			set('max', num(el, 'maxValue'));
			set('trackTint', keep(color(el, 'maximumTrackTintColor')));
			set('progressTint', keep(color(el, 'minimumTrackTintColor')));
			set('thumbTint', keep(color(el, 'thumbTintColor')));
			set('minimumImage', imageValue(el, 'minimumValueImage'));
			set('maximumImage', imageValue(el, 'maximumValueImage'));
			break;
		case 'progressView':
			set('value', num(el, 'progress'));
			set('trackTint', keep(color(el, 'trackTintColor')));
			set('progressTint', keep(color(el, 'progressTintColor')));
			set('trackImage', imageValue(el, 'trackImage'));
			set('progressImage', imageValue(el, 'progressImage'));
			break;
		case 'segmentedControl':
			d.segments = segments(el);
			set('selectedTint', keep(color(el, 'selectedSegmentTintColor')));
			set('selected', num(el, 'selectedSegmentIndex') ?? -1);
			break;
		case 'pageControl':
			set('pages', num(el, 'numberOfPages'));
			set('page', num(el, 'currentPage'));
			set('activeTint', keep(color(el, 'currentPageIndicatorTintColor')));
			set('pageTint', keep(color(el, 'pageIndicatorTintColor')));
			if (d.pages === 1 && yes(el, 'hidesForSinglePage')) d.hidden = true;
			break;
		case 'stackView':
			set('axis', attr(el, 'axis'));
			set('spacing', num(el, 'spacing'));
			set('distribution', attr(el, 'distribution'));
			set('alignment', attr(el, 'alignment'));
			break;
		case 'collectionViewCell': {
			// A custom prototype size takes precedence over the type of its content view.
			const content = keyed(el, 'contentView');
			set('customSize', positiveSize(sizeOf(el, 'customSize')));
			d.automatic = !d.customSize && content?.name === 'collectionViewCellContentView' && Boolean(attr(content, 'id'));
			break;
		}
		case 'collectionView': {
			const flow = keyed(el, 'collectionViewLayout');
			if (flow?.name === 'collectionViewFullScreenLayout') {
				const mask = keyed(flow, 'maskInset');
				d.fullScreen = {
					radius: num(flow, 'cornerRadius'), spacing: num(flow, 'interitemSpacing'),
					inset: mask && ['left', 'top', 'right', 'bottom'].map(side => num(mask, side) ?? 0),
				};
				break;
			}
			if (flow?.name !== 'collectionViewFlowLayout') break;
			const estimate = sizeOf(flow, 'estimatedItemSize');
			const inset = keyed(flow, 'sectionInset');
			d.flow = {
				horizontal: attr(flow, 'scrollDirection') === 'horizontal',
				reference: attr(flow, 'sectionInsetReference'),
				spacing: num(flow, 'minimumInteritemSpacing'), line: num(flow, 'minimumLineSpacing'),
				item: sizeOf(flow, 'itemSize'), header: sizeOf(flow, 'headerReferenceSize'), footer: sizeOf(flow, 'footerReferenceSize'),
				estimated: positiveSize(estimate), automatic: estimate?.[0] === -1 && estimate[1] === -1,
				inset: inset && ['minX', 'minY', 'maxX', 'maxY'].map(axis => num(inset, axis) ?? 0),
			};
			break;
		}
		case 'refreshControl':
			set('text', textValue(el, entry.source, 'title'));
			set('runs', textRuns(el, entry.source, 'title'));
			break;
		case 'tableView':
			set('style', attr(el, 'style'));
			set('rowHeight', num(el, 'rowHeight'));
			set('separator', attr(el, 'separatorStyle'));
			if (!yes(el, 'contentViewInsetsToSafeArea', true)) d.edgeToEdge = true;
			break;
		case 'tableViewSection':
			set('header', attr(el, 'headerTitle'));
			set('footer', attr(el, 'footerTitle'));
			break;
		case 'tableViewCell':
			set('rowHeight', num(el, 'rowHeight'));
			set('accessory', attr(el, 'accessoryType'));
			set('content', listContentOf(el, entry.source));
			d.cell = true;
			break;
		case 'mapView':
		case 'lookAroundViewController':
			set('map', mapSettings(el, entry.source));
			if (entry.tag === 'lookAroundViewController') {
				d.navigation = yes(el, 'navigationEnabled', false);
				d.labels = yes(el, 'showsRoadLabels', false);
			} else {
				d.location = yes(el, 'showsUserLocation', false);
				d.points = yes(el, 'showsPointsOfInterest', true);
				d.tracking = yes(el, 'showsUserTrackingButton', false);
				d.pitch = attr(el, 'pitchButtonVisibility') === 'visible';
			}
			break;
		case 'colorWell':
			set('color', keep(color(el, 'selectedColor')));
			break;
		case 'mtkView':
			set('clear', keep(color(el, 'clearColor')));
			break;
		case 'clLocationButton':
			set('icon', attr(el, 'icon'));
			set('label', attr(el, 'label'));
			set('fontSize', num(el, 'fontSize'));
			set('cornerRadius', num(el, 'cornerRadius'));
			break;
		case 'pasteControl':
			set('displayMode', attr(el, 'displayMode'));
			set('cornerStyle', attr(el, 'cornerStyle'));
			set('cornerRadius', num(el, 'cornerRadius'));
			set('baseColor', keep(color(el, 'baseForegroundColor')));
			set('baseBackground', keep(color(el, 'baseBackgroundColor')));
			break;
		case 'arscnView':
		case 'arskView':
		case 'sceneKitView':
		case 'skView':
			set('scene', attr(el, 'sceneName'));
			break;
		case 'activityIndicatorView':
			d.animating = yes(el, 'animating', false);
			set('style', attr(el, 'style'));
			set('color', keep(color(el, 'color')));
			if (!d.animating && yes(el, 'hidesWhenStopped')) d.hidden = true;
			break;
		case 'stepper':
			set('value', num(el, 'value'));
			set('min', num(el, 'minimumValue'));
			set('max', num(el, 'maximumValue'));
			set('wraps', yes(el, 'wraps', false));
			break;
		case 'visualEffectView':
			set('blur', attr(child(el, 'blurEffect') ?? el, 'style'));
			break;
		case 'datePicker': {
			const date = keyed(el, 'date'), locale = keyed(el, 'locale');
			if (date && !yes(el, 'useCurrentDate', false)) set('seconds', num(date, 'timeIntervalSinceReferenceDate'));
			if (locale) set('locale', attr(locale, 'localeIdentifier'));
			set('mode', attr(el, 'datePickerMode'));
			set('style', attr(el, 'style'));
			set('duration', num(el, 'countDownDuration'));
			set('interval', num(el, 'minuteInterval'));
			break;
		}
		case 'barButtonItem':
		case 'tabBarItem':
		case 'navigationItem': {
			const offset = keyed(el, 'titlePositionAdjustment');
			if (offset) d.titleOffset = [num(offset, 'horizontal') ?? 0, num(offset, 'vertical') ?? 0];
			for (const key of ['imageInsets', 'landscapeImageInsets']) {
				const inset = keyed(el, key);
				if (inset) d[key] = ['minX', 'minY', 'maxX', 'maxY'].map(axis => num(inset, axis) ?? 0);
			}
			set('landscapeImage', imageValue(el, 'landscapeImage'));
			set('text', attr(el, 'title'));
			set('placement', attr(el, 'key') ?? (el.parent?.name.endsWith('BarButtonItems') ? el.parent.name : undefined));
			set('prompt', attr(el, 'prompt'));
			set('largeMode', attr(el, 'largeTitleDisplayMode'));
			set('systemItem', attr(el, 'systemItem'));
			set('style', attr(el, 'style'));
			set('badge', attr(el, 'badgeValue'));
			set('badgeColor', keep(color(el, 'badgeColor')));
			set('width', num(el, 'width'));
			set('selectedImage', imageValue(el, 'selectedImage'));
			Object.assign(d, imageValue(el));
			break;
		}
		case 'navigationBar':
		case 'tabBar':
		case 'toolbar':
		case 'searchBar': {
			d.bar = entry.tag;
			const appearance = keyed(el, 'standardAppearance');
			if (entry.tag === 'navigationBar') {
				set('large', yes(el, 'largeTitles', false));
				set('titleStyle', barText(el, appearance, 'titleTextAttributes'));
				set('largeStyle', barText(el, appearance, 'largeTitleTextAttributes'));
			}
			set('fill', (appearance && keep(color(appearance, 'backgroundColor'))) ?? keep(color(el, 'barTintColor')));
			set('barStyle', attr(el, 'barStyle'));
			set('translucent', yes(el, 'translucent', true));
			if (entry.tag === 'searchBar') {
				set('text', attr(el, 'text'));
				set('placeholder', attr(el, 'placeholder'));
				set('prompt', attr(el, 'prompt'));
				set('cancel', yes(el, 'showsCancelButton', false));
				set('bookmark', yes(el, 'showsBookmarkButton', false));
				set('style', attr(el, 'searchBarStyle'));
				set('backgroundImage', imageValue(el, 'backgroundImage'));
				const scopes = child(el, 'scopeButtonTitles');
				if (scopes && yes(el, 'showsScopeBar')) {
					d.scopes = xml.childrenNamed(scopes, 'string').map(s => xml.textOf({ text: entry.source }, s));
					set('selected', num(el, 'selectedScopeButtonIndex'));
				}
			}
			break;
		}
		default:
	}
	const mask = child(el, 'autoresizingMask');
	if (mask) {
		d.ar = ['flexibleMinX', 'widthSizable', 'flexibleMaxX', 'flexibleMinY', 'heightSizable', 'flexibleMaxY'].map(name => (attr(mask, name) === 'YES' ? 1 : 0)).join('');
	}
	for (const [key, axis] of [['horizontal', 'Width'], ['vertical', 'Height']]) {
		const length = num(el, 'placeholderIntrinsic' + axis);
		if (Number.isFinite(length) && length >= 0) {
			d.intrinsic ??= {};
			d.intrinsic[key] = { length, hugging: num(el, key + 'HuggingPriority') ?? 250, resistance: num(el, key + 'CompressionResistancePriority') ?? 750 };
		}
	}
	const margins = keyed(el, 'directionalLayoutMargins') ?? keyed(el, 'layoutMargins');
	if (margins) d.margins = margins.name === 'inset'
		? { left: num(margins, 'minX'), right: num(margins, 'maxX'), top: num(margins, 'minY'), bottom: num(margins, 'maxY') }
		: { left: num(margins, 'leading') ?? num(margins, 'left'), right: num(margins, 'trailing') ?? num(margins, 'right'), top: num(margins, 'top'), bottom: num(margins, 'bottom') };
	if (attr(el, 'fixedFrame') !== 'YES' && attr(el, 'translatesAutoresizingMaskIntoConstraints') === 'NO') {
		d.al = 1;
	}
	return d;
}

module.exports = { drawOf };
