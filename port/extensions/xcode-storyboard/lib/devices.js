'use strict';
// Interface Builder's device ids: the screen in points and the simulator model that has it. A document's frames are saved for
// its device, so a true rendering needs a simulator of the same screen (same safe area).
const DEVICES = {
	retina4_0: { name: 'iPhone SE (1st generation)', width: 320, height: 568, type: 'iPhone-SE-1st-generation' },
	retina4_7: { name: 'iPhone SE (3rd generation)', width: 375, height: 667, type: 'iPhone-SE-3rd-generation' },
	retina5_5: { name: 'iPhone 8 Plus', width: 414, height: 736, type: 'iPhone-8-Plus' },
	retina5_9: { name: 'iPhone 11 Pro', width: 375, height: 812, type: 'iPhone-11-Pro' },
	retina6_0: { name: 'iPhone 14', width: 390, height: 844, type: 'iPhone-14' },
	retina6_1: { name: 'iPhone 11', width: 414, height: 896, type: 'iPhone-11' },
	retina6_12: { name: 'iPhone 16', width: 393, height: 852, type: 'iPhone-16' },
	retina6_3: { name: 'iPhone 16 Pro', width: 402, height: 874, type: 'iPhone-16-Pro' },
	retina6_5: { name: 'iPhone 11 Pro Max', width: 414, height: 896, type: 'iPhone-11-Pro-Max' },
	retina6_7: { name: 'iPhone 14 Plus', width: 428, height: 926, type: 'iPhone-14-Plus' },
	retina6_69: { name: 'iPhone 16 Plus', width: 430, height: 932, type: 'iPhone-16-Plus' },
	retina6_9: { name: 'iPhone 16 Pro Max', width: 440, height: 956, type: 'iPhone-16-Pro-Max' },
	ipad9_7: { name: 'iPad (9.7-inch)', width: 768, height: 1024, type: 'iPad-Air--5th-generation-', ipad: true },
	ipad10_2: { name: 'iPad (10.2-inch)', width: 810, height: 1080, type: 'iPad--10th-generation-', ipad: true },
	ipad10_5: { name: 'iPad Pro (10.5-inch)', width: 834, height: 1112, type: 'iPad-Pro--11-inch---4th-generation-', ipad: true },
	ipad11_0: { name: 'iPad Pro (11-inch)', width: 834, height: 1194, type: 'iPad-Pro-11-inch--M4-', ipad: true },
	ipad12_9: { name: 'iPad Pro (12.9-inch)', width: 1024, height: 1366, type: 'iPad-Pro-13-inch--M4-', ipad: true },
};
const DEFAULT = 'retina6_12';

/** The screen of a device id in the orientation given, falling back to the default phone for an id this table lacks. */
function screenOf(id, orientation = 'portrait') {
	const device = DEVICES[id] ?? DEVICES[DEFAULT];
	const landscape = orientation === 'landscape';
	return { id: DEVICES[id] ? id : DEFAULT, name: device.name, type: device.type, ipad: Boolean(device.ipad), width: landscape ? device.height : device.width, height: landscape ? device.width : device.height };
}

const list = () => Object.entries(DEVICES).map(([id, device]) => ({ id, name: device.name, width: device.width, height: device.height }));

module.exports = { DEVICES, DEFAULT, screenOf, list };
