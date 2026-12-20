'use strict';
// rscode.simCamera.*: what the camera plays. Pure: the settings reader and the workspace folder are passed in.
const os = require('node:os');
const path = require('node:path');

const VIDEO_EXTENSIONS = ['mov', 'mp4', 'm4v'];
const ROTATIONS = [0, 90, 180, 270];

/** An absolute path for a setting value: `~`, `${workspaceFolder}` and a path relative to the folder are expanded. */
function resolveVideo(value, folder) {
	if (typeof value !== 'string' || !value.trim()) return '';
	let file = value.trim().replaceAll('${workspaceFolder}', folder ?? '');
	if (file === '~' || file.startsWith('~/')) file = path.join(os.homedir(), file.slice(1));
	if (!path.isAbsolute(file)) {
		if (!folder) return '';
		file = path.join(folder, file);
	}
	return path.normalize(file);
}

function read(get, folder) {
	const fps = Number(get('fps'));
	const rotation = Number(get('rotation'));
	return {
		video: resolveVideo(get('video'), folder),
		loop: get('loop') !== false,
		fps: Number.isFinite(fps) ? Math.min(240, Math.max(0, fps)) : 0,
		mirror: get('mirror') === true,
		rotation: ROTATIONS.includes(rotation) ? rotation : 0,
	};
}

/** Why a video cannot be played, or undefined. `exists` is fs.existsSync's shape. */
function videoProblem(file, exists) {
	if (!file) return 'Choose a video for the simulator camera (rscode.simCamera.video).';
	if (!VIDEO_EXTENSIONS.includes(path.extname(file).slice(1).toLowerCase())) return `${path.basename(file)} is not a .mov, .mp4 or .m4v video.`;
	if (!exists(file)) return `The video ${file} does not exist.`;
	return undefined;
}

module.exports = { VIDEO_EXTENSIONS, ROTATIONS, resolveVideo, read, videoProblem };
