'use strict';
// What the inspector can show and edit: per element tag, a list of fields that name where each value lives in the
// document. A field is the only way a webview message reaches an attribute: the page sends a field id, never an
// attribute name, and the value is checked against the field's type (props.js).
//   attr: an XML attribute of the element             color / font: a child element with that key
//   state: a `<state key=...>` of a button            text: a child `<string key=...>`
//   under: the attribute lives on a child element with that key (textInputTraits, accessibility, ...)

const E = (...values) => values;
const f = (id, label, type, extra = {}) => ({ id, label, type, ...extra });
const bool = (id, label, extra) => f(id, label, 'bool', { attr: id, ...extra });
const str = (id, label, extra) => f(id, label, 'string', { attr: id, ...extra });
const num = (id, label, extra) => f(id, label, 'number', { attr: id, ...extra });
const int = (id, label, extra) => f(id, label, 'int', { attr: id, ...extra });
const choice = (id, label, values, extra) => f(id, label, 'enum', { attr: id, values, ...extra });
const color = (id, label, key = id) => f(id, label, 'color', { key });

const CONTENT_MODES = E('scaleToFill', 'scaleAspectFit', 'scaleAspectFill', 'redraw', 'center', 'top', 'bottom', 'left', 'right', 'topLeft', 'topRight', 'bottomLeft', 'bottomRight');
const ALIGNMENTS = E('left', 'center', 'right', 'justified', 'natural');
const BREAKS = E('wordWrap', 'characterWrap', 'clip', 'headTruncation', 'tailTruncation', 'middleTruncation');
const HALIGN = E('center', 'left', 'right', 'fill', 'leading', 'trailing');
const VALIGN = E('center', 'top', 'bottom', 'fill');
const KEYBOARDS = E('default', 'asciiCapable', 'numbersAndPunctuation', 'URL', 'numberPad', 'phonePad', 'namePhonePad', 'emailAddress', 'decimalPad', 'twitter', 'webSearch', 'asciiCapableNumberPad');

const VIEW = [
	{ section: 'Attributes', fields: [
		choice('contentMode', 'Content Mode', CONTENT_MODES),
		int('tag', 'Tag'),
		bool('userInteractionEnabled', 'User Interaction Enabled'),
		bool('multipleTouchEnabled', 'Multiple Touch'),
		num('alpha', 'Alpha', { min: 0, max: 1, step: 0.1 }),
		color('backgroundColor', 'Background'),
		color('tintColor', 'Tint'),
		bool('opaque', 'Opaque'),
		bool('hidden', 'Hidden'),
		bool('clearsContextBeforeDrawing', 'Clears Graphics Context'),
		bool('clipsSubviews', 'Clip to Bounds'),
		bool('autoresizesSubviews', 'Autoresize Subviews'),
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

const CONTROL = [
	{ section: 'Control', fields: [
		bool('enabled', 'Enabled'),
		bool('selected', 'Selected'),
		bool('highlighted', 'Highlighted'),
		choice('contentHorizontalAlignment', 'Horizontal Alignment', HALIGN),
		choice('contentVerticalAlignment', 'Vertical Alignment', VALIGN),
	] },
];

const CLASSES = {
	view: { label: 'View', uikit: 'UIView', identity: IDENTITY_VIEW, sections: VIEW },
	label: { label: 'Label', uikit: 'UILabel', identity: IDENTITY_VIEW, sections: [
		{ section: 'Label', fields: [
			str('text', 'Text'),
			font,
			color('textColor', 'Color'),
			choice('textAlignment', 'Alignment', ALIGNMENTS),
			int('numberOfLines', 'Lines', { min: 0 }),
			choice('lineBreakMode', 'Line Break', BREAKS),
			bool('adjustsFontSizeToFit', 'Autoshrink'),
			num('minimumFontSize', 'Min Font Size', { min: 0 }),
			choice('baselineAdjustment', 'Baseline', E('alignBaselines', 'alignCenters', 'none')),
			bool('enabled', 'Enabled'),
			color('highlightedColor', 'Highlighted'),
		] },
		...VIEW,
	] },
	button: { label: 'Button', uikit: 'UIButton', identity: IDENTITY_VIEW, sections: [
		{ section: 'Button', fields: [
			choice('buttonType', 'Type', E('system', 'custom', 'roundedRect', 'detailDisclosure', 'infoLight', 'infoDark', 'contactAdd')),
			f('title', 'Title', 'string', { state: 'normal', attr: 'title' }),
			f('titleColor', 'Title Color', 'color', { state: 'normal', key: 'titleColor' }),
			f('image', 'Image', 'string', { state: 'normal', attr: 'image' }),
			font,
			choice('lineBreakMode', 'Line Break', BREAKS),
			f('configurationStyle', 'Style', 'enum', { under: 'configuration', attr: 'style', values: E('plain', 'gray', 'tinted', 'filled', 'borderless', 'bordered', 'borderedTinted', 'borderedProminent') }),
			f('configurationTitle', 'Configuration Title', 'string', { under: 'configuration', attr: 'title' }),
			f('configurationSubtitle', 'Subtitle', 'string', { under: 'configuration', attr: 'subtitle' }),
			f('configurationCorner', 'Corner Style', 'enum', { under: 'configuration', attr: 'cornerStyle', values: E('dynamic', 'fixed', 'capsule', 'small', 'medium', 'large') }),
			f('configurationSize', 'Size', 'enum', { under: 'configuration', attr: 'buttonSize', values: E('mini', 'small', 'medium', 'large') }),
			f('configurationPlacement', 'Image Placement', 'enum', { under: 'configuration', attr: 'imagePlacement', values: E('leading', 'trailing', 'top', 'bottom') }),
		] },
		...CONTROL,
		...VIEW,
	] },
	imageView: { label: 'Image View', uikit: 'UIImageView', identity: IDENTITY_VIEW, sections: [
		{ section: 'Image View', fields: [
			str('image', 'Image'),
			str('highlightedImage', 'Highlighted'),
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
			bool('adjustsFontSizeToFit', 'Adjust to Fit'),
			num('minimumFontSize', 'Min Font Size', { min: 0 }),
			f('keyboardType', 'Keyboard', 'enum', { under: 'textInputTraits', attr: 'keyboardType', values: KEYBOARDS }),
			f('secureTextEntry', 'Secure Entry', 'bool', { under: 'textInputTraits', attr: 'secureTextEntry' }),
			f('autocorrectionType', 'Correction', 'enum', { under: 'textInputTraits', attr: 'autocorrectionType', values: E('default', 'no', 'yes') }),
			f('autocapitalizationType', 'Capitalization', 'enum', { under: 'textInputTraits', attr: 'autocapitalizationType', values: E('none', 'words', 'sentences', 'allCharacters') }),
			f('returnKeyType', 'Return Key', 'enum', { under: 'textInputTraits', attr: 'returnKeyType', values: E('default', 'go', 'google', 'join', 'next', 'route', 'search', 'send', 'yahoo', 'done', 'emergencyCall', 'continue') }),
		] },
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
			f('keyboardType', 'Keyboard', 'enum', { under: 'textInputTraits', attr: 'keyboardType', values: KEYBOARDS }),
		] },
		...VIEW,
	] },
	switch: { label: 'Switch', uikit: 'UISwitch', identity: IDENTITY_VIEW, sections: [
		{ section: 'Switch', fields: [
			bool('on', 'State'),
			color('onTintColor', 'On Tint'),
			color('thumbTintColor', 'Thumb Tint'),
			bool('enabled', 'Enabled'),
		] },
		...VIEW,
	] },
	slider: { label: 'Slider', uikit: 'UISlider', identity: IDENTITY_VIEW, sections: [
		{ section: 'Slider', fields: [
			num('value', 'Current'),
			num('minValue', 'Minimum'),
			num('maxValue', 'Maximum'),
			bool('continuous', 'Continuous'),
			color('minimumTrackTintColor', 'Min Track Tint'),
			color('maximumTrackTintColor', 'Max Track Tint'),
			color('thumbTintColor', 'Thumb Tint'),
		] },
		...VIEW,
	] },
	segmentedControl: { label: 'Segmented Control', uikit: 'UISegmentedControl', identity: IDENTITY_VIEW, sections: [
		{ section: 'Segmented Control', fields: [
			int('selectedSegmentIndex', 'Selected Segment', { min: -1 }),
			bool('apportionsSegmentWidthsByContent', 'Size to Content'),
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
			bool('layoutMarginsRelativeArrangement', 'Layout Margins Relative'),
		] },
		...VIEW,
	] },
	scrollView: { label: 'Scroll View', uikit: 'UIScrollView', identity: IDENTITY_VIEW, sections: [
		{ section: 'Scroll View', fields: [
			bool('showsHorizontalScrollIndicator', 'Shows Horizontal Indicator'),
			bool('showsVerticalScrollIndicator', 'Shows Vertical Indicator'),
			bool('bounces', 'Bounces'),
			bool('alwaysBounceVertical', 'Bounce Vertically'),
			bool('alwaysBounceHorizontal', 'Bounce Horizontally'),
			bool('pagingEnabled', 'Paging Enabled'),
			bool('scrollEnabled', 'Scrolling Enabled'),
			choice('keyboardDismissMode', 'Keyboard', E('none', 'onDrag', 'interactive', 'onDragWithAccessory', 'interactiveWithAccessory')),
			num('minimumZoomScale', 'Min Zoom', { min: 0 }),
			num('maximumZoomScale', 'Max Zoom', { min: 0 }),
			choice('contentInsetAdjustmentBehavior', 'Content Insets', E('automatic', 'scrollableAxes', 'never', 'always')),
		] },
		...VIEW,
	] },
	tableView: { label: 'Table View', uikit: 'UITableView', identity: IDENTITY_VIEW, sections: [
		{ section: 'Table View', fields: [
			choice('style', 'Style', E('plain', 'grouped', 'insetGrouped')),
			choice('dataMode', 'Content', E('prototypes', 'static', 'dynamic')),
			choice('separatorStyle', 'Separator', E('default', 'singleLine', 'singleLineEtched', 'none')),
			num('rowHeight', 'Row Height'),
			num('estimatedRowHeight', 'Estimated Row Height'),
			num('sectionHeaderHeight', 'Header Height'),
			num('sectionFooterHeight', 'Footer Height'),
			bool('allowsSelection', 'Selection Allowed'),
			bool('allowsMultipleSelection', 'Multiple Selection'),
			bool('showsHorizontalScrollIndicator', 'Shows Horizontal Indicator'),
			bool('showsVerticalScrollIndicator', 'Shows Vertical Indicator'),
		] },
		...VIEW,
	] },
	collectionView: { label: 'Collection View', uikit: 'UICollectionView', identity: IDENTITY_VIEW, sections: [
		{ section: 'Collection View', fields: [
			choice('dataMode', 'Content', E('prototypes', 'static', 'dynamic')),
			bool('allowsSelection', 'Selection Allowed'),
			bool('allowsMultipleSelection', 'Multiple Selection'),
			bool('showsHorizontalScrollIndicator', 'Shows Horizontal Indicator'),
			bool('showsVerticalScrollIndicator', 'Shows Vertical Indicator'),
		] },
		...VIEW,
	] },
	tableViewCell: { label: 'Table View Cell', uikit: 'UITableViewCell', identity: [...IDENTITY_VIEW], sections: [
		{ section: 'Table View Cell', fields: [
			str('reuseIdentifier', 'Identifier'),
			choice('selectionStyle', 'Selection', E('none', 'blue', 'gray', 'default')),
			choice('accessoryType', 'Accessory', E('none', 'disclosureIndicator', 'detailDisclosureButton', 'checkmark', 'detailButton')),
			num('indentationWidth', 'Indent Width'),
			int('indentationLevel', 'Indent Level'),
			choice('style', 'Style', E('IBUITableViewCellStyleDefault', 'IBUITableViewCellStyleValue1', 'IBUITableViewCellStyleValue2', 'IBUITableViewCellStyleSubtitle')),
			num('rowHeight', 'Row Height'),
		] },
		...VIEW,
	] },
	collectionViewCell: { label: 'Collection View Cell', uikit: 'UICollectionViewCell', identity: [...IDENTITY_VIEW], sections: [
		{ section: 'Collection View Cell', fields: [str('reuseIdentifier', 'Identifier')] },
		...VIEW,
	] },
	pageControl: { label: 'Page Control', uikit: 'UIPageControl', identity: IDENTITY_VIEW, sections: [
		{ section: 'Page Control', fields: [
			int('numberOfPages', 'Pages', { min: 0 }),
			int('currentPage', 'Current Page', { min: 0 }),
			bool('hidesForSinglePage', 'Hides for Single Page'),
			color('pageIndicatorTintColor', 'Tint'),
			color('currentPageIndicatorTintColor', 'Current Page Tint'),
		] },
		...VIEW,
	] },
	progressView: { label: 'Progress View', uikit: 'UIProgressView', identity: IDENTITY_VIEW, sections: [
		{ section: 'Progress View', fields: [
			choice('progressViewStyle', 'Style', E('default', 'bar')),
			num('progress', 'Progress', { min: 0, max: 1, step: 0.1 }),
			color('progressTintColor', 'Progress Tint'),
			color('trackTintColor', 'Track Tint'),
		] },
		...VIEW,
	] },
	activityIndicatorView: { label: 'Activity Indicator View', uikit: 'UIActivityIndicatorView', identity: IDENTITY_VIEW, sections: [
		{ section: 'Activity Indicator View', fields: [
			choice('style', 'Style', E('medium', 'large', 'whiteLarge', 'white', 'gray')),
			bool('animating', 'Animating'),
			bool('hidesWhenStopped', 'Hides When Stopped'),
			color('color', 'Color'),
		] },
		...VIEW,
	] },
	viewController: { label: 'View Controller', uikit: 'UIViewController', identity: IDENTITY_CONTROLLER, sections: [
		{ section: 'View Controller', fields: [
			str('title', 'Title'),
			choice('modalPresentationStyle', 'Presentation', E('automatic', 'fullScreen', 'pageSheet', 'formSheet', 'currentContext', 'overFullScreen', 'overCurrentContext', 'popover')),
			choice('modalTransitionStyle', 'Transition', E('coverVertical', 'flipHorizontal', 'crossDissolve', 'partialCurl')),
			bool('definesPresentationContext', 'Defines Context'),
			bool('providesPresentationContextTransitionStyle', 'Provides Context'),
			bool('hidesBottomBarWhenPushed', 'Hide Bottom Bar on Push'),
			bool('extendedLayoutIncludesOpaqueBars', 'Extend Under Opaque Bars'),
			bool('automaticallyAdjustsScrollViewInsets', 'Adjust Scroll View Insets'),
			bool('modalInPopover', 'Modal in Popover'),
		] },
	] },
	navigationController: { label: 'Navigation Controller', uikit: 'UINavigationController', identity: IDENTITY_CONTROLLER, sections: [
		{ section: 'Navigation Controller', fields: [
			bool('hidesBarsOnSwipe', 'Hide on Swipe'),
			bool('hidesBarsOnTap', 'Hide on Tap'),
			bool('hidesBarsWhenKeyboardAppears', 'Hide When Keyboard Appears'),
			bool('hidesBarsWhenVerticallyCompact', 'Hide When Vertically Compact'),
		] },
	] },
	tabBarController: { label: 'Tab Bar Controller', uikit: 'UITabBarController', identity: IDENTITY_CONTROLLER, sections: [{ section: 'Tab Bar Controller', fields: [] }] },
	splitViewController: { label: 'Split View Controller', uikit: 'UISplitViewController', identity: IDENTITY_CONTROLLER, sections: [
		{ section: 'Split View Controller', fields: [
			choice('displayModeButtonVisibility', 'Display Mode Button', E('automatic', 'always', 'never')),
			choice('primaryBackgroundStyle', 'Primary Background', E('none', 'sidebar')),
			num('preferredPrimaryColumnWidthFraction', 'Primary Width Fraction', { min: 0, max: 1, step: 0.05 }),
		] },
	] },
	navigationItem: { label: 'Navigation Item', uikit: 'UINavigationItem', identity: [str('userLabel', 'Label')], sections: [
		{ section: 'Navigation Item', fields: [
			str('title', 'Title'),
			str('prompt', 'Prompt'),
			choice('largeTitleDisplayMode', 'Large Title', E('automatic', 'always', 'never')),
		] },
	] },
	tabBarItem: { label: 'Tab Bar Item', uikit: 'UITabBarItem', identity: [str('userLabel', 'Label')], sections: [
		{ section: 'Tab Bar Item', fields: [
			str('title', 'Title'),
			str('image', 'Image'),
			choice('systemItem', 'System Item', E('more', 'favorites', 'featured', 'topRated', 'recents', 'contacts', 'history', 'bookmarks', 'search', 'downloads', 'mostRecent', 'mostViewed')),
			int('tag', 'Tag'),
		] },
	] },
	barButtonItem: { label: 'Bar Button Item', uikit: 'UIBarButtonItem', identity: [str('userLabel', 'Label')], sections: [
		{ section: 'Bar Button Item', fields: [
			str('title', 'Title'),
			str('image', 'Image'),
			choice('style', 'Style', E('plain', 'done')),
			choice('systemItem', 'System Item', E('done', 'cancel', 'edit', 'save', 'add', 'flexibleSpace', 'fixedSpace', 'compose', 'reply', 'action', 'organize', 'bookmarks', 'search', 'refresh', 'stop', 'camera', 'trash', 'play', 'pause', 'rewind', 'fastForward', 'undo', 'redo', 'close')),
			bool('enabled', 'Enabled'),
		] },
	] },
};

// The tags that read as another class for the inspector: the generic UIKit view of anything IB does not model here.
const ALIASES = {
	tableViewController: 'viewController',
	collectionViewController: 'viewController',
	pageViewController: 'viewController',
	glkViewController: 'viewController',
	avPlayerViewController: 'viewController',
	tableViewCellContentView: 'view',
	collectionReusableView: 'view',
	navigationBar: 'view',
	toolbar: 'view',
	tabBar: 'view',
	searchBar: 'view',
	datePicker: 'view',
	pickerView: 'view',
	mapView: 'view',
	wkWebView: 'view',
	webView: 'view',
	sceneKitView: 'view',
	stepper: 'view',
	textLayoutView: 'view',
	visualEffectView: 'view',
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
	{ id: 'layoutMargins', label: 'Layout Margins', type: 'insets', key: 'directionalLayoutMargins', tag: 'directionalEdgeInsets' },
];


const classOf = tag => CLASSES[tag] ?? CLASSES[ALIASES[tag]] ?? undefined;

/** The UIKit class name Interface Builder shows for a tag, `View` for anything unknown. */
const UIKIT_NAMES = {
	viewController: 'UIViewController', tableViewController: 'UITableViewController', collectionViewController: 'UICollectionViewController', navigationController: 'UINavigationController',
	tabBarController: 'UITabBarController', splitViewController: 'UISplitViewController', pageViewController: 'UIPageViewController', avPlayerViewController: 'AVPlayerViewController',
	glkViewController: 'GLKViewController', tableViewCellContentView: 'UIView', navigationBar: 'UINavigationBar', toolbar: 'UIToolbar', tabBar: 'UITabBar', searchBar: 'UISearchBar',
	datePicker: 'UIDatePicker', pickerView: 'UIPickerView', mapView: 'MKMapView', wkWebView: 'WKWebView', webView: 'UIWebView', sceneKitView: 'SCNView', stepper: 'UIStepper',
	collectionReusableView: 'UICollectionReusableView', visualEffectView: 'UIVisualEffectView',
};
const uikitName = tag => CLASSES[tag]?.uikit ?? UIKIT_NAMES[tag] ?? `${tag[0].toUpperCase()}${tag.slice(1)}`;
const labelOf = tag => CLASSES[tag]?.label ?? ({ tableViewController: 'Table View Controller', collectionViewController: 'Collection View Controller', wkWebView: 'Web View', mapView: 'Map View', datePicker: 'Date Picker', pickerView: 'Picker View', searchBar: 'Search Bar', navigationBar: 'Navigation Bar', toolbar: 'Toolbar', tabBar: 'Tab Bar', tableViewCellContentView: 'Content View', stepper: 'Stepper', pageViewController: 'Page View Controller', avPlayerViewController: 'AVPlayer View Controller' })[tag] ?? tag.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, c => c.toUpperCase());

module.exports = { SIZE_FIELDS, CLASSES, classOf, uikitName, labelOf, CONTENT_MODES };
