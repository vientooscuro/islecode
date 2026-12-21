'use strict';
// Only send phases from recognized report events. Files, diagnostics and command
// lines belong in the report, never in a window label.
const phases = new Map(Object.entries({
	plan: 'Planning', package: 'Preparing Packages', module: 'Preparing Modules', assets: 'Compiling Assets',
	link: 'Linking', sign: 'Signing', script: 'Running Script', copy: 'Copying', test: 'Running Tests',
}));

function initial(action) {
	return { phase: action === 'Resolve Packages' ? 'Resolving Packages' : action === 'Clean' ? 'Cleaning' : 'Pre-planning' };
}

function stepPhase({ kind, text, status }) {
	if (status) return 'Running Tests';
	if (kind === 'module' && /^(Compile Swift Module|Emit Swift Module|Discover Swift Jobs)\b/.test(text)) return 'Compiling Swift';
	if (kind === 'compile') {
		if (/^Compile Swift\b|\.swift\b/i.test(text)) return 'Compiling Swift';
		if (/\.mm\b/i.test(text)) return 'Compiling Objective-C++';
		if (/\.m\b/i.test(text)) return 'Compiling Objective-C';
		if (/\.(?:cc|cpp)\b/i.test(text)) return 'Compiling C++';
		if (/\.c\b/i.test(text)) return 'Compiling C';
		return 'Compiling';
	}
	if (kind === 'sign' && text === 'Gather Provisioning Inputs') return 'Provisioning';
	if (kind === 'package' && text === 'Resolve Package Graph') return 'Resolving Packages';
	if (kind === 'package' && text === 'Register App') return 'Registering App';
	if (kind === 'package' && text === 'Process Product Packaging') return 'Packaging';
	return phases.get(kind);
}

function measurement({ completed, total, percent }) {
	const result = {};
	if (Number.isInteger(total) && total > 0 && total <= 0xffffffff && Number.isInteger(completed) && completed >= 0 && completed <= total) {
		Object.assign(result, { completed, total });
	}
	if (Number.isFinite(percent) && percent >= 0 && percent <= 100) result.percent = percent;
	if (result.total || result.percent !== undefined) return result;
}

// A trailing update folds bursts from parallel compilers into one title redraw.
// Start, finish and retry bypass the timer, including restoring an older build.
function createTitle(entries, publish) {
	let timer, last;
	function flush() {
		clearTimeout(timer);
		timer = undefined;
		const active = entries.find(entry => entry.progress && entry.info.status === 'running');
		let value;
		if (active) {
			const { id, action, scheme, project } = active.info;
			value = { id, action, scheme: scheme || project || 'Xcode', ...active.progress };
		}
		const key = JSON.stringify(value);
		if (last !== key) {
			last = key;
			publish(value);
		}
	}
	return {
		flush,
		schedule() { timer ??= setTimeout(flush, 100); },
	};
}

module.exports = { createTitle, initial, stepPhase, measurement };
