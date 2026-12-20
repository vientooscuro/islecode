'use strict';
// New documents, written the way Interface Builder writes an empty one.
const xml = require('./xml');
const { newId } = require('./format');

const HEAD = '<?xml version="1.0" encoding="UTF-8"?>\n';
const NAME = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,63}$/;

const checkName = name => {
	if (typeof name !== 'string' || !NAME.test(name)) {
		throw new Error('A name has letters, digits, spaces, dashes and underscores, and starts with a letter or digit.');
	}
	return name;
};

function newStoryboard(pick) {
	const used = new Set();
	const id = () => newId(used);
	const [vc, view, safe, scene] = [id(), id(), id(), id()];
	const spec = {
		name: 'document',
		attrs: [['type', 'com.apple.InterfaceBuilder3.CocoaTouch.Storyboard.XIB'], ['version', '3.0'], ['toolsVersion', '22505'], ['targetRuntime', 'iOS.CocoaTouch'], ['propertyAccessControl', 'none'], ['useAutolayout', 'YES'], ['useTraitCollections', 'YES'], ['useSafeAreas', 'YES'], ['colorMatched', 'YES'], ['initialViewController', vc]],
		kids: [
			{ name: 'device', attrs: [['id', 'retina6_12'], ['orientation', 'portrait'], ['appearance', 'light']] },
			{ name: 'dependencies', kids: [{ name: 'deployment', attrs: [['identifier', 'iOS']] }, { name: 'plugIn', attrs: [['identifier', 'com.apple.InterfaceBuilder.IBCocoaTouchPlugin'], ['version', '22504']] }, { name: 'capability', attrs: [['name', 'Safe area layout guides'], ['minToolsVersion', '9.0']] }, { name: 'capability', attrs: [['name', 'System colors in document resources'], ['minToolsVersion', '11.0']] }, { name: 'capability', attrs: [['name', 'documents saved in the Xcode 8 format'], ['minToolsVersion', '8.0']] }] },
			{ name: 'scenes', kids: [
				'<!--View Controller-->',
				{ name: 'scene', attrs: [['sceneID', scene]], kids: [{ name: 'objects', kids: [
					{ name: 'viewController', attrs: [['id', vc], ['sceneMemberID', 'viewController']], kids: [
						{ name: 'view', attrs: [['key', 'view'], ['contentMode', 'scaleToFill'], ['id', view]], kids: [
							{ name: 'rect', attrs: [['key', 'frame'], ['x', '0.0'], ['y', '0.0'], ['width', '393'], ['height', '852']] },
							{ name: 'autoresizingMask', attrs: [['key', 'autoresizingMask'], ['widthSizable', 'YES'], ['heightSizable', 'YES']] },
							{ name: 'viewLayoutGuide', attrs: [['key', 'safeArea'], ['id', safe]] },
							{ name: 'color', attrs: [['key', 'backgroundColor'], ['systemColor', 'systemBackgroundColor']] },
						] },
					] },
					{ name: 'placeholder', attrs: [['placeholderIdentifier', 'IBFirstResponder'], ['id', id()], ['userLabel', 'First Responder'], ['sceneMemberID', 'firstResponder']] },
				] }, { name: 'point', attrs: [['key', 'canvasLocation'], ['x', '0.0'], ['y', '0.0']] }] },
			] },
			{ name: 'resources', kids: [{ name: 'systemColor', attrs: [['name', 'systemBackgroundColor']], kids: [{ name: 'color', attrs: [['white', '1'], ['alpha', '1'], ['colorSpace', 'custom'], ['customColorSpace', 'genericGamma22GrayColorSpace']] }] }] },
		],
	};
	void pick;
	return HEAD + xml.render(spec, '') + '\n';
}

function newXib() {
	const used = new Set();
	const id = () => newId(used);
	const spec = {
		name: 'document',
		attrs: [['type', 'com.apple.InterfaceBuilder3.CocoaTouch.XIB'], ['version', '3.0'], ['toolsVersion', '22505'], ['targetRuntime', 'iOS.CocoaTouch'], ['propertyAccessControl', 'none'], ['useAutolayout', 'YES'], ['useTraitCollections', 'YES'], ['useSafeAreas', 'YES'], ['colorMatched', 'YES']],
		kids: [
			{ name: 'device', attrs: [['id', 'retina6_12'], ['orientation', 'portrait'], ['appearance', 'light']] },
			{ name: 'dependencies', kids: [{ name: 'deployment', attrs: [['identifier', 'iOS']] }, { name: 'plugIn', attrs: [['identifier', 'com.apple.InterfaceBuilder.IBCocoaTouchPlugin'], ['version', '22504']] }, { name: 'capability', attrs: [['name', 'Safe area layout guides'], ['minToolsVersion', '9.0']] }, { name: 'capability', attrs: [['name', 'documents saved in the Xcode 8 format'], ['minToolsVersion', '8.0']] }] },
			{ name: 'objects', kids: [
				{ name: 'placeholder', attrs: [['placeholderIdentifier', 'IBFilesOwner'], ['id', '-1'], ['userLabel', "File's Owner"]] },
				{ name: 'placeholder', attrs: [['placeholderIdentifier', 'IBFirstResponder'], ['id', '-2'], ['customClass', 'UIResponder']] },
				{ name: 'view', attrs: [['contentMode', 'scaleToFill'], ['id', id()]], kids: [
					{ name: 'rect', attrs: [['key', 'frame'], ['x', '0.0'], ['y', '0.0'], ['width', '320'], ['height', '120']] },
					{ name: 'autoresizingMask', attrs: [['key', 'autoresizingMask'], ['widthSizable', 'YES'], ['heightSizable', 'YES']] },
					{ name: 'viewLayoutGuide', attrs: [['key', 'safeArea'], ['id', id()]] },
					{ name: 'color', attrs: [['key', 'backgroundColor'], ['white', '1'], ['alpha', '1'], ['colorSpace', 'custom'], ['customColorSpace', 'genericGamma22GrayColorSpace']] },
					{ name: 'freeformSimulatedSizeMetrics', attrs: [['key', 'simulatedDestinationMetrics']] },
					{ name: 'point', attrs: [['key', 'canvasLocation'], ['x', '140'], ['y', '-100']] },
				] },
			] },
		],
	};
	return HEAD + xml.render(spec, '') + '\n';
}

module.exports = { newStoryboard, newXib, checkName };
