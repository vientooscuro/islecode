'use strict';
// The one way to a notification or a modal: what a file, a log or an error says must not become a link or reorder the
// text around it.

// C0 and C1 controls, soft hyphen, zero width and bidi characters, line separators, tags.
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]|\udb40[\udc00-\udc7f]/g;

// A notification turns [label](command:…) into a link: the space breaks it.
const plain = text => String(text).replace(HIDDEN, c => `\\u{${c.codePointAt(0).toString(16)}}`).replaceAll('](', '] (');
const line = text => plain(String(text).replace(/[\r\n]+/g, ' '));

// `level` is Information, Warning or Error. `options.detail` is a list of lines, each made plain on its own.
function notify(window, level, message, options, ...items) {
	const rest = options ? [{ ...options, detail: options.detail?.map(plain).join('\n\n') }, ...items] : items;
	return window[`show${level}Message`](line(message), ...rest);
}

/** The three show…Message functions of `window` for text from anywhere; line breaks of a modal's detail stay. */
const guarded = window =>
	Object.fromEntries(['showInformationMessage', 'showWarningMessage', 'showErrorMessage'].map(name => [name, (message, ...rest) => {
		const [options] = rest;
		if (typeof options?.detail === 'string') {
			rest[0] = { ...options, detail: options.detail.split('\n').map(plain).join('\n') };
		}
		return window[name](line(message), ...rest);
	}]));

module.exports = { notify, plain, guarded };
