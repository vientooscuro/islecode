'use strict';
// The Render Compare model both sides run: the extension host (require) and the page (a nonce script that sets
// RenderCompareCore). Pure and synchronous: no DOM, no vscode API, no file.
(function (root, factory) {
	if (typeof module === 'object' && module.exports) module.exports = factory();
	else root.RenderCompareCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
	/** The thresholds a pair passes, as rscode.renderCompare.* settings; null leaves a check out. */
	const DEFAULT_THRESHOLDS = Object.freeze({
		pixelThreshold: 2,
		minPsnr: 40,
		minSsim: 0.99,
		maxDifferentPixels: 0.1,
		maxAbsDifference: null,
		maxMeanAbsDifference: null,
		maxFlicker: null,
	});

	const finite = value => typeof value === 'number' && Number.isFinite(value);

	/** The settings' values, each one checked: a wrong type falls back to the default. */
	function readThresholds(get) {
		const out = {};
		for (const [key, fallback] of Object.entries(DEFAULT_THRESHOLDS)) {
			const value = get(key);
			out[key] = value === null ? null : finite(value) && value >= 0 ? value : fallback;
		}
		out.pixelThreshold = finite(out.pixelThreshold) ? Math.min(255, out.pixelThreshold) : DEFAULT_THRESHOLDS.pixelThreshold;
		return out;
	}

	/**
	 * Whether a pair's metrics pass: `result` is the helper's answer for a picture or `summarizeFrames` of a video.
	 * Returns { status: 'pass' | 'fail' | 'error' | 'pending', reasons: [text] }.
	 */
	function verdict(result, thresholds) {
		if (!result) return { status: 'pending', reasons: [] };
		if (result.error) return { status: 'error', reasons: [result.error] };
		if (result.sizeMismatch) return { status: 'fail', reasons: [`Sizes differ: ${result.a.join(' × ')} and ${result.b.join(' × ')}`] };
		if (result.frames === 0) return { status: 'error', reasons: ['No frames to compare'] };
		const reasons = [];
		const t = thresholds;
		if (finite(t.minPsnr) && finite(result.psnr) && result.psnr < t.minPsnr) reasons.push(`PSNR ${formatPsnr(result)} dB < ${t.minPsnr}`);
		if (finite(t.minSsim) && finite(result.ssim) && result.ssim < t.minSsim) reasons.push(`SSIM ${formatSsim(result.ssim)} < ${t.minSsim}`);
		if (finite(t.maxDifferentPixels) && finite(result.overShare) && result.overShare * 100 > t.maxDifferentPixels) reasons.push(`${formatShare(result.overShare)} of pixels differ > ${t.maxDifferentPixels}%`);
		if (finite(t.maxAbsDifference) && finite(result.maxAbs) && result.maxAbs > t.maxAbsDifference) reasons.push(`Max difference ${formatLevel(result.maxAbs)} > ${t.maxAbsDifference}`);
		if (finite(t.maxMeanAbsDifference) && finite(result.meanAbs) && result.meanAbs > t.maxMeanAbsDifference) reasons.push(`Mean difference ${formatLevel(result.meanAbs)} > ${t.maxMeanAbsDifference}`);
		if (finite(t.maxFlicker) && finite(result.flicker) && result.flicker > t.maxFlicker) reasons.push(`Flicker ${formatLevel(result.flicker)} > ${t.maxFlicker}`);
		return { status: reasons.length ? 'fail' : 'pass', reasons };
	}

	/**
	 * A video's per-frame metrics as one result: the worst frame for each metric (lowest PSNR and SSIM, highest
	 * differences and flicker), their means, and the frames to look at first, worst SSIM then worst PSNR.
	 */
	function summarizeFrames(frames, worstCount = 10) {
		const list = frames.filter(Boolean);
		if (!list.length) return { frames: 0 };
		const values = key => list.map(frame => frame[key]).filter(finite);
		const min = key => (values(key).length ? Math.min(...values(key)) : null);
		const max = key => (values(key).length ? Math.max(...values(key)) : null);
		const mean = key => (values(key).length ? values(key).reduce((sum, value) => sum + value, 0) / values(key).length : null);
		const identical = list.every(frame => frame.identical);
		return {
			frames: list.length,
			identical,
			psnr: min('psnr'),
			meanPsnr: mean('psnr'),
			ssim: min('ssim'),
			meanSsim: mean('ssim'),
			maxAbs: max('maxAbs'),
			meanAbs: mean('meanAbs'),
			overShare: max('overShare'),
			flicker: max('flicker'),
			meanFlicker: mean('flicker'),
			worst: worstFrames(list, worstCount),
		};
	}

	/** Frame indexes, worst first: lowest SSIM, then lowest PSNR, then highest flicker; identical frames last. */
	function worstFrames(frames, count = 10) {
		const score = frame => [frame.identical ? 1 : 0, finite(frame.ssim) ? frame.ssim : 1, finite(frame.psnr) ? frame.psnr : Infinity, -(frame.flicker ?? 0)];
		return frames.filter(frame => frame && !frame.identical).sort((a, b) => {
			const x = score(a), y = score(b);
			for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i];
			return a.frame - b.frame;
		}).slice(0, count).map(frame => frame.frame);
	}

	function formatLevel(value) {
		if (!finite(value)) return '—';
		return Number.isInteger(value) ? String(value) : value >= 10 ? value.toFixed(1) : value.toFixed(3);
	}

	/** PSNR in dB; ∞ for identical pictures, whose error is 0. */
	function formatPsnr(result) {
		if (result?.identical) return '∞';
		return finite(result?.psnr) ? result.psnr.toFixed(2) : '—';
	}

	function formatSsim(value) {
		return finite(value) ? value.toFixed(5) : '—';
	}

	function formatShare(value) {
		if (!finite(value)) return '—';
		const percent = value * 100;
		return percent === 0 ? '0%' : percent >= 1 ? `${percent.toFixed(2)}%` : `${percent.toPrecision(2)}%`;
	}

	/** The folder table's columns: how each sorts and how it reads. */
	const COLUMNS = Object.freeze([
		{ key: 'name', title: 'Pair', value: row => row.name },
		{ key: 'status', title: 'Result', value: row => ({ fail: 0, error: 1, pass: 3, pending: 4 })[row.verdict?.status ?? 'pending'] ?? 2 },
		{ key: 'maxAbs', title: 'Max', value: row => row.result?.maxAbs, format: row => formatLevel(row.result?.maxAbs) },
		{ key: 'meanAbs', title: 'Mean', value: row => row.result?.meanAbs, format: row => formatLevel(row.result?.meanAbs) },
		{ key: 'psnr', title: 'PSNR (dB)', value: row => (row.result?.identical ? Infinity : row.result?.psnr), format: row => (row.result && !row.result.error && !row.result.sizeMismatch ? formatPsnr(row.result) : '—') },
		{ key: 'ssim', title: 'SSIM', value: row => row.result?.ssim, format: row => formatSsim(row.result?.ssim) },
		{ key: 'overShare', title: 'Different', value: row => row.result?.overShare, format: row => formatShare(row.result?.overShare) },
		{ key: 'flicker', title: 'Flicker', value: row => row.result?.flicker, format: row => formatLevel(row.result?.flicker) },
	]);

	/** A sort of the folder's rows by a column; rows without the value go last either way. */
	function sortRows(rows, key, descending) {
		const column = COLUMNS.find(item => item.key === key) ?? COLUMNS[0];
		return [...rows].sort((a, b) => {
			const x = column.value(a), y = column.value(b);
			const missingX = x === undefined || x === null || (typeof x === 'number' && Number.isNaN(x));
			const missingY = y === undefined || y === null || (typeof y === 'number' && Number.isNaN(y));
			if (missingX || missingY) return missingX === missingY ? a.index - b.index : missingX ? 1 : -1;
			const order = typeof x === 'string' ? x.localeCompare(y) : x < y ? -1 : x > y ? 1 : 0;
			return (descending ? -order : order) || a.index - b.index;
		});
	}

	/** Pairs worst first: failed and errors before passed, then by SSIM and PSNR. */
	function worstPairs(rows, count) {
		const rank = row => ({ fail: 0, error: 1 })[row.verdict?.status] ?? 2;
		return [...rows].filter(row => row.result).sort((a, b) => rank(a) - rank(b)
			|| (a.result.ssim ?? 1) - (b.result.ssim ?? 1)
			|| (a.result.identical ? Infinity : a.result.psnr ?? Infinity) - (b.result.identical ? Infinity : b.result.psnr ?? Infinity)
			|| a.index - b.index).slice(0, count);
	}

	/** A heat map color for t in 0...1: black, purple, red, orange, yellow, white. */
	const HEAT = [[0, 0, 0], [80, 18, 123], [182, 54, 121], [251, 136, 97], [252, 253, 191], [255, 255, 255]];
	function heat(t) {
		const x = Math.max(0, Math.min(1, t)) * (HEAT.length - 1);
		const i = Math.min(HEAT.length - 2, Math.floor(x)), f = x - i;
		return HEAT[i].map((value, c) => Math.round(value + (HEAT[i + 1][c] - value) * f));
	}
	const HEAT_TABLE = (() => {
		const table = new Uint8ClampedArray(256 * 3);
		for (let i = 0; i < 256; i++) table.set(heat(i / 255), i * 3);
		return table;
	})();

	/**
	 * The difference picture of two RGBA buffers of the same size. 'luma' maps |ΔY'| (BT.709) through the heat map;
	 * 'channels' shows |ΔR|, |ΔG|, |ΔB| as a color. Differences at or below `threshold` (8-bit levels) are black,
	 * the rest are multiplied by `gain`. Returns the number of pixels over the threshold.
	 */
	function diffPixels(a, b, out, { mode = 'luma', gain = 1, threshold = 0 } = {}) {
		let over = 0;
		const n = Math.min(a.length, b.length, out.length);
		for (let i = 0; i < n; i += 4) {
			const dr = Math.abs(a[i] - b[i]), dg = Math.abs(a[i + 1] - b[i + 1]), db = Math.abs(a[i + 2] - b[i + 2]), da = Math.abs(a[i + 3] - b[i + 3]);
			const m = Math.max(dr, dg, db, da);
			if (m <= threshold) {
				out[i] = 0; out[i + 1] = 0; out[i + 2] = 0; out[i + 3] = 255;
				continue;
			}
			over++;
			if (mode === 'channels') {
				out[i] = Math.min(255, dr * gain); out[i + 1] = Math.min(255, dg * gain); out[i + 2] = Math.min(255, db * gain);
			} else {
				const dy = Math.abs(0.2126 * (a[i] - b[i]) + 0.7152 * (a[i + 1] - b[i + 1]) + 0.0722 * (a[i + 2] - b[i + 2]));
				// A change of alpha or of chroma alone still shows, at its own size.
				const level = Math.min(255, Math.round(Math.max(dy, da, m / 4) * gain)) * 3;
				out[i] = HEAT_TABLE[level]; out[i + 1] = HEAT_TABLE[level + 1]; out[i + 2] = HEAT_TABLE[level + 2];
			}
			out[i + 3] = 255;
		}
		return over;
	}

	/** The zoom that fits a picture of `width` × `height` into the viewport, never above 1. */
	function fitZoom(viewWidth, viewHeight, width, height) {
		if (!(width > 0 && height > 0 && viewWidth > 0 && viewHeight > 0)) return 1;
		return Math.min(1, viewWidth / width, viewHeight / height);
	}

	/** The reduction of the region to ask for at a zoom: the largest power of two at or below 1 / zoom, at least 1. */
	function levelFor(zoom) {
		if (!(zoom > 0) || zoom >= 1) return 1;
		return 2 ** Math.floor(Math.log2(1 / zoom));
	}

	/** The picture's pixels in view, as integers clamped to the picture: { x, y, w, h }. */
	function visibleRect({ zoom, cx, cy }, viewWidth, viewHeight, width, height) {
		const x0 = Math.max(0, Math.floor(cx - viewWidth / 2 / zoom)), y0 = Math.max(0, Math.floor(cy - viewHeight / 2 / zoom));
		const x1 = Math.min(width, Math.ceil(cx + viewWidth / 2 / zoom)), y1 = Math.min(height, Math.ceil(cy + viewHeight / 2 / zoom));
		return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
	}

	/** The picture pixel under a viewport point, or null outside the picture. */
	function pixelAt({ zoom, cx, cy }, viewWidth, viewHeight, px, py, width, height) {
		const x = Math.floor(cx + (px - viewWidth / 2) / zoom), y = Math.floor(cy + (py - viewHeight / 2) / zoom);
		return x >= 0 && y >= 0 && x < width && y < height ? { x, y } : null;
	}

	/** A zoom step that keeps the picture point under (px, py) in place. */
	function zoomAt(view, viewWidth, viewHeight, px, py, zoom) {
		const next = Math.max(1 / 64, Math.min(64, zoom));
		const ix = view.cx + (px - viewWidth / 2) / view.zoom, iy = view.cy + (py - viewHeight / 2) / view.zoom;
		return { zoom: next, cx: ix - (px - viewWidth / 2) / next, cy: iy - (py - viewHeight / 2) / next };
	}

	return {
		DEFAULT_THRESHOLDS, readThresholds, verdict, summarizeFrames, worstFrames, worstPairs, formatLevel, formatPsnr, formatSsim, formatShare,
		COLUMNS, sortRows, heat, diffPixels, fitZoom, levelFor, visibleRect, pixelAt, zoomAt,
	};
});
