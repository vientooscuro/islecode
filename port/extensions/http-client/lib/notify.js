'use strict';
// The one way to a notification: what a file or an error says must not become a link or reorder the text around it.

// C0 and C1 controls, soft hyphen, zero width and bidi characters, line separators.
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/g;

// A notification turns [label](command:…) into a link: the space breaks it.
const plain = text => String(text).replace(HIDDEN, c => `\\u{${c.charCodeAt(0).toString(16)}}`).replaceAll('](', '] (');

// `level` is Information, Warning or Error. `options.detail` is a list of lines, each made plain on its own.
function notify(window, level, message, options, ...items) {
	const rest = options ? [{ ...options, detail: options.detail?.map(plain).join('\n\n') }, ...items] : items;
	return window[`show${level}Message`](plain(String(message).replace(/[\r\n]+/g, ' ')), ...rest);
}

module.exports = { notify, plain };
