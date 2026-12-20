'use strict';
// The program output of a debug session (a Mac app, or a device app debugged through SweetPad): DAP `output` events of
// category stdout, stderr or console, joined into lines. The simulator sessions of rscode.xcode reach Frame Budget
// through its observeAppOutput instead.

const DEBUG_TYPES = ['lldb-dap', 'sweetpad-lldb', 'swift', 'swift-lldb', 'lldb'];
const CATEGORIES = new Set(['stdout', 'stderr', 'console']);
const MAX_LINE = 64 * 1024;

function createTracker(onLine) {
	const partial = new Map();
	const push = (stream, text) => {
		const all = (partial.get(stream) ?? '') + text;
		let start = 0;
		for (let end = all.indexOf('\n'); end !== -1; end = all.indexOf('\n', start)) {
			onLine(all.slice(start, end > start && all[end - 1] === '\r' ? end - 1 : end));
			start = end + 1;
		}
		let rest = start ? all.slice(start) : all;
		if (rest.length > MAX_LINE) {
			onLine(rest);
			rest = '';
		}
		if (rest) partial.set(stream, rest);
		else partial.delete(stream);
	};
	const flush = () => {
		for (const rest of partial.values()) onLine(rest);
		partial.clear();
	};
	return {
		onDidSendMessage(message) {
			if (message?.type !== 'event' || message.event !== 'output') return;
			const body = message.body;
			const stream = body?.category ?? 'console';
			if (typeof body?.output === 'string' && body.group !== 'end' && CATEGORIES.has(stream)) push(stream, body.output);
		},
		onExit: flush,
		onWillStopSession: flush,
	};
}

module.exports = { DEBUG_TYPES, createTracker };
