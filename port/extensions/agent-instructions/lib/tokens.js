'use strict';

// No tokenizer is shipped. The estimate counts four ASCII characters as a token, a CJK character as one and any
// other character as half, which is why every count is shown with a ≈.
function estimate(text) {
	let ascii = 0;
	let wide = 0;
	let other = 0;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code < 128) {
			ascii++;
		} else if (code >= 0x2e80 && code <= 0x9fff) {
			wide++;
		} else {
			other++;
		}
	}
	return Math.ceil(ascii / 4 + wide + other / 2);
}

// For files that are listed but never read.
const estimateBytes = bytes => Math.ceil(bytes / 4);

const formatTokens = count => (count < 1000 ? `≈ ${count}` : `≈ ${(count / 1000).toFixed(count < 100_000 ? 1 : 0)}k`);

const formatBytes = bytes => (bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`);

module.exports = { estimate, estimateBytes, formatTokens, formatBytes };
