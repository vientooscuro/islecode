'use strict';
// The object library: what Interface Builder writes for a view dropped on a canvas that uses Autoresizing (fixed frame).
// Each template returns an element spec for xml.render, with fresh ids from `id()`.
const { rectAttrs, newId } = require('./format');

const common = (spec, id, frame) => [
	...spec,
	['fixedFrame', 'YES'],
	['translatesAutoresizingMaskIntoConstraints', 'NO'],
	['id', id],
];
const rect = frame => ({ name: 'rect', attrs: [['key', 'frame'], ...rectAttrs(frame)] });
const mask = () => ({ name: 'autoresizingMask', attrs: [['key', 'autoresizingMask'], ['flexibleMaxX', 'YES'], ['flexibleMaxY', 'YES']] });
const SIZES = { view: [100, 100], label: [42, 21], button: [46, 30], imageView: [100, 100], textField: [97, 34], textView: [200, 128], switch: [51, 31], slider: [118, 30], segmentedControl: [123, 32], stackView: [100, 100], scrollView: [200, 200], pageControl: [39, 37], progressView: [150, 4], activityIndicatorView: [20, 20] };

const TEMPLATES = {
	view: id => ({ name: 'view', attrs: common([['contentMode', 'scaleToFill']], id), kids: [rect(frameOf('view')), mask()] }),
	label: id => ({ name: 'label', attrs: common([['opaque', 'NO'], ['userInteractionEnabled', 'NO'], ['contentMode', 'left'], ['horizontalHuggingPriority', '251'], ['verticalHuggingPriority', '251'], ['text', 'Label'], ['textAlignment', 'natural'], ['lineBreakMode', 'tailTruncation'], ['baselineAdjustment', 'alignBaselines'], ['adjustsFontSizeToFit', 'NO']], id), kids: [rect(frameOf('label')), mask(), { name: 'fontDescription', attrs: [['key', 'fontDescription'], ['type', 'system'], ['pointSize', '17']] }, { name: 'nil', attrs: [['key', 'textColor']] }, { name: 'nil', attrs: [['key', 'highlightedColor']] }] }),
	button: id => ({ name: 'button', attrs: common([['opaque', 'NO'], ['contentMode', 'scaleToFill'], ['contentHorizontalAlignment', 'center'], ['contentVerticalAlignment', 'center'], ['buttonType', 'system'], ['lineBreakMode', 'middleTruncation']], id), kids: [rect(frameOf('button')), mask(), { name: 'state', attrs: [['key', 'normal'], ['title', 'Button']] }] }),
	imageView: id => ({ name: 'imageView', attrs: common([['clipsSubviews', 'YES'], ['userInteractionEnabled', 'NO'], ['contentMode', 'scaleAspectFit'], ['horizontalHuggingPriority', '251'], ['verticalHuggingPriority', '251']], id), kids: [rect(frameOf('imageView')), mask()] }),
	textField: id => ({ name: 'textField', attrs: common([['opaque', 'NO'], ['contentMode', 'scaleToFill'], ['contentHorizontalAlignment', 'left'], ['contentVerticalAlignment', 'center'], ['borderStyle', 'roundedRect'], ['textAlignment', 'natural'], ['minimumFontSize', '17']], id), kids: [rect(frameOf('textField')), mask(), { name: 'fontDescription', attrs: [['key', 'fontDescription'], ['type', 'system'], ['pointSize', '14']] }, { name: 'textInputTraits', attrs: [['key', 'textInputTraits']] }] }),
	textView: id => ({ name: 'textView', attrs: common([['clipsSubviews', 'YES'], ['multipleTouchEnabled', 'YES'], ['contentMode', 'scaleToFill'], ['textAlignment', 'natural']], id), kids: [rect(frameOf('textView')), mask(), { name: 'string', attrs: [['key', 'text']], text: 'Lorem ipsum' }, { name: 'fontDescription', attrs: [['key', 'fontDescription'], ['type', 'system'], ['pointSize', '14']] }, { name: 'textInputTraits', attrs: [['key', 'textInputTraits'], ['autocapitalizationType', 'sentences']] }] }),
	switch: id => ({ name: 'switch', attrs: common([['opaque', 'NO'], ['contentMode', 'scaleToFill'], ['horizontalHuggingPriority', '750'], ['verticalHuggingPriority', '750'], ['contentHorizontalAlignment', 'center'], ['contentVerticalAlignment', 'center'], ['on', 'YES']], id), kids: [rect(frameOf('switch'))] }),
	slider: id => ({ name: 'slider', attrs: common([['opaque', 'NO'], ['contentMode', 'scaleToFill'], ['contentHorizontalAlignment', 'center'], ['contentVerticalAlignment', 'center'], ['value', '0.5'], ['minValue', '0.0'], ['maxValue', '1']], id), kids: [rect(frameOf('slider'))] }),
	segmentedControl: id => ({ name: 'segmentedControl', attrs: common([['opaque', 'NO'], ['contentMode', 'scaleToFill'], ['contentHorizontalAlignment', 'left'], ['contentVerticalAlignment', 'top'], ['segmentControlStyle', 'plain'], ['selectedSegmentIndex', '0']], id), kids: [rect(frameOf('segmentedControl')), { name: 'segments', kids: [{ name: 'segment', attrs: [['title', 'First']] }, { name: 'segment', attrs: [['title', 'Second']] }] }] }),
	stackView: id => ({ name: 'stackView', attrs: common([['opaque', 'NO'], ['contentMode', 'scaleToFill'], ['axis', 'vertical']], id), kids: [rect(frameOf('stackView')), mask()] }),
	scrollView: id => ({ name: 'scrollView', attrs: common([['clipsSubviews', 'YES'], ['multipleTouchEnabled', 'YES'], ['contentMode', 'scaleToFill']], id), kids: [rect(frameOf('scrollView')), mask()] }),
	pageControl: id => ({ name: 'pageControl', attrs: common([['opaque', 'NO'], ['contentMode', 'scaleToFill'], ['contentHorizontalAlignment', 'center'], ['contentVerticalAlignment', 'center'], ['numberOfPages', '3']], id), kids: [rect(frameOf('pageControl'))] }),
	progressView: id => ({ name: 'progressView', attrs: common([['opaque', 'NO'], ['contentMode', 'scaleToFill'], ['progress', '0.5']], id), kids: [rect(frameOf('progressView'))] }),
	activityIndicatorView: id => ({ name: 'activityIndicatorView', attrs: common([['opaque', 'NO'], ['contentMode', 'scaleToFill'], ['animating', 'YES'], ['style', 'medium']], id), kids: [rect(frameOf('activityIndicatorView'))] }),
};

function frameOf(kind, at) {
	const [width, height] = SIZES[kind];
	return { x: at?.x ?? 0, y: at?.y ?? 0, width, height };
}

Object.assign(SIZES, {
	stepper: [94, 32], datePicker: [260, 44], pickerView: [320, 216], searchBar: [320, 56],
	tableView: [320, 220], collectionView: [320, 220], visualEffectView: [240, 128], containerView: [240, 180],
	mapView: [260, 180], wkWebView: [280, 200], sceneKitView: [260, 180],
	control: [120, 44], pasteControl: [112, 44], clLocationButton: [210, 44],
	colorWell: [32, 32], mtkView: [260, 180], glkView: [260, 180], skView: [260, 180],
	arscnView: [260, 180], arskView: [260, 180], arView: [260, 180], roomCaptureView: [260, 180],
	navigationBar: [320, 44], toolbar: [320, 44], tabBar: [320, 49],
});

const VIEW_KINDS = Object.freeze(Object.keys(SIZES));
const GESTURE_KINDS = Object.freeze(['tapGestureRecognizer', 'swipeGestureRecognizer', 'panGestureRecognizer', 'screenEdgePanGestureRecognizer', 'pinchGestureRecognizer', 'rotationGestureRecognizer', 'pongPressGestureRecognizer', 'gestureRecognizer']);
const KINDS = Object.freeze([...VIEW_KINDS, 'tableViewCell', 'tableViewSection', 'collectionViewCell', 'collectionViewFullScreenCell', 'refreshControl', 'navigationItem', 'barButtonItemGroup', 'barButtonItem', 'tabBarItem', 'menu', 'command', 'commandAlternate', 'keyCommand', ...GESTURE_KINDS]);

const origin = (width, height) => rect({ x: 0, y: 0, width, height });
const emptyMask = () => ({ name: 'autoresizingMask', attrs: [['key', 'autoresizingMask']] });
const titleItem = (name, title, id) => ({ name, attrs: [['title', title], ['id', id]] });
const size = (key, width, height) => ({ name: 'size', attrs: [['key', key], ['width', String(width)], ['height', String(height)]] });

function cellSpec(kind, id, nextId, reuseIdentifier, tableWidth) {
	const table = kind === 'tableViewCell';
	const width = table ? tableWidth : 80;
	const height = table ? 44 : 80;
	const attributes = [['clipsSubviews', 'YES'], ['contentMode', 'scaleToFill']];
	const content = [['key', 'contentView'], ['opaque', 'NO'], ['clipsSubviews', 'YES'], ['multipleTouchEnabled', 'YES'], ['contentMode', 'center']];
	if (table) {
		attributes.push(['preservesSuperviewLayoutMargins', 'YES'], ['selectionStyle', 'default'], ['indentationWidth', '10']);
		content.push(['preservesSuperviewLayoutMargins', 'YES'], ['tableViewCell', id], ['id', nextId()]);
	}
	return {
		name: kind, attrs: [...attributes, ['reuseIdentifier', reuseIdentifier], ['id', id]],
		kids: [origin(width, height), emptyMask(), {
			name: table ? 'tableViewCellContentView' : 'view', attrs: content, kids: [origin(width, height), emptyMask()],
		}],
	};
}

function listParts(kind, nextId, width, prototypes) {
	const table = kind === 'tableView';
	const attrs = [['clipsSubviews', 'YES'], ['contentMode', 'scaleToFill'], ['alwaysBounceVertical', 'YES'], ['dataMode', 'prototypes']];
	const kids = [];
	if (table) {
		attrs.push(['style', 'plain'], ['separatorStyle', 'default'], ['rowHeight', '44']);
	} else {
		kids.push({
			name: 'collectionViewFlowLayout', attrs: [['key', 'collectionViewLayout'], ['minimumLineSpacing', '10'], ['minimumInteritemSpacing', '10'], ['id', nextId()]],
			kids: [size('itemSize', 80, 80), size('headerReferenceSize', 0, 0), size('footerReferenceSize', 0, 0),
				{ name: 'inset', attrs: [['key', 'sectionInset'], ['minX', '0.0'], ['minY', '0.0'], ['maxX', '0.0'], ['maxY', '0.0']] }],
		});
	}
	if (prototypes) {
		const cell = cellSpec(table ? 'tableViewCell' : 'collectionViewCell', nextId(), nextId, table ? 'Cell' : 'Item', width);
		kids.push({ name: table ? 'prototypes' : 'cells', kids: [cell] });
	}
	return { attrs, kids };
}

function extendedView(kind, id, frame, nextId, options) {
	const attrs = [['contentMode', 'scaleToFill']];
	const kids = [rect(frame), mask()];
	const items = (...entries) => kids.push({ name: 'items', kids: entries });
	switch (kind) {
		case 'tableView':
		case 'collectionView': {
			const parts = listParts(kind, nextId, frame.width, options.prototypes);
			return { name: kind, attrs: common(parts.attrs, id), kids: [...kids, ...parts.kids] };
		}
		case 'datePicker':
			attrs.push(['datePickerMode', 'dateAndTime'], ['style', 'compact']);
			break;
		case 'searchBar':
			attrs.push(['placeholder', 'Search']);
			kids.push({ name: 'textInputTraits', attrs: [['key', 'textInputTraits']] });
			break;
		case 'navigationBar':
			items(titleItem('navigationItem', 'Title', nextId()));
			break;
		case 'toolbar':
			items(titleItem('barButtonItem', 'Item', nextId()), { name: 'barButtonItem', attrs: [['systemItem', 'flexibleSpace'], ['id', nextId()]] }, { name: 'barButtonItem', attrs: [['systemItem', 'done'], ['id', nextId()]] });
			break;
		case 'tabBar':
			items(titleItem('tabBarItem', 'First', nextId()), titleItem('tabBarItem', 'Second', nextId()));
			break;
		case 'visualEffectView':
			kids.push({ name: 'view', attrs: [['key', 'contentView'], ['contentMode', 'scaleToFill'], ['id', nextId()]], kids: [origin(frame.width, frame.height)] }, { name: 'blurEffect', attrs: [['style', 'regular']] });
			break;
		case 'containerView':
			if (!options.destination) throw new Error('A container view needs an embedded scene.');
			kids.push({ name: 'connections', kids: [{ name: 'segue', attrs: [['destination', options.destination], ['kind', 'embed'], ['id', nextId()]] }] });
			break;
		case 'mapView':
			attrs.push(['mapType', 'standard']);
			if (options.platform === 'tvos') attrs.push(['rotateEnabled', 'NO'], ['pitchEnabled', 'NO']);
			break;
		case 'control':
		case 'colorWell':
		case 'pasteControl':
		case 'clLocationButton':
			attrs.push(['contentHorizontalAlignment', 'center'], ['contentVerticalAlignment', 'center']);
			if (kind === 'clLocationButton') attrs.push(['icon', 'arrowFilled'], ['label', 'currentLocation']);
			break;
		case 'mtkView':
			attrs.push(['colorPixelFormat', 'BGRA8Unorm'], ['depthStencilPixelFormat', 'Depth32Float']);
			break;
		case 'wkWebView':
			kids.push({ name: 'wkWebViewConfiguration', attrs: [['key', 'configuration']], kids: [{ name: 'wkPreferences', attrs: [['key', 'preferences']] }] });
			break;
	}
	return { name: kind, attrs: common(attrs, id), kids };
}

/** A template with its frame placed at `at` (x, y in the parent). */
function make(kind, id, at, nextId, options = {}) {
	if (!VIEW_KINDS.includes(kind)) throw new Error('Unknown view.');
	if (!nextId) {
		const used = new Set([id]);
		nextId = () => newId(used);
	}
	if (!Object.hasOwn(TEMPLATES, kind)) return extendedView(kind, id, frameOf(kind, at), nextId, options);
	const spec = TEMPLATES[kind](id);
	if (kind === 'textView' && options.platform === 'tvos') spec.attrs.unshift(['editable', 'NO']);
	const frame = spec.kids.find(kid => kid.name === 'rect');
	frame.attrs = [['key', 'frame'], ...rectAttrs(frameOf(kind, at))];
	return spec;
}

module.exports = { KINDS, VIEW_KINDS, GESTURE_KINDS, make, SIZES, cellSpec, listParts, titleItem };
