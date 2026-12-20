'use strict';
// What the inspector can show and edit: per element tag, a list of fields that name where each value lives in the
// document. A field is the only way a webview message reaches an attribute: the page sends a field id, never an
// attribute name, and the value is checked against the field's type (props.js).
//   attr: an XML attribute of the element             color / font: a child element with that key
//   state: a `<state key=...>` of a button            text: a child `<string key=...>`
//   under: the attribute lives on a child element with that key (textInputTraits, accessibility, ...)
//   path: nested [element, key] pairs for containers that share keys but have class-specific tags

const { mediaPath, detectorPath } = require('./webkit');
const { SIZE_MODE } = require('./view-metrics');
const { CONTENT_TYPES } = require('./text-input');
const { MODIFIERS } = require('./command-alternates');
const E = (...values) => values;
const f = (id, label, type, extra = {}) => ({ id, label, type, ...extra });
const bool = (id, label, extra) => f(id, label, 'bool', { attr: id, ...extra });
const str = (id, label, extra) => f(id, label, 'string', { attr: id, ...extra });
const num = (id, label, extra) => f(id, label, 'number', { attr: id, ...extra });
const int = (id, label, extra) => f(id, label, 'int', { attr: id, ...extra });
const choice = (id, label, values, extra) => f(id, label, 'enum', { attr: id, values, ...extra });
const color = (id, label, key = id, extra) => f(id, label, 'color', { key, ...extra });

const CONTENT_MODES = E('scaleToFill', 'scaleAspectFit', 'scaleAspectFill', 'redraw', 'center', 'top', 'bottom', 'left', 'right', 'topLeft', 'topRight', 'bottomLeft', 'bottomRight');
const ALIGNMENTS = E('left', 'center', 'right', 'justified', 'natural');
const CELL_STYLES = E('IBUITableViewCellStyleDefault', 'IBUITableViewCellStyleValue1', 'IBUITableViewCellStyleValue2', 'IBUITableViewCellStyleSubtitle');
const BREAKS = E('wordWrap', 'characterWrap', 'clip', 'headTruncation', 'tailTruncation', 'middleTruncation');
const sizingRule = choice('sizingRule', 'Sizing Rule', E('typographic', 'oversize'), { def: 'typographic', omitDefault: true, required: true });
const LINE_BREAK_STRATEGIES = {
	standard: null, none: [], pushOut: ['pushOut'], hangulWordPriority: ['hangulWordPriority'],
	hangulWordPriorityAndPushOut: ['pushOut', 'hangulWordPriority'],
};
const HALIGN = E('center', 'left', 'right', 'fill', 'leading', 'trailing');
const VALIGN = E('center', 'top', 'bottom', 'fill');
const KEYBOARDS = E('default', 'asciiCapable', 'numbersAndPunctuation', 'URL', 'numberPad', 'phonePad', 'namePhonePad', 'emailAddress', 'decimalPad', 'twitter', 'webSearch', 'asciiCapableNumberPad');
const inputOption = (id, label, values, labels) => choice(id, label, values, { def: values[0], required: true, omitDefault: true, labels });
const TRAITS = [
	inputOption('textContentType', 'Content Type', Object.keys(CONTENT_TYPES), CONTENT_TYPES),
	f('passwordRules', 'Password Rules', 'string', { key: 'passwordRules' }),
	inputOption('keyboardType', 'Keyboard', KEYBOARDS, { asciiCapable: 'ASCII Capable', asciiCapableNumberPad: 'ASCII Capable Number Pad' }),
	inputOption('keyboardAppearance', 'Appearance', E('default', 'dark', 'light')),
	inputOption('returnKeyType', 'Return Key', E('default', 'go', 'google', 'join', 'next', 'route', 'search', 'send', 'yahoo', 'done', 'emergencyCall', 'continue')),
	bool('enablesReturnKeyAutomatically', 'Auto-Enable Return Key'),
	inputOption('autocapitalizationType', 'Capitalization', E('none', 'words', 'sentences', 'allCharacters')),
	inputOption('autocorrectionType', 'Correction', E('default', 'no', 'yes')),
	inputOption('spellCheckingType', 'Spell Checking', E('default', 'no', 'yes')),
	inputOption('smartQuotesType', 'Smart Quotes', E('default', 'no', 'yes')),
	inputOption('smartDashesType', 'Smart Dashes', E('default', 'no', 'yes')),
	inputOption('smartInsertDeleteType', 'Smart Insert/Delete', E('default', 'no', 'yes')),
	bool('secureTextEntry', 'Secure Entry'),
].map(field => ({ ...field, under: 'textInputTraits' }));
const TEXT_INPUT = { section: 'Text Input Traits', inputTraits: true, fields: TRAITS };

const SCROLL = { section: 'Scroll View', fields: [
	bool('showsHorizontalScrollIndicator', 'Shows Horizontal Indicator'),
	bool('showsVerticalScrollIndicator', 'Shows Vertical Indicator'),
	choice('indicatorStyle', 'Indicator Style', E('default', 'black', 'white')),
	bool('bounces', 'Bounces'),
	bool('alwaysBounceVertical', 'Bounce Vertically'),
	bool('alwaysBounceHorizontal', 'Bounce Horizontally'),
	bool('pagingEnabled', 'Paging Enabled'),
	bool('scrollEnabled', 'Scrolling Enabled'),
	bool('directionalLockEnabled', 'Directional Lock'),
	bool('delaysContentTouches', 'Delays Content Touches', { def: true }),
	bool('canCancelContentTouches', 'Cancellable Content Touches', { def: true }),
	choice('keyboardDismissMode', 'Keyboard', E('none', 'onDrag', 'interactive'), { def: 'none' }),
	num('minimumZoomScale', 'Min Zoom', { min: 0, def: 1 }),
	num('maximumZoomScale', 'Max Zoom', { min: 0, def: 1 }),
	bool('bouncesZoom', 'Zoom Bounces', { def: true }),
	choice('contentInsetAdjustmentBehavior', 'Adjust Insets', E('automatic', 'scrollableAxes', 'never', 'always'), { def: 'automatic' }),
	f('contentInset', 'Content Insets', 'insets', { key: 'contentInset', tag: 'inset', manualLayout: true }),
	f('scrollIndicatorInsets', 'Indicator Insets', 'insets', { key: 'scrollIndicatorInsets', tag: 'inset' }),
] };

const VIEW = [
	{ section: 'Attributes', fields: [
		choice('contentMode', 'Content Mode', CONTENT_MODES, { def: 'scaleToFill' }),
		choice('semanticContentAttribute', 'Semantic', E('unspecified', 'playback', 'spatial', 'forceLeftToRight', 'forceRightToLeft'), { def: 'unspecified' }),
		int('tag', 'Tag', { def: 0 }),
		bool('userInteractionEnabled', 'User Interaction Enabled'),
		bool('multipleTouchEnabled', 'Multiple Touch'),
		num('alpha', 'Alpha', { min: 0, max: 1, step: 0.05, def: 1 }),
		color('backgroundColor', 'Background'),
		color('tintColor', 'Tint'),
		bool('opaque', 'Opaque'),
		bool('hidden', 'Hidden'),
		bool('clearsContextBeforeDrawing', 'Clears Graphics Context'),
		bool('clipsSubviews', 'Clip to Bounds'),
		bool('autoresizesSubviews', 'Autoresize Subviews'),
	] },
	{ section: 'Accessibility', fields: [
		choice('accessibilityElement', 'Accessibility Element', E('YES', 'NO'), {
			under: 'isElement', attr: 'value', labels: { YES: 'Enabled', NO: 'Disabled' },
		}),
		...Object.entries({
			button: 'Button', link: 'Link', image: 'Image', selected: 'Selected', playsSound: 'Plays Sound', keyboardKey: 'Keyboard Key',
			staticText: 'Static Text', summaryElement: 'Summary Element', updatesFrequently: 'Updates Frequently',
			searchField: 'Search Field', startsMediaSession: 'Starts Media Session', adjustable: 'Adjustable',
			allowsDirectInteraction: 'Allows Direct Interaction', causesPageTurn: 'Causes Page Turn', header: 'Header',
		}).map(([attr, label]) => bool('trait' + attr[0].toUpperCase() + attr.slice(1), label, { under: 'traits', attr })),
		bool('traitUserInteractionEnabled', 'User Interaction Enabled', { under: 'traits', attr: 'notEnabled' }),
	] },
];

const IDENTITY_VIEW = [
	str('customClass', 'Class'),
	str('customModule', 'Module'),
	choice('customModuleProvider', 'Module Provider', E('target', 'none'), { optionalEmpty: true }),
	str('userLabel', 'Label'),
	str('restorationIdentifier', 'Restoration ID'),
	f('accessibilityIdentifier', 'Accessibility Identifier', 'string', { under: 'accessibilityConfiguration', attr: 'identifier' }),
	f('accessibilityLabel', 'Accessibility Label', 'string', { under: 'accessibilityConfiguration', attr: 'label' }),
	f('accessibilityHint', 'Accessibility Hint', 'string', { under: 'accessibilityConfiguration', attr: 'hint' }),
];

const IDENTITY_CONTROLLER = [
	str('customClass', 'Class'),
	str('customModule', 'Module'),
	choice('customModuleProvider', 'Module Provider', E('target', 'none'), { optionalEmpty: true }),
	str('storyboardIdentifier', 'Storyboard ID'),
	str('restorationIdentifier', 'Restoration ID'),
	bool('useStoryboardIdentifierAsRestorationIdentifier', 'Use Storyboard ID as Restoration ID'),
	str('userLabel', 'Label'),
];

const font = f('font', 'Font', 'font', { key: 'fontDescription' });
const springLoaded = bool('springLoaded', 'Spring Loaded', { iosOnly: true });

const searchPosition = (id, label) => {
	const path = [['offsetWrapper', id + 'Adjustment']];
	return [
		f(id + 'Mode', label + ' Position', 'enum', { path, positionMode: true, values: E('default', 'custom') }),
		num(id + 'X', label + ' Offset X', { path, attr: 'horizontal', def: 0 }),
		num(id + 'Y', label + ' Offset Y', { path, attr: 'vertical', def: 0 }),
	];
};

const behavioralStyle = choice('preferredBehavioralStyle', 'Behavioral Style', E('automatic', 'pad', 'mac'), {
	def: 'automatic', iosOnly: true, required: true, omitDefault: true,
	labels: { automatic: 'Automatic', pad: 'Pad Style', mac: 'Mac Style' },
});
const CONTROL = [
	{ section: 'Control', fields: [
		bool('enabled', 'Enabled'),
		bool('selected', 'Selected'),
		bool('highlighted', 'Highlighted'),
		bool('showsMenuAsPrimaryAction', 'Shows Menu on Tap'),
		str('toolTip', 'Tooltip', { iosOnly: true, def: '' }),
		choice('contentHorizontalAlignment', 'Horizontal Alignment', HALIGN),
		choice('contentVerticalAlignment', 'Vertical Alignment', VALIGN),
	] },
];
const menuOption = (name, label) => bool(name, label, { path: [['menuOptions', 'menuOptions']] });
const commandAttribute = (name, label) => bool(name, label, { path: [['menuElementAttributes', 'attributes']] });

const buttonState = state => {
	const id = name => state === 'normal' ? name : state + name[0].toUpperCase() + name.slice(1);
	return {
		section: state[0].toUpperCase() + state.slice(1) + ' State',
		fields: [
			str(id('title'), 'Title', { state, attr: 'title' }),
			color(id('titleColor'), 'Title Color', 'titleColor', { state }),
			color(id('titleShadowColor'), 'Shadow Color', 'titleShadowColor', { state }),
			str(id('image'), 'Image', { state, attr: 'image' }),
			str(id('backgroundImage'), 'Background Image', { state, attr: 'backgroundImage' }),
		],
	};
};

const bar = [
	choice('barStyle', 'Bar Style', E('default', 'black')),
	bool('translucent', 'Translucent', { def: true }),
	color('barTintColor', 'Bar Tint'),
];

function barOffset(id, label, parent, key) {
	const path = [...parent, ['offsetWrapper', key]];
	return [
		f(id + 'Mode', label, 'enum', { path, required: true, positionMode: true, values: E('default', 'custom') }),
		num(id + 'X', label + ' X', { path, attr: 'horizontal', def: 0 }),
		num(id + 'Y', label + ' Y', { path, attr: 'vertical', def: 0 }),
	];
}

const customAppearance = (id, label, path) => f(id + 'Custom', label, 'bool', { path, customAppearance: true });

function barText(id, label, parent, key, custom = false) {
	const path = [...parent, ['textAttributes', key]];
	return [
		...(custom ? [customAppearance(id, 'Custom ' + label + ' Attributes', path)] : []),
		f(id + 'Font', label + ' Font', 'font', { path, key: 'fontDescription' }),
		color(id + 'Color', label + ' Color', 'textColor', { path }),
		color(id + 'ShadowColor', label + ' Shadow', 'textShadowColor', { path }),
		...barOffset(id + 'Shadow', label + ' Shadow Offset', path, 'textShadowOffset'),
	];
}

const titleAttributes = (prefix = '', parent = []) => [
	...barText(prefix ? prefix + 'Title' : 'title', 'Title', parent, 'titleTextAttributes', Boolean(prefix)),
	...barText(prefix ? prefix + 'LargeTitle' : 'largeTitle', 'Large Title', parent, 'largeTitleTextAttributes', Boolean(prefix)),
];

const MODE_KEYS = {
	Standard: 'standardAppearance', 'Scroll Edge': 'scrollEdgeAppearance',
	Compact: 'compactAppearance', 'Compact Scroll Edge': 'compactScrollEdgeAppearance',
};
const PART_KEYS = {
	Button: 'buttonAppearance', Done: 'doneButtonAppearance', Back: 'backButtonAppearance',
	Stacked: 'stackedLayoutAppearance', Inline: 'inlineLayoutAppearance', 'Compact Inline': 'compactInlineLayoutAppearance',
};
const BUTTON_STATES = ['Normal', 'Highlighted', 'Disabled', 'Focused'];
const BAR_OPTIONS = new Map([
	['navigationBar', { modes: Object.keys(MODE_KEYS), parts: ['Button', 'Done', 'Back'], states: BUTTON_STATES }],
	['toolbar', { modes: Object.keys(MODE_KEYS), parts: ['Button', 'Done'], states: BUTTON_STATES }],
	['tabBar', { modes: ['Standard', 'Scroll Edge'], parts: ['Stacked', 'Inline', 'Compact Inline'], states: ['Normal', 'Selected', 'Disabled', 'Focused'] }],
]);

// Only the selected combination goes to the inspector. A host edit identifies it by its stable field prefix.
function barSelection(tag, selection) {
	const options = BAR_OPTIONS.get(tag);
	if (!options) return;
	const fieldId = typeof selection === 'string' ? selection : undefined;
	const pick = (group, key, prefix) => options[group].find(name => fieldId ?
		fieldId.startsWith(prefix === undefined ? MODE_KEYS[name] : prefix + name.replace(' ', '')) :
		selection?.[key] === name) ?? options[group][0];
	const mode = pick('modes', 'mode');
	const key = MODE_KEYS[mode];
	const part = pick('parts', 'part', key);
	const partId = key + part.replace(' ', '');
	const state = pick('states', 'state', partId);
	const id = partId + state;
	const bar = { ...options, mode, part, state };
	const selected = { bar, key: fieldId && !fieldId.startsWith(key) ? undefined : key };
	if (fieldId && fieldId !== partId + 'Custom' && !fieldId.startsWith(id)) return selected;
	const tab = tag === 'tabBar';
	const item = tab ? 'tabBarItem' : 'barButtonItem';
	const partPath = [[tag + 'Appearance', key], [item + 'Appearance', PART_KEYS[part]]];
	const path = [...partPath, [item + 'StateAppearance', state[0].toLowerCase() + state.slice(1)]];
	const fields = [
		customAppearance(partId, 'Custom ' + part + ' (All States)', partPath),
		...barText(id + 'Title', 'Title', path, 'titleTextAttributes'),
		...barOffset(id + 'TitleOffset', 'Title Offset', path, 'titlePositionAdjustment'),
	];
	if (tab) {
		fields.push(
			color(id + 'IconColor', 'Icon Color', 'iconColor', { path }),
			...barOffset(id + 'BadgeOffset', 'Badge Offset', path, 'badgePositionAdjustment'),
			color(id + 'BadgeBackgroundColor', 'Badge Background', 'badgeBackgroundColor', { path }),
			...barText(id + 'Badge', 'Badge', path, 'badgeTextAttributes'),
			...barOffset(id + 'BadgeTitleOffset', 'Badge Title Offset', path, 'badgeTitlePositionAdjustment'),
		);
	} else {
		fields.push(
			str(id + 'Image', 'Background Image', { path, attr: 'backgroundImage' }),
			...barOffset(id + 'ImageOffset', 'Background Offset', path, 'backgroundImagePositionAdjustment'),
		);
	}
	selected.section = { section: mode + ' ' + part + ' · ' + state, bar: { mode, part, state }, fields };
	return selected;
}

const appearances = tag => {
	return BAR_OPTIONS.get(tag).modes.map(mode => {
		const key = MODE_KEYS[mode];
		const path = [[tag + 'Appearance', key]];
		return { section: mode + ' Appearance', bar: { mode }, fields: [
			customAppearance(key, 'Custom Appearance', path),
			choice(key + 'BlurStyle', 'Blur Style', BLUR_STYLES, { path, attr: 'backgroundEffect' }),
			color(key + 'BackgroundColor', 'Background Color', 'backgroundColor', { path }),
			str(key + 'BackgroundImage', 'Background Image', { path, attr: 'backgroundImage' }),
			choice(key + 'BackgroundImageMode', 'Background Image Mode', CONTENT_MODES, { path, attr: 'backgroundImageContentMode', def: 'scaleToFill' }),
			color(key + 'ShadowColor', 'Shadow Color', 'shadowColor', { path }),
			str(key + 'ShadowImage', 'Shadow Image', { path, attr: 'shadowImage' }),
			...(tag === 'navigationBar' ? [
				...barOffset(key + 'TitleOffset', 'Title Offset', path, 'titlePositionAdjustment'),
				...titleAttributes(key, path),
			] : []),
			...(tag === 'tabBar' ? [
				color(key + 'SelectionIndicatorTintColor', 'Indicator Tint', 'selectionIndicatorTintColor', { path }),
				str(key + 'SelectionIndicatorImage', 'Selection Indicator Image', { path, attr: 'selectionIndicatorImage' }),
				choice(key + 'StackedItemPositioning', 'Stacked Positioning', E('automatic', 'fill', 'centered'), { path, attr: 'stackedItemPositioning' }),
				num(key + 'StackedItemWidth', 'Stacked Item Width', { path, attr: 'stackedItemWidth', min: 0 }),
				num(key + 'StackedItemSpacing', 'Stacked Item Spacing', { path, attr: 'stackedItemSpacing', min: 0 }),
			] : []),
		] };
	});
};

const DETECTORS = { section: 'Data Detectors', fields: Object.entries({
	phoneNumber: 'Phone Number', link: 'Link', address: 'Address', calendarEvent: 'Calendar Event',
	shipmentTrackingNumber: 'Shipment Tracking', flightNumber: 'Flight Number', lookupSuggestion: 'Lookup Suggestion',
}).map(([attr, label]) => bool('detect' + attr[0].toUpperCase() + attr.slice(1), label, { under: 'dataDetectorTypes', attr })) };

const size = (key, label, min = 0) => [
	num(key + 'Width', label + ' Width', { under: key, attr: 'width', min }),
	num(key + 'Height', label + ' Height', { under: key, attr: 'height', min }),
];

const classInfo = (label, uikit, fields, ...sections) => ({
	label, uikit, identity: IDENTITY_VIEW,
	sections: [{ section: label, fields }, ...sections, ...VIEW],
});

const controller = (label, uikit, fields) => ({
	label, uikit, identity: IDENTITY_CONTROLLER, sections: fields ? [{ section: label, fields }] : [],
});
const gesture = (label, uikit, fields = []) => ({
	label, uikit, identity: IDENTITY_VIEW.slice(0, 4),
	sections: [{ section: label, fields: [
		...fields, bool('enabled', 'Enabled'),
		bool('cancelsTouchesInView', 'Cancel Touches in View', { def: true }),
		bool('delaysTouchesBegan', 'Delay Touches Began'), bool('delaysTouchesEnded', 'Delay Touches Ended', { def: true }),
		bool('requiresExclusiveTouchType', 'Requires One Touch Type', { def: true }),
	] }],
});
const touches = int('numberOfTouchesRequired', 'Touches', { min: 0, def: 1, iosOnly: true });
const pan = [
	int('minimumNumberOfTouches', 'Minimum Touches', { min: 1, def: 1, iosOnly: true }),
	int('maximumNumberOfTouches', 'Maximum Touches', { min: 1, iosOnly: true }),
];
const barImages = [
	str('image', 'Image'),
	str('landscapeImage', 'Landscape Image (iPhone)', { iosOnly: true }),
	str('largeContentSizeImage', 'Large Content Image'),
];
const barInsets = [
	f('imageInsets', 'Image Insets', 'insets', { key: 'imageInsets', tag: 'inset' }),
	f('landscapeImageInsets', 'Landscape Image Insets', 'insets', { key: 'landscapeImageInsets', tag: 'inset', iosOnly: true }),
	f('largeContentSizeImageInsets', 'Large Content Image Insets', 'insets', { key: 'largeContentSizeImageInsets', tag: 'inset' }),
];
const BLUR_STYLES = E('extraLight', 'light', 'dark', 'regular', 'prominent',
	...['UltraThin', 'Thin', '', 'Thick', 'Chrome'].flatMap(weight => ['', 'Light', 'Dark'].map(tint => 'system' + weight + 'Material' + tint)));
const SCENE_FIELDS = [
	choice('preferredRenderingAPI', 'Rendering API', E('1', '2'), { labels: { '1': 'Metal', '2': 'OpenGL ES' } }),
	bool('loops', 'Loop', { def: true }),
	str('sceneName', 'Scene'), bool('jitteringEnabled', 'Jittering'), bool('wantsMultisampling', 'Multisampling'),
	bool('playing', 'Playing'), bool('allowsCameraControl', 'Allow Camera Control'), bool('autoenablesDefaultLighting', 'Automatic Lighting'),
];
const SPRITE_FIELDS = [
	str('sceneName', 'Scene'), int('preferredFramesPerSecond', 'Frames per Second', { min: 1, def: 60 }),
	bool('paused', 'Paused'), bool('asynchronous', 'Asynchronous', { def: true }), bool('allowsTransparency', 'Allows Transparency'),
	bool('ignoresSiblingOrder', 'Ignore Sibling Order'), bool('shouldCullNonVisibleNodes', 'Cull Invisible Nodes', { def: true }),
];

const CLASSES = {
	view: { label: 'View', uikit: 'UIView', identity: IDENTITY_VIEW, sections: VIEW },
	window: classInfo('Window', 'UIWindow', [
		bool('visibleAtLaunch', 'Visible at Launch', { def: false, omitDefault: true }),
		bool('resizesToFullScreen', 'Full Screen at Launch', { def: true, omitDefault: true }),
	]),
	customObject: { label: 'Custom Object', uikit: 'NSObject', identity: IDENTITY_VIEW.slice(0, 4), sections: [] },
	label: { label: 'Label', uikit: 'UILabel', identity: IDENTITY_VIEW, sections: [
		{ section: 'Label', fields: [
			str('text', 'Text'),
			font,
			color('textColor', 'Color'),
			choice('textAlignment', 'Alignment', ALIGNMENTS),
			int('numberOfLines', 'Lines', { min: 0, def: 1 }),
			choice('lineBreakMode', 'Line Break', BREAKS),
			f('lineBreakStrategy', 'Line Break Strategy', 'enum', {
				path: [['lineBreakStrategy', 'lineBreakStrategy']], strategies: LINE_BREAK_STRATEGIES, values: Object.keys(LINE_BREAK_STRATEGIES),
			}),
			bool('adjustsLetterSpacingToFitWidth', 'Tighten Letter Spacing'),
			bool('showsExpansionTextWhenTruncated', 'Shows Expansion Text'),
			choice('autoshrink', 'Autoshrink', E('fixed', 'minimumScale', 'minimumSize'), {
				attr: 'adjustsFontSizeToFit', required: true,
				labels: { fixed: 'Fixed Font Size', minimumScale: 'Minimum Font Scale', minimumSize: 'Minimum Font Size' },
			}),
			num('minimumScaleFactor', 'Minimum Font Scale', { limitMode: 'minimumScale', min: 0.001, max: 1 }),
			num('minimumFontSize', 'Minimum Font Size', { limitMode: 'minimumSize', min: 0.001 }),
			sizingRule,
			bool('enablesMarqueeWhenAncestorFocused', 'Marquee on Ancestor Focus', { tvOnly: true }),
			num('preferredMaxLayoutWidth', 'Preferred Width', { min: 0 }),
			bool('adjustsFontForContentSizeCategory', 'Dynamic Type'),
			choice('baselineAdjustment', 'Baseline', E('alignBaselines', 'alignCenters', 'none'), { def: 'alignCenters' }),
			bool('enabled', 'Enabled'),
			bool('highlighted', 'Highlighted'),
			color('highlightedColor', 'Highlighted Color'),
			color('shadowColor', 'Shadow'),
			num('shadowOffsetX', 'Shadow X', { under: 'shadowOffset', attr: 'width', def: 0 }),
			num('shadowOffsetY', 'Shadow Y', { under: 'shadowOffset', attr: 'height', def: -1 }),
		] },
		...VIEW,
	] },
	button: { label: 'Button', uikit: 'UIButton', identity: IDENTITY_VIEW, sections: [
		{ section: 'Button', fields: [
			choice('buttonType', 'Type', E('system', 'custom', 'detailDisclosure', 'infoLight', 'infoDark', 'contactAdd'), { def: 'custom' }),
			font,
			choice('lineBreakMode', 'Line Break', BREAKS),
			bool('showsTouchWhenHighlighted', 'Shows Touch on Highlight'),
			bool('adjustsImageSizeForAccessibilityContentSizeCategory', 'Adjusts Image Size for Accessibility'),
			bool('pointerInteractionEnabled', 'Pointer Interaction', { attr: 'pointerInteraction', iosOnly: true }),
			springLoaded,
			bool('adjustsImageWhenHighlighted', 'Adjusts Highlighted Image', { def: true }),
			bool('adjustsImageWhenDisabled', 'Adjusts Disabled Image', { def: true }),
			bool('reversesTitleShadowWhenHighlighted', 'Reverse Title Shadow'),
			bool('changesSelectionAsPrimaryAction', 'Toggles Selection on Tap'),
			choice('role', 'Role', E('normal', 'primary', 'cancel', 'destructive'), { def: 'normal' }),
			behavioralStyle,
			num('titleShadowX', 'Shadow X', { under: 'titleShadowOffset', attr: 'width', def: 0 }),
			num('titleShadowY', 'Shadow Y', { under: 'titleShadowOffset', attr: 'height', def: -1 }),
			f('contentEdgeInsets', 'Content Insets', 'insets', { key: 'contentEdgeInsets', tag: 'inset' }),
			f('titleEdgeInsets', 'Title Insets', 'insets', { key: 'titleEdgeInsets', tag: 'inset' }),
			f('imageEdgeInsets', 'Image Insets', 'insets', { key: 'imageEdgeInsets', tag: 'inset' }),
		] },
		{ section: 'Configuration', fields: [
			f('configurationMode', 'Mode', 'enum', { configurationMode: true, values: E('legacy', 'configured') }),
			f('configurationMacStyle', 'Mac Style', 'enum', { under: 'configuration', attr: 'macIdiomStyle', iosOnly: true, values: E('automatic', 'bordered', 'borderless', 'borderlessTinted') }),
			f('configurationStyle', 'Style', 'enum', { under: 'configuration', attr: 'style', values: E('plain', 'gray', 'tinted', 'filled') }),
			f('configurationTitle', 'Configuration Title', 'string', { under: 'configuration', attr: 'title' }),
			f('configurationSubtitle', 'Subtitle', 'string', { under: 'configuration', attr: 'subtitle' }),
			f('configurationTitleFont', 'Title Font', 'font', { under: 'configuration', key: 'titleFontDescription' }),
			f('configurationSubtitleFont', 'Subtitle Font', 'font', { under: 'configuration', key: 'subtitleFontDescription' }),
			f('configurationContentInsets', 'Content Insets', 'insets', { under: 'configuration', key: 'contentInsets', tag: 'directionalEdgeInsets' }),
			f('configurationCorner', 'Corner Style', 'enum', { under: 'configuration', attr: 'cornerStyle', values: E('dynamic', 'fixed', 'capsule', 'small', 'medium', 'large') }),
			f('configurationSize', 'Size', 'enum', { under: 'configuration', attr: 'buttonSize', values: E('mini', 'small', 'medium', 'large') }),
			f('configurationPlacement', 'Image Placement', 'enum', { under: 'configuration', attr: 'imagePlacement', values: E('leading', 'trailing', 'top', 'bottom') }),
			str('configurationImage', 'Image', { under: 'configuration', attr: 'image' }),
			num('configurationImagePadding', 'Image Padding', { under: 'configuration', attr: 'imagePadding' }),
			num('configurationTitlePadding', 'Title Padding', { under: 'configuration', attr: 'titlePadding' }),
			choice('configurationTitleAlignment', 'Title Alignment', E('automatic', 'leading', 'center', 'trailing'), { under: 'configuration', attr: 'titleAlignment' }),
			color('configurationBaseForeground', 'Foreground', 'baseForegroundColor', { under: 'configuration' }),
			color('configurationBaseBackground', 'Background', 'baseBackgroundColor', { under: 'configuration' }),
			bool('configurationActivityIndicator', 'Shows Activity Indicator', { under: 'configuration', attr: 'showsActivityIndicator' }),
		] },
		{ section: 'Configuration Background', fields: [
			num('configurationCornerRadius', 'Corner Radius', { attr: 'cornerRadius', min: 0 }),
			color('configurationBackgroundColor', 'Fill', 'backgroundColor'),
			str('configurationBackgroundImage', 'Image', { attr: 'image' }),
			choice('configurationBackgroundImageMode', 'Image Content Mode', CONTENT_MODES, { attr: 'imageContentMode' }),
			color('configurationStrokeColor', 'Stroke', 'strokeColor'),
			num('configurationStrokeWidth', 'Stroke Width', { attr: 'strokeWidth', min: 0 }),
			num('configurationStrokeOutset', 'Stroke Outset', { attr: 'strokeOutset' }),
		].map(field => ({ ...field, under: 'configurationBackground' })) },
		...['normal', 'highlighted', 'disabled', 'selected', 'focused'].map(buttonState),
		...CONTROL,
		...VIEW,
	] },
	imageView: { label: 'Image View', uikit: 'UIImageView', identity: IDENTITY_VIEW, sections: [
		{ section: 'Image View', fields: [
			str('image', 'Image'),
			str('highlightedImage', 'Highlighted'),
			bool('highlighted', 'Highlighted State'),
			bool('adjustsImageSizeForAccessibilityContentSizeCategory', 'Adjusts Image Size for Accessibility'),
			bool('adjustsImageWhenAncestorFocused', 'Adjusts Image on Focus'),
		] },
		...VIEW,
	] },
	textField: { label: 'Text Field', uikit: 'UITextField', identity: IDENTITY_VIEW, sections: [
		{ section: 'Text Field', fields: [
			str('text', 'Text'),
			str('placeholder', 'Placeholder'),
			font,
			color('textColor', 'Color'),
			choice('textAlignment', 'Alignment', ALIGNMENTS),
			choice('borderStyle', 'Border Style', E('none', 'line', 'bezel', 'roundedRect')),
			choice('clearButtonMode', 'Clear Button', E('never', 'whileEditing', 'unlessEditing', 'always')),
			bool('adjustsFontSizeToFit', 'Adjust to Fit', { def: true }),
			num('minimumFontSize', 'Min Font Size', { min: 0, def: 0 }),
			sizingRule,
			bool('clearsOnBeginEditing', 'Clear When Editing Begins'),
			bool('allowsEditingTextAttributes', 'Allow Text Attribute Editing'),
			bool('adjustsFontForContentSizeCategory', 'Dynamic Type'),
			str('background', 'Background Image'),
			str('disabledBackground', 'Disabled Background'),
		] },
		TEXT_INPUT,
		...CONTROL,
		...VIEW,
	] },
	textView: { label: 'Text View', uikit: 'UITextView', identity: IDENTITY_VIEW, sections: [
		{ section: 'Text View', fields: [
			f('text', 'Text', 'text', { childText: 'text' }),
			font,
			color('textColor', 'Color'),
			choice('textAlignment', 'Alignment', ALIGNMENTS),
			bool('editable', 'Editable'),
			bool('selectable', 'Selectable'),
			bool('findInteractionEnabled', 'Find & Replace', { iosOnly: true }),
			choice('textLayout', 'Text Layout', E('default', 'textKit1', 'textKit2'), {
				attr: 'layoutManager', def: 'default', required: true, omitDefault: true,
				labels: { textKit1: 'TextKit 1', textKit2: 'TextKit 2' },
			}),
			bool('allowsEditingTextAttributes', 'Allow Text Attribute Editing'),
			bool('adjustsFontForContentSizeCategory', 'Dynamic Type'),
		] },
		TEXT_INPUT,
		DETECTORS,
		SCROLL,
		...VIEW,
	] },
	switch: { label: 'Switch', uikit: 'UISwitch', identity: IDENTITY_VIEW, sections: [
		{ section: 'Switch', fields: [
			bool('on', 'State'),
			choice('preferredStyle', 'Style', E('automatic', 'checkbox', 'sliding')),
			str('title', 'Title'),
			color('onTintColor', 'On Tint'),
			color('thumbTintColor', 'Thumb Tint'),
		] },
		...CONTROL,
		...VIEW,
	] },
	slider: { label: 'Slider', uikit: 'UISlider', identity: IDENTITY_VIEW, sections: [
		{ section: 'Slider', fields: [
			num('value', 'Current', { def: 0 }),
			num('minValue', 'Minimum', { def: 0 }),
			num('maxValue', 'Maximum', { def: 1 }),
			str('minimumValueImage', 'Minimum Image'),
			str('maximumValueImage', 'Maximum Image'),
			behavioralStyle,
			bool('continuous', 'Continuous'),
			color('minimumTrackTintColor', 'Min Track Tint'),
			color('maximumTrackTintColor', 'Max Track Tint'),
			color('thumbTintColor', 'Thumb Tint'),
		] },
		...CONTROL,
		...VIEW,
	] },
	segmentedControl: { label: 'Segmented Control', uikit: 'UISegmentedControl', identity: IDENTITY_VIEW, sections: [
		{ section: 'Segmented Control', fields: [
			int('segmentCount', 'Segments', { min: 1, max: 256, segmentCount: true }),
			int('selectedSegmentIndex', 'Selected Segment', { min: -1, def: -1 }),
			bool('momentary', 'Momentary'),
			springLoaded,
			color('selectedSegmentTintColor', 'Selected Tint'),
			bool('apportionsSegmentWidthsByContent', 'Size to Content'),
			choice('segmentControlStyle', 'Style', E('plain', 'bordered', 'bar', 'bezeled')),
		] },
		...CONTROL,
		...VIEW,
	] },
	stackView: { label: 'Stack View', uikit: 'UIStackView', identity: IDENTITY_VIEW, sections: [
		{ section: 'Stack View', fields: [
			choice('axis', 'Axis', E('horizontal', 'vertical')),
			choice('alignment', 'Alignment', E('fill', 'leading', 'top', 'firstBaseline', 'center', 'trailing', 'bottom', 'lastBaseline')),
			choice('distribution', 'Distribution', E('fill', 'fillEqually', 'fillProportionally', 'equalSpacing', 'equalCentering')),
			num('spacing', 'Spacing', { min: -1000 }),
			bool('baselineRelativeArrangement', 'Baseline Relative'),
		] },
		...VIEW,
	] },
	scrollView: { label: 'Scroll View', uikit: 'UIScrollView', identity: IDENTITY_VIEW, sections: [SCROLL, ...VIEW] },
	tableView: { label: 'Table View', uikit: 'UITableView', identity: IDENTITY_VIEW, sections: [
		{ section: 'Table View', fields: [
			choice('style', 'Style', E('plain', 'grouped', 'insetGrouped')),
			choice('separatorStyle', 'Separator', E('default', 'singleLine', 'singleLineEtched', 'none')),
			choice('separatorInsetReference', 'Separator Reference', E('fromCellEdges', 'fromAutomaticInsets')),
			f('separatorInset', 'Separator Insets', 'insets', { key: 'separatorInset', tag: 'inset' }),
			bool('contentViewInsetsToSafeArea', 'Insets to Safe Area', { def: true }),
			num('rowHeight', 'Row Height'),
			num('estimatedRowHeight', 'Estimated Row Height'),
			num('sectionHeaderHeight', 'Header Height'),
			num('sectionFooterHeight', 'Footer Height'),
			bool('allowsSelection', 'Selection Allowed'),
			bool('allowsMultipleSelection', 'Multiple Selection'),
			bool('allowsSelectionDuringEditing', 'Selection While Editing'),
			bool('allowsMultipleSelectionDuringEditing', 'Multiple Selection While Editing'),
			springLoaded,
			int('sectionIndexMinimumDisplayRowCount', 'Min Rows for Section Index', { min: 0 }),
			color('sectionIndexColor', 'Section Index Color'),
			color('sectionIndexBackgroundColor', 'Section Index Background'),
			color('sectionIndexTrackingBackgroundColor', 'Section Index Tracking Background'),
			color('separatorColor', 'Separator Color'),
			num('estimatedSectionHeaderHeight', 'Estimated Header Height'),
			num('estimatedSectionFooterHeight', 'Estimated Footer Height'),
		] },
		SCROLL,
		...VIEW,
	] },
	collectionView: { label: 'Collection View', uikit: 'UICollectionView', identity: IDENTITY_VIEW, sections: [
		{ section: 'Collection View', fields: [
			bool('prefetchingEnabled', 'Prefetching', { def: true }),
			springLoaded,
		] },
		SCROLL,
		...VIEW,
	] },
	collectionViewLayout: { label: 'Custom Layout', uikit: 'UICollectionViewLayout', identity: IDENTITY_VIEW.slice(0, 4), sections: [] },
	collectionViewFullScreenLayout: { label: 'Full Screen Layout', uikit: 'TVCollectionViewFullScreenLayout', identity: IDENTITY_VIEW.slice(0, 4), sections: [
		{ section: 'Full Screen Layout', fields: [
			num('cornerRadius', 'Corner Radius', { min: 0, def: 0, tvOnly: true }),
			num('interitemSpacing', 'Item Spacing', { min: 1, def: 0, tvOnly: true }),
			num('parallaxFactor', 'Parallax Factor', { min: 0, max: 1, step: 0.05, def: 0, tvOnly: true }),
			num('maskAmount', 'Mask Amount', { min: 0, max: 1, step: 0.05, def: 0, tvOnly: true }),
			f('maskInset', 'Mask Insets', 'insets', { key: 'maskInset', tag: 'edgeInsets', tvOnly: true }),
		] },
	] },
	collectionViewFlowLayout: { label: 'Flow Layout', uikit: 'UICollectionViewFlowLayout', identity: IDENTITY_VIEW.slice(0, 4), sections: [
		{ section: 'Flow Layout', fields: [
			choice('scrollDirection', 'Scroll Direction', E('vertical', 'horizontal'), { def: 'vertical' }),
			num('minimumLineSpacing', 'Min Line Spacing', { def: 10 }),
			num('minimumInteritemSpacing', 'Min Item Spacing', { def: 10 }),
			...size('itemSize', 'Item', 1),
			f('estimatedItemSizeMode', 'Estimate Size', 'enum', { sizeMode: 'estimatedItemSize', values: E('none', 'automatic', 'custom') }),
			...size('estimatedItemSize', 'Estimated', 1),
			...size('headerReferenceSize', 'Header'),
			...size('footerReferenceSize', 'Footer'),
			f('sectionInset', 'Section Insets', 'insets', { key: 'sectionInset', tag: 'inset' }),
			choice('sectionInsetReference', 'Inset Reference', E('contentInset', 'safeArea', 'layoutMargins'), { def: 'contentInset', required: true }),
		] },
	] },
	tableViewSection: { label: 'Table View Section', uikit: 'Table View Section', identity: [str('userLabel', 'Label')], sections: [
		{ section: 'Section', fields: [str('headerTitle', 'Header'), str('footerTitle', 'Footer')] },
	] },
	tableViewCell: { label: 'Table View Cell', uikit: 'UITableViewCell', identity: [...IDENTITY_VIEW], sections: [
		{ section: 'Table View Cell', fields: [
			str('reuseIdentifier', 'Identifier'),
			choice('selectionStyle', 'Selection', E('none', 'blue', 'gray', 'default')),
			choice('accessoryType', 'Accessory', E('none', 'disclosureIndicator', 'detailDisclosureButton', 'checkmark', 'detailButton')),
			choice('editingAccessoryType', 'Editing Accessory', E('none', 'disclosureIndicator', 'detailDisclosureButton', 'checkmark', 'detailButton')),
			bool('showsReorderControl', 'Show Reorder Control'),
			bool('hidesAccessoryWhenEditing', 'Hide Accessory When Editing', { def: true }),
			bool('shouldIndentWhileEditing', 'Indent While Editing', { def: true }),
			num('indentationWidth', 'Indent Width', { min: 0, def: 10 }),
			int('indentationLevel', 'Indent Level', { min: 0, def: 0 }),
			choice('focusStyle', 'Focus Style', E('default', 'custom'), { def: 'default' }),
			f('separatorInset', 'Separator Insets', 'insets', { key: 'separatorInset', tag: 'inset' }),
			choice('style', 'Style', CELL_STYLES),
			num('rowHeight', 'Row Height', { min: -1 }),
		] },
		...VIEW,
	] },
	collectionViewFullScreenCell: classInfo('Full Screen Cell', 'TVCollectionViewFullScreenCell', [str('reuseIdentifier', 'Identifier')]),
	collectionViewCell: { label: 'Collection View Cell', uikit: 'UICollectionViewCell', identity: [...IDENTITY_VIEW], sections: [
		{ section: 'Collection View Cell', fields: [
			str('reuseIdentifier', 'Identifier'),
			f('customSizeMode', 'Size', 'enum', { sizeMode: 'customSize', values: E('default', 'custom') }),
			...size('customSize', 'Custom', 1),
		] },
		...VIEW,
	] },
	pageControl: { label: 'Page Control', uikit: 'UIPageControl', identity: IDENTITY_VIEW, sections: [
		{ section: 'Page Control', fields: [
			int('numberOfPages', 'Pages', { min: 0, def: 0 }),
			int('currentPage', 'Current Page', { min: 0, def: 0 }),
			bool('hidesForSinglePage', 'Hides for Single Page'),
			bool('defersCurrentPageDisplay', 'Defers Display'),
			color('pageIndicatorTintColor', 'Tint'),
			color('currentPageIndicatorTintColor', 'Current Page Tint'),
		] },
		...CONTROL,
		...VIEW,
	] },
	progressView: { label: 'Progress View', uikit: 'UIProgressView', identity: IDENTITY_VIEW, sections: [
		{ section: 'Progress View', fields: [
			choice('progressViewStyle', 'Style', E('default', 'bar')),
			num('progress', 'Progress', { min: 0, max: 1, step: 0.1 }),
			color('progressTintColor', 'Progress Tint'),
			color('trackTintColor', 'Track Tint'),
			str('progressImage', 'Progress Image'),
			str('trackImage', 'Track Image'),
		] },
		...VIEW,
	] },
	activityIndicatorView: { label: 'Activity Indicator View', uikit: 'UIActivityIndicatorView', identity: IDENTITY_VIEW, sections: [
		{ section: 'Activity Indicator View', fields: [
			choice('style', 'Style', E('medium', 'large', 'whiteLarge', 'white', 'gray')),
			bool('animating', 'Animating'),
			bool('hidesWhenStopped', 'Hides When Stopped', { def: false }),
			color('color', 'Color'),
		] },
		...VIEW,
	] },
	stepper: classInfo('Stepper', 'UIStepper', [
		num('value', 'Current', { def: 0 }),
		num('minimumValue', 'Minimum', { def: 0 }),
		num('maximumValue', 'Maximum', { def: 100 }),
		num('stepValue', 'Step', { def: 1, min: 0.000001 }),
		bool('continuous', 'Continuous'),
		bool('autorepeat', 'Autorepeat', { def: true }),
		bool('wraps', 'Wraps'),
	], ...CONTROL),
	datePicker: classInfo('Date Picker', 'UIDatePicker', [
		choice('datePickerMode', 'Mode', E('time', 'date', 'dateAndTime', 'countDownTimer')),
		choice('style', 'Style', E('automatic', 'wheels', 'compact', 'inline')),
		int('minuteInterval', 'Minute Interval', { min: 1, max: 30, def: 1 }),
		bool('useCurrentDate', 'Use Current Date', { def: true }),
		num('countDownDuration', 'Countdown (Seconds)', { min: 0, max: 86399 }),
		str('localeIdentifier', 'Locale', { under: 'locale' }),
		str('date', 'Date (ISO 8601)', { under: 'date', attr: 'timeIntervalSinceReferenceDate', date: true }),
		str('minimumDate', 'Minimum (ISO 8601)', { under: 'minimumDate', attr: 'timeIntervalSinceReferenceDate', date: true }),
		str('maximumDate', 'Maximum (ISO 8601)', { under: 'maximumDate', attr: 'timeIntervalSinceReferenceDate', date: true }),
	], ...CONTROL),
	navigationBar: classInfo('Navigation Bar', 'UINavigationBar', [
		...bar, bool('largeTitles', 'Prefers Large Titles'), str('shadowImage', 'Shadow Image'),
		str('backIndicatorImage', 'Back Indicator'), str('backIndicatorTransitionMaskImage', 'Transition Mask'),
	], { section: 'Navigation Titles', fields: titleAttributes() }, ...appearances('navigationBar')),
	toolbar: classInfo('Toolbar', 'UIToolbar', bar, ...appearances('toolbar')),
	tabBar: classInfo('Tab Bar', 'UITabBar', [
		...bar,
		str('backgroundImage', 'Background Image'),
		str('selectionIndicatorImage', 'Selection Indicator Image'),
		str('shadowImage', 'Shadow Image'),
		color('selectedImageTintColor', 'Selected Image Tint'),
		choice('itemPositioning', 'Positioning', E('automatic', 'fill', 'centered')),
		num('itemWidth', 'Item Width', { min: 0 }),
		num('itemSpacing', 'Item Spacing', { min: 0 }),
	], ...appearances('tabBar')),
	searchBar: classInfo('Search Bar', 'UISearchBar', [
		...bar,
		bool('enabled', 'Enabled'),
		choice('searchBarStyle', 'Style', E('default', 'prominent', 'minimal')),
		str('text', 'Text'),
		str('prompt', 'Prompt'),
		str('placeholder', 'Placeholder'),
		...searchPosition('searchTextPosition', 'Search Text'),
		...searchPosition('searchFieldBackgroundPosition', 'Field Background'),
		bool('showsSearchResultsButton', 'Search Results Button'),
		bool('showsBookmarkButton', 'Bookmark Button'),
		bool('showsCancelButton', 'Cancel Button'),
		str('backgroundImage', 'Background Image'),
		str('scopeBarBackgroundImage', 'Scope Bar Image'),
		bool('showsScopeBar', 'Scope Bar'),
		int('selectedScopeButtonIndex', 'Selected Scope', { min: 0, def: 0 }),
		f('scopeButtonTitles', 'Scopes (One per Line)', 'text', { list: 'scopeButtonTitles' }),
	], TEXT_INPUT),
	control: { label: 'Control', uikit: 'UIControl', identity: IDENTITY_VIEW, sections: [...CONTROL, ...VIEW] },
	pasteControl: classInfo('Paste Control', 'UIPasteControl', [
		choice('displayMode', 'Display', E('iconAndLabel', 'iconOnly', 'labelOnly'), { def: 'iconAndLabel' }),
		choice('cornerStyle', 'Corner Style', E('dynamic', 'fixed', 'small', 'medium', 'large', 'capsule'), { def: 'dynamic' }),
		num('cornerRadius', 'Corner Radius', { min: 0 }),
	], ...CONTROL),
	clLocationButton: classInfo('Location Button', 'CLLocationButton', [
		choice('icon', 'Icon', E('none', 'arrowFilled', 'arrowOutline'), { def: 'none' }),
		choice('label', 'Label', E('none', 'currentLocation', 'sendCurrentLocation', 'sendMyCurrentLocation', 'shareCurrentLocation', 'shareMyCurrentLocation'), { def: 'none' }),
		num('fontSize', 'Font Size', { min: 0 }), num('cornerRadius', 'Corner Radius', { min: 0 }),
	], ...CONTROL),
	colorWell: classInfo('Color Well', 'UIColorWell', [
		str('title', 'Title'), color('selectedColor', 'Selected Color'), bool('supportsAlpha', 'Supports Alpha', { def: true }),
	], ...CONTROL),
	mapView: classInfo('Map View', 'MKMapView', [
		choice('mapType', 'Map Type', E('standard', 'satellite', 'hybrid', 'satelliteFlyover', 'hybridFlyover', 'mutedStandard')),
		bool('zoomEnabled', 'Zoom', { def: true }),
		bool('scrollEnabled', 'Scrolling'),
		bool('rotateEnabled', 'Rotation', { def: true, iosOnly: true }),
		bool('pitchEnabled', 'Pitch', { def: true, iosOnly: true }),
		bool('showsCompass', 'Compass', { def: true }),
		bool('showsScale', 'Scale'),
		bool('showsBuildings', 'Buildings', { def: true }),
		bool('showsUserLocation', 'User Location'),
		bool('showsUserTrackingButton', 'User Tracking Button'),
		choice('pitchButtonVisibility', 'Pitch Button', E('hidden', 'adaptive', 'visible'), { def: 'hidden' }),
		bool('showsPointsOfInterest', 'Points of Interest', { def: true }),
	]),
	collectionReusableView: classInfo('Reusable View', 'UICollectionReusableView', [str('reuseIdentifier', 'Identifier')]),
	refreshControl: classInfo('Refresh Control', 'UIRefreshControl', [str('title', 'Title')], ...CONTROL),
	sceneKitView: classInfo('SceneKit View', 'SCNView', SCENE_FIELDS),
	skView: classInfo('SpriteKit View', 'SKView', SPRITE_FIELDS),
	arscnView: classInfo('AR SceneKit View', 'ARSCNView', SCENE_FIELDS),
	arskView: classInfo('AR SpriteKit View', 'ARSKView', SPRITE_FIELDS),
	arView: classInfo('AR View', 'ARView', [
		bool('enableRayTracedShadows', 'Ray-Traced Shadows (iOS 18 and Earlier)', { iosOnly: true }),
	]),
	roomCaptureView: classInfo('Room Capture View', 'RoomCaptureView', [bool('modelEnabled', 'Captured Model')]),
	glkView: classInfo('GLKit View', 'GLKView', [
		choice('drawableColorFormat', 'Color Format', E('RGBA8888', 'RGB565', 'SRGBA8888'), { def: 'RGBA8888' }),
		choice('drawableDepthFormat', 'Depth Format', E('None', '16', '24'), { def: 'None' }),
		choice('drawableStencilFormat', 'Stencil Format', E('None', '8'), { def: 'None' }),
		choice('drawableMultisample', 'Multisampling', E('None', '4X'), { def: 'None' }),
		bool('enableSetNeedsDisplay', 'Set Needs Display', { def: true }),
	]),
	mtkView: classInfo('MetalKit View', 'MTKView', [
		choice('colorPixelFormat', 'Color Pixel Format', E('BGRA8Unorm', 'BGRA8Unorm_sRGB', 'BGRA10_XR', 'BGRA10_XR_sRGB', 'BGR10_XR', 'BGR10_XR_sRGB'), { def: 'BGRA8Unorm' }),
		choice('depthStencilPixelFormat', 'Depth and Stencil', E('Invalid', 'Depth32Float', 'Stencil8', 'Depth32Float_Stencil8'), { def: 'Depth32Float' }),
		choice('sampleCount', 'Sample Count', E('1', '2', '4', '8'), { def: '1' }),
		color('clearColor', 'Clear Color'), num('clearDepth', 'Clear Depth', { min: 0, max: 1, def: 1 }),
		int('clearStencil', 'Clear Stencil', { min: 0, max: 255, def: 0 }),
		int('preferredFramesPerSecond', 'Frames per Second', { min: 1, def: 60 }), bool('paused', 'Paused'),
		bool('enableSetNeedsDisplay', 'Set Needs Display'), bool('autoResizeDrawable', 'Resize Drawable', { def: true }),
	]),
	visualEffectView: classInfo('Visual Effect View', 'UIVisualEffectView', [
		choice('blurStyle', 'Blur', BLUR_STYLES, { under: 'blurEffect', attr: 'style', def: 'regular' }),
		choice('vibrancyStyle', 'Vibrancy', E('label', 'secondaryLabel', 'tertiaryLabel', 'quaternaryLabel', 'fill', 'secondaryFill', 'tertiaryFill', 'separator'), { under: 'vibrancyEffect', attr: 'style' }),
	]),
	wkWebView: classInfo('Web View', 'WKWebView', [
		bool('allowsBackForwardNavigationGestures', 'Navigation Gestures'),
		bool('allowsLinkPreview', 'Link Preview', { def: true }),
		bool('findInteractionEnabled', 'Find in Page'),
		str('customUserAgent', 'User Agent'),
	], { section: 'Configuration', fields: [
		choice('selectionGranularity', 'Selection', E('character'), { under: 'webConfiguration', labels: { character: 'By Character' } }),
		str('applicationNameForUserAgent', 'Application Name', { under: 'webConfiguration' }),
		bool('ignoresViewportScaleLimits', 'Ignore Viewport Scale Limits', { under: 'webConfiguration' }),
		f('mediaTypesRequiringUserActionForPlayback', 'Require Tap to Play', 'enum', {
			path: mediaPath, webMask: 'media', values: E('none', 'audio', 'video', 'audioAndVideo'),
		}),
		bool('allowsInlineMediaPlayback', 'Inline Playback', { under: 'webConfiguration' }),
		bool('allowsAirPlayForMediaPlayback', 'AirPlay', { under: 'webConfiguration', def: true }),
		bool('allowsPictureInPictureMediaPlayback', 'Picture in Picture', { under: 'webConfiguration', def: true }),
		bool('suppressesIncrementalRendering', 'Suppress Incremental Rendering', { under: 'webConfiguration' }),
		num('minimumFontSize', 'Minimum Font Size', { under: 'preferences', min: 0, def: 0 }),
		bool('javaScriptEnabled', 'JavaScript', { under: 'preferences', def: true }),
		bool('javaScriptCanOpenWindowsAutomatically', 'JavaScript Pop-Ups', { under: 'preferences' }),
	] }, { section: DETECTORS.section, fields: DETECTORS.fields.map(({ id, label, attr }) =>
		bool(id, label, { path: detectorPath, webMask: 'detector', attr: attr === 'shipmentTrackingNumber' ? 'trackingNumber' : attr })) }),
	webView: classInfo('Web View', 'UIWebView', [
		bool('scalesPageToFit', 'Scale to Fit'),
		bool('allowsInlineMediaPlayback', 'Allows Inline Playback', { def: true }),
		bool('mediaPlaybackAllowsAirPlay', 'Playback Allows AirPlay', { def: true }),
		bool('mediaPlaybackRequiresUserAction', 'Playback Requires User Action', { def: true }),
		bool('suppressesIncrementalRendering', 'Suppress Incremental Rendering'),
		bool('keyboardDisplayRequiresUserAction', 'Keyboard Requires User Action', { def: true }),
	], { section: 'Pagination', fields: [
		choice('paginationMode', 'Mode', E('unpaginated', 'leftToRight', 'topToBottom', 'bottomToTop', 'rightToLeft'),
			{ def: 'unpaginated', required: true, omitDefault: true }),
		choice('paginationBreakingMode', 'Breaking Mode', E('page', 'column'), { def: 'page', required: true, omitDefault: true }),
		num('pageLength', 'Page Length', { min: 0, def: 0 }),
		num('gapBetweenPages', 'Page Gap', { min: 0, def: 0 }),
	] }, DETECTORS),
	viewController: { label: 'View Controller', uikit: 'UIViewController', identity: IDENTITY_CONTROLLER, sections: [
		{ section: 'View Controller', fields: [
			str('title', 'Title'),
			str('nibName', 'NIB Name'),
			str('interactionActivityTrackingBaseName', 'Activity Name'),
			choice('modalPresentationStyle', 'Presentation', E('automatic', 'fullScreen', 'pageSheet', 'formSheet', 'currentContext', 'custom', 'overFullScreen', 'overCurrentContext', 'popover'), { def: 'automatic' }),
			choice('modalTransitionStyle', 'Transition', E('coverVertical', 'flipHorizontal', 'crossDissolve', 'partialCurl'), { def: 'coverVertical' }),
			bool('definesPresentationContext', 'Defines Context'),
			bool('providesPresentationContextTransitionStyle', 'Provides Context'),
			bool('hidesBottomBarWhenPushed', 'Hide Bottom Bar on Push'),
			bool('extendedLayoutIncludesOpaqueBars', 'Extend Under Opaque Bars'),
			bool('automaticallyAdjustsScrollViewInsets', 'Adjust Scroll View Insets'),
			bool('autoresizesArchivedViewToFullSize', 'Resize View From NIB', { def: true }),
			bool('wantsFullScreenLayout', 'Full-Screen Layout'),
			...['Top', 'Bottom', 'Left', 'Right'].map(edge => bool('extend' + edge, 'Extend Under ' + edge, { attr: edge.toLowerCase(), under: 'edgesForExtendedLayout' })),
		] },
		{ section: 'Preferred Content Size', fields: [
			f('hasPreferredContentSize', 'Use Explicit Size', 'bool', { contentSize: true, key: 'contentSizeForViewInPopover' }),
			...['Width', 'Height'].map(axis => num('preferredContent' + axis, axis, { attr: axis.toLowerCase(), contentAxis: true, path: [['value', 'contentSizeForViewInPopover']], min: 0 })),
		] },
	] },
	navigationController: { label: 'Navigation Controller', uikit: 'UINavigationController', identity: IDENTITY_CONTROLLER, sections: [
		{ section: 'Navigation Controller', fields: [
			bool('navigationBarHidden', 'Hide Navigation Bar'),
			bool('toolbarHidden', 'Hide Toolbar', { def: true }),
			bool('hidesBarsOnSwipe', 'Hide on Swipe'),
			bool('hidesBarsOnTap', 'Hide on Tap'),
			bool('hidesBarsWhenKeyboardAppears', 'Hide When Keyboard Appears'),
			bool('hidesBarsWhenVerticallyCompact', 'Hide When Vertically Compact'),
		] },
	] },
	tabBarController: { label: 'Tab Bar Controller', uikit: 'UITabBarController', identity: IDENTITY_CONTROLLER, sections: [] },
	tableViewController: { label: 'Table View Controller', uikit: 'UITableViewController', identity: IDENTITY_CONTROLLER, sections: [
		{ section: 'Table View Controller', fields: [bool('clearsSelectionOnViewWillAppear', 'Clear Selection on Appearance', { def: true })] },
	] },
	splitViewController: { label: 'Split View Controller', uikit: 'UISplitViewController', identity: IDENTITY_CONTROLLER, sections: [
		{ section: 'Split View Controller', fields: [
			choice('primaryBackgroundStyle', 'Primary Background', E('none', 'sidebar')),
			num('preferredPrimaryColumnWidthFraction', 'Primary Width Fraction', { min: 0, max: 1, step: 0.05 }),
			num('minimumPrimaryColumnWidth', 'Minimum Primary Width', { min: 0 }),
			num('maximumPrimaryColumnWidth', 'Maximum Primary Width', { min: 0 }),
			num('preferredSupplementaryColumnWidthFraction', 'Supplementary Width Fraction', { min: 0, max: 1, step: 0.05 }),
			num('minimumSupplementaryColumnWidth', 'Minimum Supplementary Width', { min: 0 }),
			num('maximumSupplementaryColumnWidth', 'Maximum Supplementary Width', { min: 0 }),
			choice('primaryEdge', 'Primary Edge', E('leading', 'trailing')),
			bool('presentsWithGesture', 'Present With Gesture', { def: true }),
		] },
	] },
	collectionViewController: controller('Collection View Controller', 'UICollectionViewController', [
		bool('clearsSelectionOnViewWillAppear', 'Clear Selection on Appearance', { def: true }),
	]),
	imagePickerController: controller('Image Picker Controller', 'UIImagePickerController', [
		bool('allowsImageEditing', 'Allow Image Editing', { iosOnly: true }),
	]),
	searchDisplayController: { label: 'Search Display Controller', uikit: 'UISearchDisplayController', identity: IDENTITY_VIEW.slice(0, 4),
		sections: [{ section: 'Search Display Controller', fields: [str('searchResultsTitle', 'Results Title', { iosOnly: true })] }] },
	hostingController: controller('Hosting Controller', 'UIHostingController'),
	lookAroundViewController: controller('Look Around View Controller', 'MKLookAroundViewController', [
		bool('navigationEnabled', 'Navigation Enabled'),
		bool('showsRoadLabels', 'Road Labels'),
	]),
	pageViewController: controller('Page View Controller', 'UIPageViewController', [
		choice('transitionStyle', 'Transition Style', E('pageCurl', 'scroll'), { def: 'pageCurl' }),
		choice('navigationOrientation', 'Orientation', E('horizontal', 'vertical')),
		num('pageSpacing', 'Page Spacing', { min: 0, step: 2, def: 0 }),
		choice('spineLocation', 'Spine Location', E('none', 'min', 'mid', 'max')),
		bool('doubleSided', 'Double-Sided'),
	]),
	glkViewController: controller('GLK View Controller', 'GLKViewController', [
		int('preferredFramesPerSecond', 'Frames per Second', { min: 1 }),
		bool('pauseOnWillResignActive', 'Pause When Inactive', { def: true }),
		bool('resumeOnDidBecomeActive', 'Resume When Active', { def: true }),
	]),
	avPlayerViewController: controller('AVPlayer View Controller', 'AVPlayerViewController', [
		bool('showsPlaybackControls', 'Show Playback Controls', { def: true }),
		choice('videoGravity', 'Video Gravity', E('resizeAspect', 'resizeAspectFill', 'resize')),
	]),
	gestureRecognizer: gesture('Custom Gesture Recognizer', 'UIGestureRecognizer'),
	tapGestureRecognizer: gesture('Tap Gesture', 'UITapGestureRecognizer', [int('numberOfTapsRequired', 'Taps', { min: 0, def: 1 }), touches]),
	panGestureRecognizer: gesture('Pan Gesture', 'UIPanGestureRecognizer', pan),
	screenEdgePanGestureRecognizer: gesture('Screen Edge Pan Gesture', 'UIScreenEdgePanGestureRecognizer', [
		...pan, ...['Top', 'Bottom', 'Left', 'Right'].map(side => bool('edge' + side, side + ' Edge', { attr: side.toLowerCase(), path: [['rectEdge', 'edges']] })),
	]),
	swipeGestureRecognizer: gesture('Swipe Gesture', 'UISwipeGestureRecognizer', [choice('direction', 'Direction', E('right', 'left', 'up', 'down'), { def: 'right' }), touches]),
	pinchGestureRecognizer: gesture('Pinch Gesture', 'UIPinchGestureRecognizer', [num('scale', 'Scale', { step: 0.1, def: 1 })]),
	rotationGestureRecognizer: gesture('Rotation Gesture', 'UIRotationGestureRecognizer', [num('rotation', 'Rotation (Degrees)', { def: 0 })]),
	// The unexpected spelling is the tag serialized by Interface Builder.
	pongPressGestureRecognizer: gesture('Long Press Gesture', 'UILongPressGestureRecognizer', [
		int('numberOfTapsRequired', 'Taps', { min: 0, def: 0 }), touches,
		num('minimumPressDuration', 'Minimum Duration (Seconds)', { min: 0, step: 0.1, def: 0.5 }),
		num('allowableMovement', 'Allowable Movement (Points)', { min: 0, def: 10 }),
	]),
	navigationItem: { label: 'Navigation Item', uikit: 'UINavigationItem', identity: IDENTITY_VIEW.slice(0, 4), sections: [
		{ section: 'Navigation Item', fields: [
			str('title', 'Title'),
			str('prompt', 'Prompt', { iosOnly: true }),
			choice('style', 'Style', E('navigator', 'browser', 'editor'), { def: 'navigator', iosOnly: true }),
			choice('largeTitleDisplayMode', 'Large Title', E('automatic', 'always', 'never'), { def: 'automatic', iosOnly: true }),
			bool('leftItemsSupplementBackButton', 'Supplement Back Button', { iosOnly: true }),
			str('customizationIdentifier', 'Customization Identifier', { iosOnly: true, def: '' }),
		] },
	] },
	menu: { label: 'Menu', uikit: 'UIMenu', identity: [str('userLabel', 'Label')], sections: [
		{ section: 'Menu', fields: [
			str('title', 'Title'),
			str('menuIdentifier', 'Identifier', { attr: 'identifier' }),
			menuOption('displayInline', 'Display Inline'),
			menuOption('singleSelection', 'Single Selection'),
			menuOption('destructive', 'Destructive'),
		] },
	] },
	command: { label: 'Command', uikit: 'UICommand', identity: [str('userLabel', 'Label')], sections: [
		{ section: 'Command', fields: [
			str('title', 'Title'),
			str('discoverabilityTitle', 'Discoverability Title'),
			str('propertyListString', 'Property List', { def: '' }),
			choice('localizationMode', 'Localize', E('automatic', 'withoutMirroring', 'never'), { attr: 'localization', required: true }),
			choice('menuElementState', 'State', E('off', 'on', 'mixed'), { def: 'off' }),
			commandAttribute('disabled', 'Disabled'),
			commandAttribute('hidden', 'Hidden'),
			commandAttribute('destructive', 'Destructive'),
		] },
	] },
	commandAlternate: { label: 'Command Alternate', uikit: 'UICommandAlternate', identity: [str('userLabel', 'Label')], sections: [
		{ section: 'Command Alternate', fields: [
			str('title', 'Title', { alternate: true }),
			str('actionName', 'Selector', { alternate: true }),
		] },
		{ section: 'Modifiers', fields: MODIFIERS.map(([id, label, modifierBit]) =>
			bool('modifier' + id, label, { alternate: true, modifierBit, attr: 'modifierFlags' })) },
	] },
	keyCommand: { label: 'Key Command', uikit: 'UIKeyCommand', identity: [str('userLabel', 'Label')], sections: [
		{ section: 'Key Command', fields: [
			str('discoverabilityTitle', 'Title', { keyCommand: true }),
			str('input', 'Key', { keyCommand: true }),
			str('actionName', 'Selector', { keyCommand: true }),
		] },
		{ section: 'Modifiers', fields: MODIFIERS.map(([id, label, modifierBit]) =>
			bool('modifier' + id, label, { keyCommand: true, modifierBit, attr: 'modifierFlags' })) },
	] },
	tabBarItem: { label: 'Tab Bar Item', uikit: 'UITabBarItem', identity: IDENTITY_VIEW.slice(0, 4), sections: [
		{ section: 'Tab Bar Item', fields: [
			str('title', 'Title'),
			...barImages,
			choice('systemItem', 'System Item', E('more', 'favorites', 'featured', 'topRated', 'recents', 'contacts', 'history', 'bookmarks', 'search', 'downloads', 'mostRecent', 'mostViewed'), { optionalEmpty: true }),
			int('tag', 'Tag', { def: 0 }),
			str('selectedImage', 'Selected Image'),
			str('badgeValue', 'Badge'),
			color('badgeColor', 'Badge Color'),
			...barInsets,
			...barOffset('titlePosition', 'Title Position', [], 'titlePositionAdjustment'),
			springLoaded,
			bool('enabled', 'Enabled'),
		] },
	] },
	barButtonItemGroup: { label: 'Bar Button Item Group', uikit: 'UIBarButtonItemGroup', identity: IDENTITY_VIEW.slice(0, 4), sections: [
		{ section: 'Bar Button Item Group', fields: [
			choice('customizationDisposition', 'Disposition', E('fixed', 'movable', 'default', 'optional'), {
				def: 'default', required: true, omitDefault: true, labels: { default: 'Removable', optional: 'Addable' }, iosOnly: true,
			}),
			bool('shouldAlsoShowInOverflow', 'Also Show in Overflow', { iosOnly: true }),
			str('customizationIdentifier', 'Customization Identifier', { iosOnly: true, def: '' }),
		] },
	] },
	barButtonItem: { label: 'Bar Button Item', uikit: 'UIBarButtonItem', identity: IDENTITY_VIEW.slice(0, 4), sections: [
		{ section: 'Bar Button Item', fields: [
			str('title', 'Title'),
			...barImages,
			choice('style', 'Style', E('bordered', 'plain', 'done'), { def: 'bordered' }),
			int('tag', 'Tag', { def: 0 }),
			num('width', 'Width', { min: 0, def: 0 }),
			bool('changesSelectionAsPrimaryAction', 'Toggle Selection on Tap'),
			springLoaded,
			bool('hidden', 'Hidden', { iosOnly: true }),
			color('tintColor', 'Tint'),
			...barInsets,
			choice('systemItem', 'System Item', E('done', 'cancel', 'edit', 'save', 'add', 'flexibleSpace', 'fixedSpace', 'compose', 'reply', 'action', 'organize', 'bookmarks', 'search', 'refresh', 'stop', 'camera', 'trash', 'play', 'pause', 'rewind', 'fastForward', 'undo', 'redo'), { optionalEmpty: true }),
			bool('enabled', 'Enabled'),
		] },
	] },
};

CLASSES.imagePickerController.sections.push(CLASSES.navigationController.sections[0]);
for (const [tag, cls] of Object.entries(CLASSES)) {
	if (tag !== 'viewController' && cls.identity === IDENTITY_CONTROLLER) {
		cls.sections.push(...CLASSES.viewController.sections);
	}
}
// A reference has local identity and presentation overrides, but no local view or simulated size.
CLASSES.viewControllerPlaceholder = {
	label: 'Storyboard Reference', uikit: 'UIViewController', identity: IDENTITY_CONTROLLER,
	sections: [
		{ section: 'Storyboard Reference', fields: [
			str('storyboardName', 'Storyboard'),
			str('referencedIdentifier', 'Referenced ID'),
			str('bundleIdentifier', 'Bundle'),
		] },
		{ section: 'Presentation', fields: CLASSES.viewController.sections[0].fields.filter(field => [
			'title', 'modalPresentationStyle', 'modalTransitionStyle', 'definesPresentationContext',
			'providesPresentationContextTransitionStyle', 'hidesBottomBarWhenPushed',
		].includes(field.id)) },
	],
};
const ITEM_CONTROLLERS = Object.freeze([
	'viewController', 'tableViewController', 'collectionViewController', 'splitViewController',
	'pageViewController', 'avPlayerViewController', 'glkViewController', 'hostingController', 'lookAroundViewController',
]);
const SIMULATED_CONTROLLERS = Object.freeze([...ITEM_CONTROLLERS, 'navigationController', 'tabBarController', 'imagePickerController']);
for (const tag of SIMULATED_CONTROLLERS) {
	CLASSES[tag].sections.push({ section: 'Simulated Metrics', fields: [
		SIZE_MODE,
		...size('freeformSize', 'Freeform', 1),
	] });
}

// The tags that read as another class for the inspector: the generic UIKit view of anything IB does not model here.
const ALIASES = {
	tableViewCellContentView: 'view',
	collectionViewCellContentView: 'view',
	pickerView: 'view',
	containerView: 'view',
	textLayoutView: 'view',
};

// Size fields: priorities (hugging and compression) and the margins switches. Written as attributes of the element.
const SIZE_FIELDS = [
	{ id: 'horizontalHuggingPriority', label: 'Hugging Horizontal', type: 'int', attr: 'horizontalHuggingPriority', min: 1, max: 1000, def: 250 },
	{ id: 'verticalHuggingPriority', label: 'Hugging Vertical', type: 'int', attr: 'verticalHuggingPriority', min: 1, max: 1000, def: 250 },
	{ id: 'horizontalCompressionResistancePriority', label: 'Compression Horizontal', type: 'int', attr: 'horizontalCompressionResistancePriority', min: 1, max: 1000, def: 750 },
	{ id: 'verticalCompressionResistancePriority', label: 'Compression Vertical', type: 'int', attr: 'verticalCompressionResistancePriority', min: 1, max: 1000, def: 750 },
	{ id: 'translatesAutoresizingMaskIntoConstraints', label: 'Autoresizing Mask Constraints', type: 'bool', attr: 'translatesAutoresizingMaskIntoConstraints', def: true },
	{ id: 'preservesSuperviewLayoutMargins', label: 'Preserve Superview Margins', type: 'bool', attr: 'preservesSuperviewLayoutMargins', def: false },
	{ id: 'insetsLayoutMarginsFromSafeArea', label: 'Safe Area Relative Margins', type: 'bool', attr: 'insetsLayoutMarginsFromSafeArea', def: true },
	{ id: 'layoutMarginsFollowReadableWidth', label: 'Readable Width Margins', type: 'bool', attr: 'layoutMarginsFollowReadableWidth', def: false },
	{ id: 'layoutMargins', label: 'Layout Margins', type: 'insets', key: 'directionalLayoutMargins', tag: 'directionalEdgeInsets', fixedKey: 'layoutMargins' },
	...Object.entries({
		flexibleMinX: 'Flexible Left Margin', widthSizable: 'Flexible Width', flexibleMaxX: 'Flexible Right Margin',
		flexibleMinY: 'Flexible Top Margin', heightSizable: 'Flexible Height', flexibleMaxY: 'Flexible Bottom Margin',
	}).map(([id, label]) => bool(id, label, { under: 'autoresizingMask' })),
];


const classOf = tag => Object.hasOwn(CLASSES, tag) ? CLASSES[tag] : Object.hasOwn(ALIASES, tag) ? CLASSES[ALIASES[tag]] : undefined;

/** UIKit class names for tags that share the generic view inspector. */
const UIKIT_NAMES = {
	externalObject: 'Proxy',
	collectionViewCellContentView: 'UIView',
	tableViewCellContentView: 'UIView', pickerView: 'UIPickerView', containerView: 'UIView', textLayoutView: 'UIView',
	keyboardLayoutGuide: 'UIKeyboardLayoutGuide', viewLayoutGuide: 'UILayoutGuide',
};
const uikitName = tag => Object.hasOwn(CLASSES, tag) ? CLASSES[tag].uikit : Object.hasOwn(UIKIT_NAMES, tag) ? UIKIT_NAMES[tag] : `${tag[0].toUpperCase()}${tag.slice(1)}`;
const labelOf = tag => Object.hasOwn(CLASSES, tag) ? CLASSES[tag].label : ['tableViewCellContentView', 'collectionViewCellContentView'].includes(tag) ? 'Content View' : tag.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, c => c.toUpperCase());

// IB drops unsupported properties on --write even when --compile accepts them. Only offer values retained
// inside a size-class variation and reuse the base field's validation and display type.
const VARYING = new Set([
	'hidden', 'preservesSuperviewLayoutMargins', 'insetsLayoutMarginsFromSafeArea', 'layoutMarginsFollowReadableWidth', 'layoutMargins',
	'backgroundColor', 'tintColor', 'font', 'textColor', 'highlightedColor', 'shadowColor', 'background', 'disabledBackground',
	'image', 'highlightedImage', 'minimumValueImage', 'maximumValueImage', 'minimumTrackTintColor', 'maximumTrackTintColor',
	'thumbTintColor', 'onTintColor', 'selectedSegmentTintColor', 'currentPageIndicatorTintColor', 'pageIndicatorTintColor',
	'trackImage', 'progressImage', 'progressTintColor', 'trackTintColor', 'color', 'separatorColor', 'barTintColor',
	'alignment', 'axis', 'baselineRelativeArrangement', 'distribution', 'spacing',
]);
const VARYING_BY_CLASS = new Map();
function varyingFields(tag) {
	const cls = classOf(tag);
	if (!cls) return [];
	if (!VARYING_BY_CLASS.has(cls)) {
		const fields = cls.sections.flatMap(section => section.fields);
		const view = cls.sections.includes(VIEW[0]);
		if (view) fields.push(...SIZE_FIELDS);
		const supported = field => view ? VARYING.has(field.id) && !field.under && !field.state && !field.path : cls.uikit === 'UIBarButtonItem' && field.id === 'tintColor';
		VARYING_BY_CLASS.set(cls, fields.filter(supported));
	}
	return VARYING_BY_CLASS.get(cls);
}

module.exports = { SIZE_FIELDS, CLASSES, classOf, uikitName, labelOf, CONTENT_MODES, CELL_STYLES, varyingFields, ITEM_CONTROLLERS, SIMULATED_CONTROLLERS, barSelection };
