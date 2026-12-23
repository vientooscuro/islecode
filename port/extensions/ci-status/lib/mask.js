'use strict';
// Secrets out of a log before it goes to an agent or the clipboard, as log-reader/lib/mask.js does it for events.
// GitHub masks those it knows, not those a step printed in another form.

const VALUES = [
	// The order matters, `agent-workspace/test/secrets.js` has the examples. A key goes first, also one that was cut off:
	// the rule for named values would take its first line for the value.
	[/-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----(?:(?!-----BEGIN )[\s\S])*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|(?=-----BEGIN )|$)/g, '***'],
	// Named values. A bare `token:` is what compilers say of a syntax error, so that word needs a name around it, a
	// quote, `=` or a value with a digit. The value is no header of its own.
	[/((?:password|passwd|pwd|secret|[-_]token|token[-_][A-Za-z0-9]{1,20}|token["']|token(?==)|token(?=:\s{0,4}(?=[A-Za-z0-9._~+/=-]{8})[A-Za-z._~+/=-]{0,40}[0-9])|api[-_]?key|cookie|private[-_]?key|credential|signature)[A-Za-z0-9_-]{0,20}["']?\s{0,4}[:=]\s{0,4})("[^"\n]*"|'[^'\n]*'|(?!authorization[A-Za-z0-9_-]{0,20}\\*["']?\s{0,4}[:=])(?:(?:bearer|basic|token|digest|negotiate)\s+)?[^\s,;&"'}]+)/gi, '$1***'],
	// The header, then what it leaves: a quoted value of more words, a short one.
	[/(authorization\\*["']?\s{0,4}[:=]\s{0,4}[\[(]?\\*["']?(?:(?:bearer|basic|token|digest|negotiate)\s+)?)[^\s,;&"'}]{8,}/gi, '$1***'],
	[/(authorization[A-Za-z0-9_-]{0,20}["']?\s{0,4}[:=]\s{0,4})("[^"\n]*"|'[^'\n]*'|(?!(?:bearer|basic|token|digest|negotiate)\s+\*\*\*)(?:(?:bearer|basic|token|digest|negotiate)\s+)?[^\s,;&"'}]+)/gi, '$1***'],
	[/\b(bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 ***'],
	[/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, '***'],
	[/\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{16,}/g, '***'],
	[/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '***'],
	[/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '***'],
	[/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, '***'],
	[/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '***'],
	[/\bAIza[A-Za-z0-9_-]{30,}/g, '***'],
	[/(:\/\/[^\s/:@]{0,200}):[^\s/@]+@/g, '$1:***@'],
	// A scheme without a header. The schemes are words too: "Basic information" stays, as no letter in it but the first
	// is upper case.
	[/\b((?:[Bb]asic|BASIC|[Tt]oken|TOKEN|[Dd]igest|DIGEST|[Nn]egotiate|NEGOTIATE)\s+)([A-Za-z0-9._~+/=-]{8,})/g, (match, scheme, value) => (/[A-Z0-9=+/]/.test(value.slice(1)) ? `${scheme}***` : match)],
];

const maskText = text => VALUES.reduce((result, [pattern, to]) => result.replace(pattern, to), text);

module.exports = { maskText };
