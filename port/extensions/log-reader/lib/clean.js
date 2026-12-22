'use strict';
// Log text is untrusted: everything that reaches a document, a label or Markdown goes through here.

// CSI, OSC (ended by BEL or ST) and two-character escapes.
const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[@-_])/g;
// Controls but tab, then zero width, line separators and bidirectional overrides.
const CONTROLS = /[\x00-\x08\x0a-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g;

const stripAnsi = text => (text.includes('\x1b') ? text.replace(ANSI, '') : text);
const clean = text => stripAnsi(text).replace(CONTROLS, '').replace(/\t/g, '    ');
const oneLine = text => clean(String(text).replace(/\r?\n/g, ' ⏎ '));
const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const escapeMarkdown = text => text.replace(/[\\`*_{}[\]()<>#+\-.!|~]/g, '\\$&');

module.exports = { stripAnsi, clean, oneLine, clip, escapeMarkdown };
