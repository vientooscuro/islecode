'use strict';
// The object library: what Interface Builder writes for a view dropped on a canvas that uses Autoresizing (fixed frame).
// Each template returns an element spec for xml.render, with fresh ids from `id()`.
const { rectAttrs } = require('./format');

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

const KINDS = Object.keys(TEMPLATES);

/** A template with its frame placed at `at` (x, y in the parent). */
function make(kind, id, at) {
	const spec = TEMPLATES[kind](id);
	const frame = spec.kids.find(kid => kid.name === 'rect');
	frame.attrs = [['key', 'frame'], ...rectAttrs(frameOf(kind, at))];
	return spec;
}

module.exports = { KINDS, make, SIZES };
