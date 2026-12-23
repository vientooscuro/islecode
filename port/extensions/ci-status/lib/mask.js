'use strict';
// Secrets out of a log before it goes to an agent or the clipboard, as log-reader/lib/mask.js does it for events.
// GitHub masks those it knows, not those a step printed in another form.

const VALUES = [
	// Before the rest, which would take the scheme for the value and leave the secret after it.
	[/(authorization\\*["']?\s{0,4}[:=]\s{0,4}[\[(]?\\*["']?(?:(?:bearer|basic|token|digest|negotiate)\s+)?)[^\s,;&"'}]{8,}/gi, '$1***'],
	[/\b(bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 ***'],
	[/-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----(?:(?!-----BEGIN )[\s\S])*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$(?![\s\S]))/g, '***'],
	[/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, '***'],
	[/\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{16,}/g, '***'],
	[/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '***'],
	[/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '***'],
	[/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, '***'],
	[/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '***'],
	[/\bAIza[A-Za-z0-9_-]{30,}/g, '***'],
	[/(:\/\/[^\s/:@]{0,200}):[^\s/@]+@/g, '$1:***@'],
	// A bare `token:` is what compilers say of a syntax error, so that word needs a name around it, a quote or `=`.
	[/((?:password|passwd|pwd|secret|[-_]token|token[-_][A-Za-z0-9]{1,20}|token["']|token(?==)|api[-_]?key|authorization|cookie|private[-_]?key|credential|signature)[A-Za-z0-9_-]{0,20}["']?\s{0,4}[:=]\s{0,4})("[^"\n]*"|'[^'\n]*'|(?!(?:bearer|basic|token|digest|negotiate)\s+\*\*\*)(?:(?:bearer|basic|token|digest|negotiate)\s+)?[^\s,;&"'}]+)/gi, '$1***'],
	// Last, so that in `Token DB_PASSWORD="..."` it does not take the name for the value. The schemes are words too:
	// "Basic information" stays, as no letter in it but the first is upper case.
	[/\b((?:[Bb]asic|BASIC|[Tt]oken|TOKEN|[Dd]igest|DIGEST|[Nn]egotiate|NEGOTIATE)\s+)([A-Za-z0-9._~+/=-]{8,})/g, (match, scheme, value) => (/[A-Z0-9=+/]/.test(value.slice(1)) ? `${scheme}***` : match)],
];

const maskText = text => VALUES.reduce((result, [pattern, to]) => result.replace(pattern, to), text);

module.exports = { maskText };
