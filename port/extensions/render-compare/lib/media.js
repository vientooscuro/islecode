'use strict';
// Which files Render Compare opens, by extension: what ImageIO and AVFoundation decode on macOS.
const path = require('node:path');

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.heic', '.heif', '.avif', '.tif', '.tiff', '.bmp', '.gif', '.webp', '.exr', '.dng', '.jxl', '.tga', '.psd']);
const VIDEO_EXTENSIONS = new Set(['.mov', '.mp4', '.m4v', '.3gp']);

/** 'image', 'video' or undefined for a file path. */
function kindOf(file) {
	const extension = path.extname(file).toLowerCase();
	return IMAGE_EXTENSIONS.has(extension) ? 'image' : VIDEO_EXTENSIONS.has(extension) ? 'video' : undefined;
}

module.exports = { IMAGE_EXTENSIONS, VIDEO_EXTENSIONS, kindOf };
