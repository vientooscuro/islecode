'use strict';
// UIKit's system colors as light and dark RGBA (0-1 for the color, alpha last), for the canvas and for the fallback value
// Interface Builder keeps in the document resources. Values are the published iOS ones.
const c = (r, g, b, a = 1) => [r / 255, g / 255, b / 255, a];

const SYSTEM_COLORS = {
	labelColor: [c(0, 0, 0), c(255, 255, 255)],
	secondaryLabelColor: [c(60, 60, 67, 0.6), c(235, 235, 245, 0.6)],
	tertiaryLabelColor: [c(60, 60, 67, 0.3), c(235, 235, 245, 0.3)],
	quaternaryLabelColor: [c(60, 60, 67, 0.18), c(235, 235, 245, 0.16)],
	systemBackgroundColor: [c(255, 255, 255), c(0, 0, 0)],
	secondarySystemBackgroundColor: [c(242, 242, 247), c(28, 28, 30)],
	tertiarySystemBackgroundColor: [c(255, 255, 255), c(44, 44, 46)],
	systemGroupedBackgroundColor: [c(242, 242, 247), c(0, 0, 0)],
	secondarySystemGroupedBackgroundColor: [c(255, 255, 255), c(28, 28, 30)],
	tertiarySystemGroupedBackgroundColor: [c(242, 242, 247), c(44, 44, 46)],
	separatorColor: [c(60, 60, 67, 0.29), c(84, 84, 88, 0.6)],
	opaqueSeparatorColor: [c(198, 198, 200), c(56, 56, 58)],
	linkColor: [c(0, 122, 255), c(9, 132, 255)],
	placeholderTextColor: [c(60, 60, 67, 0.3), c(235, 235, 245, 0.3)],
	systemFillColor: [c(120, 120, 128, 0.2), c(120, 120, 128, 0.36)],
	secondarySystemFillColor: [c(120, 120, 128, 0.16), c(120, 120, 128, 0.32)],
	tertiarySystemFillColor: [c(118, 118, 128, 0.12), c(118, 118, 128, 0.24)],
	quaternarySystemFillColor: [c(116, 116, 128, 0.08), c(118, 118, 128, 0.18)],
	systemRedColor: [c(255, 59, 48), c(255, 69, 58)],
	systemOrangeColor: [c(255, 149, 0), c(255, 159, 10)],
	systemYellowColor: [c(255, 204, 0), c(255, 214, 10)],
	systemGreenColor: [c(52, 199, 89), c(48, 209, 88)],
	systemMintColor: [c(0, 199, 190), c(99, 230, 226)],
	systemTealColor: [c(48, 176, 199), c(64, 200, 224)],
	systemCyanColor: [c(50, 173, 230), c(100, 210, 255)],
	systemBlueColor: [c(0, 122, 255), c(10, 132, 255)],
	systemIndigoColor: [c(88, 86, 214), c(94, 92, 230)],
	systemPurpleColor: [c(175, 82, 222), c(191, 90, 242)],
	systemPinkColor: [c(255, 45, 85), c(255, 55, 95)],
	systemBrownColor: [c(162, 132, 94), c(172, 142, 104)],
	systemGrayColor: [c(142, 142, 147), c(142, 142, 147)],
	systemGray2Color: [c(174, 174, 178), c(99, 99, 102)],
	systemGray3Color: [c(199, 199, 204), c(72, 72, 74)],
	systemGray4Color: [c(209, 209, 214), c(58, 58, 60)],
	systemGray5Color: [c(229, 229, 234), c(44, 44, 46)],
	systemGray6Color: [c(242, 242, 247), c(28, 28, 30)],
	darkTextColor: [c(0, 0, 0), c(0, 0, 0)],
	lightTextColor: [c(255, 255, 255, 0.6), c(255, 255, 255, 0.6)],
	whiteColor: [c(255, 255, 255), c(255, 255, 255)],
	blackColor: [c(0, 0, 0), c(0, 0, 0)],
	groupTableViewBackgroundColor: [c(242, 242, 247), c(0, 0, 0)],
};

const isSystemColor = name => Object.hasOwn(SYSTEM_COLORS, name);

/** The color a descriptor draws as, `dark` picking the dark variant of a system color. */
function resolve(color, dark = false) {
	if (!color) {
		return undefined;
	}
	if (color.kind === 'system' && isSystemColor(color.name)) {
		return SYSTEM_COLORS[color.name][dark ? 1 : 0];
	}
	if (color.kind === 'rgb') {
		return [color.r, color.g, color.b, color.a];
	}
	if (color.kind === 'gray') {
		return [color.w, color.w, color.w, color.a];
	}
	return undefined;
}

module.exports = { SYSTEM_COLORS, isSystemColor, resolve };
