// Reference metrics, written straight from their definitions and independent of the helper's banded code:
// PSNR as ffmpeg's psnr filter and every textbook defines it, SSIM as Wang, Bovik, Sheikh and Simoncelli (2004) and
// their ssim_index.m, which scikit-image's structural_similarity reproduces with gaussian_weights=True, sigma=1.5,
// use_sample_covariance=False and data_range=255: an 11 × 11 Gaussian window, the mean over the positions where the
// window fits, K1 = 0.01, K2 = 0.03, L = 255.

export const LUMA = [0.2126, 0.7152, 0.0722];

/** PSNR in dB over R, G and B of two RGBA buffers; Infinity when equal. */
export function psnr(a: Uint8Array, b: Uint8Array) {
	let sum = 0, count = 0;
	for (let i = 0; i < a.length; i += 4) {
		for (let c = 0; c < 3; c++) {
			const d = a[i + c] - b[i + c];
			sum += d * d;
			count++;
		}
	}
	const mse = sum / count;
	return mse === 0 ? Infinity : 10 * Math.log10((255 * 255) / mse);
}

export function luma(rgba: Uint8Array) {
	const out = new Float64Array(rgba.length / 4);
	for (let i = 0; i < out.length; i++) out[i] = LUMA[0] * rgba[i * 4] + LUMA[1] * rgba[i * 4 + 1] + LUMA[2] * rgba[i * 4 + 2];
	return out;
}

/** Mean SSIM of two planes of width × height, by direct 2D weighted sums over each window. */
export function ssim(x: Float64Array, y: Float64Array, width: number, height: number) {
	const radius = 5, sigma = 1.5;
	const w1 = Array.from({ length: 2 * radius + 1 }, (_, i) => Math.exp(-((i - radius) ** 2) / (2 * sigma * sigma)));
	const total = w1.reduce((s, v) => s + v, 0);
	const w = w1.map(v => v / total);
	const c1 = (0.01 * 255) ** 2, c2 = (0.03 * 255) ** 2;
	let sum = 0, count = 0;
	for (let cy = radius; cy < height - radius; cy++) {
		for (let cx = radius; cx < width - radius; cx++) {
			let mx = 0, my = 0, xx = 0, yy = 0, xy = 0;
			for (let dy = -radius; dy <= radius; dy++) {
				for (let dx = -radius; dx <= radius; dx++) {
					const weight = w[dy + radius] * w[dx + radius];
					const i = (cy + dy) * width + cx + dx;
					mx += weight * x[i];
					my += weight * y[i];
					xx += weight * x[i] * x[i];
					yy += weight * y[i] * y[i];
					xy += weight * x[i] * y[i];
				}
			}
			const vx = xx - mx * mx, vy = yy - my * my, cov = xy - mx * my;
			sum += ((2 * mx * my + c1) * (2 * cov + c2)) / ((mx * mx + my * my + c1) * (vx + vy + c2));
			count++;
		}
	}
	return sum / count;
}

/** A deterministic picture: gradients and noise from a small linear congruential generator. */
export function texture(width: number, height: number, seed = 1) {
	let state = seed >>> 0;
	const random = () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32);
	const pixels = new Uint8Array(width * height * 4);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const i = (y * width + x) * 4;
			pixels[i] = Math.min(255, Math.round((x / width) * 200 + random() * 40));
			pixels[i + 1] = Math.min(255, Math.round((y / height) * 200 + random() * 40));
			pixels[i + 2] = Math.min(255, Math.round(((x + y) % 32) * 6 + random() * 30));
			pixels[i + 3] = 255;
		}
	}
	return pixels;
}
