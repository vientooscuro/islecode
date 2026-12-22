'use strict';
// The causes of a failed job from its raw log (`gh api .../actions/jobs/<id>/logs`), read line by line: only the
// found errors and a short tail are kept, so a log of any size costs the same memory. The log is untrusted text:
// colors and control characters go before anything reads it.

const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[@-_])/g;
// C0, C1, zero-width and bidirectional controls; the tab stays.
const CONTROL = /[\x00-\x08\x0a-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const TIMESTAMP = /^\ufeff?(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.\d+)?Z ?/;

const MAX_LINE = 2000;
const MAX_MESSAGE = 300;
const MAX_FOUND = 40;
const TAIL = 20;
const PENDING_LINES = 30;
const MAX_CAUSES = 5;

/** `{ time, text }` of a log line: the timestamp to the second, and the text without colors and controls. */
function cleanLine(raw) {
	let line = raw.length > MAX_LINE * 4 ? raw.slice(0, MAX_LINE * 4) : raw;
	let time;
	const stamp = TIMESTAMP.exec(line);
	if (stamp) {
		time = stamp[1];
		line = line.slice(stamp[0].length);
	}
	line = line.replace(/\r+$/, '');
	// A progress line redraws itself after a carriage return: the last drawing counts.
	const redraw = line.lastIndexOf('\r');
	if (redraw >= 0) {
		line = line.slice(redraw + 1);
	}
	line = line.replace(ANSI, '').replace(CONTROL, '');
	return { time, text: line.length > MAX_LINE ? line.slice(0, MAX_LINE) : line };
}

const RANK = { compile: 0, test: 1, lint: 2, warning: 3, annotation: 4, log: 5 };

const NOISE = [
	/^\s*$/,
	/^##\[/,
	/\d{1,3}(?:\.\d+)?%|[━█▏▎▍▌▋▊▉░▒▓]{3,}|\[[=#>. -]{8,}\]/,
	/^\s*(?:Compiling|Checking|Downloading|Downloaded|Fetching|Resolving|Unpacking|Installing|Updating|Locking|Get:\d|Hit:\d|Reading package|Progress:)\b/,
	/\b(?:retrying|retry \d|attempt \d+ (?:of|\/) ?\d+)/i,
	/^\s*[-=_*.]{3,}\s*$/,
	/^\[command\]|^Post job cleanup|^Cleaning up orphan processes/,
	/^\s*(?:\[?ELIFECYCLE|npm (?:ERR!|error)|yarn run v|error Command failed)/,
];
const ERRORISH = /error|fail|fatal|panic|denied|not found|cannot|can't|undefined|exception|missing|invalid/i;

// The code is rustc's `E0308` or a lint tool's own.
const RUST_HEAD = /^\s*error(?:\[[^\]\s]+\])?: (.+)$/;
const RUST_WARNING = /^\s*warning(?:\[[^\]\s]+\])?: (.+)$/;
// cargo nextest names a test that failed or hung.
const NEXTEST = /^\s*(?:FAIL|TIMEOUT|SIGSEGV|SIGABRT) \[\s*[\d.]+s\]\s+(?:\([\s\d/]+\)\s+)?(.+)$/;
// tstyche and Node print `Error: ...` and the place in a frame below.
const PLAIN_ERROR = /^Error: (.+)$/;
const PY_RAISED = /^E\s+(\w*(?:Error|Exception|Warning): .*)$/;
const RUST_SUMMARY = /^(?:could not compile|aborting due to|process didn't exit|test failed, to rerun|\d+ targets? failed|.*previous errors?)/;
const RUFF_HEAD = /^([A-Z]{1,4}\d{3,4})(?: \[\*\])? (.+)$/;
const ARROW = /^\s*--> (.+?):(\d+):(\d+)\s*$/;
const PANIC = /^thread '(.*?)'(?: \(\d+\))? panicked at (?:'(.*)', )?(.+?):(\d+):(\d+):?$/;
const TSC = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.+)$/;
const TSC_PRETTY = /^(.+?):(\d+):(\d+) - error (TS\d+): (.+)$/;
const MAVEN = /^\[ERROR\] (.+?\.(?:java|kt|scala)):\[(\d+),(\d+)\] (.+)$/;
const KOTLIN = /^e: (?:file:\/\/)?(.+?\.kts?):(?: \((\d+), (\d+)\):|(\d+):(\d+):?) (.+)$/;
const COLON_ERROR = /^(.+?\.[A-Za-z0-9+]{1,8}):(\d+):(?:(\d+):)? (?:fatal )?error: (.+)$/;
const SWIFT_TESTING = /Test (.+?) recorded an issue at (.+?):(\d+):(\d+): (.+)$/;
const GO_ERROR = /^(?:vet: )?([^\s:]+\.go):(\d+):(\d+): (.+)$/;
const PY_LINT = /^([^\s:]+\.pyi?):(\d+):(\d+): ([A-Z]+\d+ .+)$/;
const ESLINT_FILE = /^((?:[A-Za-z]:)?[^\s:]+\.(?:[cm]?[jt]sx?|vue|svelte))$/;
const ESLINT_ROW = /^\s+(\d+):(\d+)\s+error\s+(.+?)(?:\s{2,}([@\w/-]+))?$/;
const GO_FAIL = /^\s*--- FAIL: (\S+)/;
const GO_PASS = /^\s*--- (?:PASS|SKIP): |^=== RUN /;
const GO_LOG = /^\s+([\w./-]+_test\.go):(\d+): (.*)$/;
const GO_PANIC = /^panic: (.+)$/;
const GO_FRAME = /^\s+(\/.+\.go):(\d+)(?: \+0x[0-9a-f]+)?$/;
const PY_AT = /^([^\s:]+\.py):(\d+): /;
const PY_FAILED = /^(?:FAILED|ERROR) ([^\s:]+\.py)(?:::(\S+))?(?: - (.*))?$/;
const JEST_HEAD = /^\s*● (?!Console)(.+)$/;
const JS_FRAME = /^\s*at (?:.*?\()?([^\s()]+\.[cm]?[jt]sx?):(\d+):(\d+)\)?$/;
const VITEST_HEAD = /^\s*FAIL\s+([^\s>]+\.[cm]?[jt]sx?)(?: > (.+))?$/;
const VITEST_FRAME = /^\s*❯ (?:\S+ )?([^\s:]+\.[cm]?[jt]sx?):(\d+):(\d+)/;
const GRADLE_HEAD = /^(\S+(?: \S+)?) > (.+?) FAILED$/;
const GRADLE_AT = /^\s+([\w.$]+?(?:Error|Exception|Failure))(?::\s*(.*?))? at (\w+\.(?:java|kt)):(\d+)$/;
const SUREFIRE = /^\[ERROR\]\s+([A-Za-z_][\w$]*(?:\.[\w$]+)*)\.(\w+):(\d+) (.+)$/;
const ANNOTATION = /^##\[error\](.*)$/;
const EXIT = /^(?:Process completed|The process .+ failed) with exit code (\d+)/;

class Extractor {
	/** `step` is the failed step of the jobs API, whose times bound the lines read; absent reads all. */
	constructor(step) {
		const second = time => (Number.isFinite(time) ? new Date(time).toISOString().slice(0, 19) : undefined);
		this.from = second(step?.startedAt);
		this.to = second(step?.completedAt);
		this.done = false;
		this.header = false;
		this.exitCode = undefined;
		this.reset();
	}

	reset() {
		this.found = [];
		this.keys = new Set();
		this.tail = [];
		this.sawError = false;
		this.pending = undefined;
		this.eslintFile = undefined;
		this.goLog = undefined;
		this.pyLines = new Map();
		this.pyFrame = undefined;
	}

	push(raw) {
		if (this.done) {
			return;
		}
		const { time, text } = cleanLine(raw);
		if (time && ((this.from && time < this.from) || (this.to && time > this.to))) {
			return;
		}
		if (text.startsWith('##[group]Run ')) {
			// A step that reported an error is over once the next one starts.
			if (this.sawError) {
				this.finish();
			} else {
				this.reset();
				this.header = true;
			}
			return;
		}
		if (this.header) {
			// The group echoes the script, which may well hold the word error.
			this.header = !text.startsWith('##[endgroup]');
			return;
		}
		if (text.startsWith('Post job cleanup')) {
			this.finish();
			return;
		}
		const annotation = ANNOTATION.exec(text);
		if (annotation) {
			this.sawError = true;
			const exit = EXIT.exec(annotation[1]);
			if (exit) {
				this.exitCode = Number(exit[1]);
			} else if (!/^The operation was canceled/.test(annotation[1])) {
				this.match(annotation[1]);
				this.add('annotation', annotation[1]);
			}
			return;
		}
		if (!NOISE.some(pattern => pattern.test(text))) {
			this.tail.push(text);
			if (this.tail.length > TAIL) {
				this.tail.shift();
			}
		}
		this.match(text);
	}

	add(kind, message, file, line, column) {
		const text = message.trim().slice(0, MAX_MESSAGE);
		if (!text || this.found.length >= MAX_FOUND) {
			return;
		}
		const key = file ? `${file.replace(/^.*[/\\]/, '')}:${line}:${text}` : text;
		if (this.keys.has(key)) {
			return;
		}
		this.keys.add(key);
		this.found.push({ kind, message: text, file, line: file ? Number(line) : undefined, column: file && column ? Number(column) : undefined, order: this.found.length });
	}

	/** A test or diagnostic whose place comes on a later line. */
	wait(pending) {
		this.flush();
		this.pending = { ...pending, age: 0 };
	}

	/** Gives the pending one up: a test without a place is still a cause, a diagnostic header alone is not. */
	flush() {
		const pending = this.pending;
		this.pending = undefined;
		if (pending?.keep && !this.found.some(cause => cause.message.startsWith(pending.name))) {
			this.add('test', pending.message ? `${pending.name}: ${pending.message}` : pending.name, pending.file);
		}
	}

	match(text) {
		const pending = this.pending;
		if (pending && ++pending.age > PENDING_LINES) {
			this.flush();
		}
		if (this.pending && this.follow(this.pending, text)) {
			return;
		}
		let m;
		if ((m = PANIC.exec(text))) {
			if (m[2] !== undefined) {
				this.add('test', `${m[1]}: ${m[2]}`, m[3], m[4], m[5]);
			} else {
				this.wait({ type: 'panic', name: m[1], file: m[3], line: m[4], column: m[5] });
			}
		} else if ((m = TSC.exec(text) ?? TSC_PRETTY.exec(text))) {
			this.add('compile', `${m[4]}: ${m[5]}`, m[1], m[2], m[3]);
		} else if ((m = MAVEN.exec(text))) {
			this.add('compile', m[4], m[1], m[2], m[3]);
		} else if ((m = KOTLIN.exec(text))) {
			this.add('compile', m[6], m[1], m[2] ?? m[4], m[3] ?? m[5]);
		} else if ((m = SWIFT_TESTING.exec(text))) {
			this.add('test', `${m[1]}: ${m[5]}`, m[2], m[3], m[4]);
		} else if ((m = COLON_ERROR.exec(text))) {
			this.add(/^-\[| : XCT|: XCT/.test(m[4]) ? 'test' : 'compile', m[4], m[1], m[2], m[3]);
		} else if ((m = GO_LOG.exec(text))) {
			this.goLog = { file: m[1], line: m[2], message: m[3] };
		} else if ((m = GO_ERROR.exec(text))) {
			this.add(/\([\w-]+\)$/.test(m[4]) ? 'lint' : 'compile', m[4], m[1], m[2], m[3]);
		} else if ((m = PY_LINT.exec(text))) {
			this.add('lint', m[4], m[1], m[2], m[3]);
		} else if ((m = RUST_HEAD.exec(text))) {
			if (!RUST_SUMMARY.test(m[1])) {
				this.wait({ type: 'arrow', kind: 'compile', name: m[1] });
			}
		} else if ((m = RUST_WARNING.exec(text))) {
			// A build may deny warnings: they are the causes when nothing else is.
			this.wait({ type: 'arrow', kind: 'warning', name: m[1] });
		} else if ((m = NEXTEST.exec(text))) {
			this.add('annotation', `Test failed: ${m[1]}`);
		} else if ((m = PLAIN_ERROR.exec(text))) {
			this.wait({ type: 'js', name: m[1].trim(), bare: true });
		} else if ((m = PY_RAISED.exec(text)) && this.pyFrame) {
			this.add('test', m[1], this.pyFrame.file, this.pyFrame.line);
			this.pyFrame = undefined;
		} else if ((m = RUFF_HEAD.exec(text))) {
			this.wait({ type: 'arrow', kind: 'lint', name: `${m[1]} ${m[2]}` });
		} else if ((m = ESLINT_ROW.exec(text)) && this.eslintFile) {
			this.add('lint', m[4] ? `${m[3]} (${m[4]})` : m[3], this.eslintFile, m[1], m[2]);
		} else if ((m = ESLINT_FILE.exec(text))) {
			this.eslintFile = m[1];
		} else if ((m = GO_FAIL.exec(text))) {
			// With -v the test's own lines come before its FAIL, without -v after it.
			if (this.goLog) {
				this.add('test', `${m[1]}: ${this.goLog.message}`, this.goLog.file, this.goLog.line);
				this.goLog = undefined;
			} else {
				this.wait({ type: 'go', name: m[1], keep: true });
			}
		} else if (GO_PASS.test(text)) {
			this.goLog = undefined;
		} else if ((m = GO_PANIC.exec(text))) {
			this.wait({ type: 'gopanic', name: `panic: ${m[1]}`, keep: true });
		} else if ((m = PY_FAILED.exec(text))) {
			const name = m[2] ?? m[1];
			this.add('test', m[3] ? `${name}: ${m[3]}` : name, m[1], this.pyLines.get(m[1]) ?? 1);
		} else if ((m = PY_AT.exec(text))) {
			if (!m[1].includes('site-packages')) {
				this.pyFrame = text.includes(': in ') ? { file: m[1], line: m[2] } : this.pyFrame;
			}
			if (this.pyLines.size < MAX_FOUND) {
				this.pyLines.set(m[1], m[2]);
			}
		} else if ((m = JEST_HEAD.exec(text))) {
			this.wait({ type: 'js', name: m[1].trim(), keep: true });
		} else if ((m = VITEST_HEAD.exec(text))) {
			this.wait({ type: 'js', name: m[2]?.trim() ?? m[1], path: m[1], keep: true });
		} else if ((m = GRADLE_HEAD.exec(text))) {
			this.wait({ type: 'gradle', name: `${m[1]} > ${m[2]}`, keep: true });
		} else if ((m = SUREFIRE.exec(text))) {
			const parts = m[1].split('.');
			this.add('test', `${parts.at(-1)}.${m[2]}: ${m[4]}`, `${parts.join('/')}.java`, m[3]);
		}
	}

	/** Whether `text` belongs to the pending one. */
	follow(pending, text) {
		let m;
		const done = (kind, message, file, line, column) => {
			this.pending = undefined;
			this.add(kind, message, file, line, column);
			return true;
		};
		switch (pending.type) {
			case 'arrow':
				return (m = ARROW.exec(text)) ? done(pending.kind, pending.name, m[1], m[2], m[3]) : false;
			case 'panic':
				return text.trim() ? done('test', `${pending.name}: ${text.trim()}`, pending.file, pending.line, pending.column) : false;
			case 'go':
				return (m = GO_LOG.exec(text)) ? done('test', `${pending.name}: ${m[3]}`, m[1], m[2]) : false;
			case 'gopanic':
				return (m = GO_FRAME.exec(text)) && !/\/(?:usr\/local\/go|hostedtoolcache|pkg\/mod)\//.test(m[1]) ? done('test', pending.name, m[1], m[2]) : false;
			case 'gradle':
				return (m = GRADLE_AT.exec(text)) ? done('test', `${pending.name}: ${m[2] || m[1]}`, m[3], m[4]) : false;
			default:
				if ((m = JS_FRAME.exec(text) ?? VITEST_FRAME.exec(text))) {
					if (/node_modules|^node:/.test(m[1])) {
						return true;
					}
					return done('test', pending.message ? `${pending.name}: ${pending.message}` : pending.name, m[1], m[2], m[3]);
				}
				if (!pending.bare && !pending.message && text.trim() && !/^\s*(?:❯|at |\d+\||⎯)/.test(text) && !JEST_HEAD.test(text) && !VITEST_HEAD.test(text)) {
					pending.message = text.trim().slice(0, MAX_MESSAGE);
					return true;
				}
				return false;
		}
	}

	finish() {
		this.flush();
		this.done = true;
	}

	/** At most five causes, compile errors first; without any, the last meaningful lines. */
	result() {
		if (!this.done) {
			this.flush();
		}
		let causes = this.found.slice().sort((a, b) => RANK[a.kind] - RANK[b.kind] || a.order - b.order);
		// Warnings and annotations only matter when no error was found: they mostly repeat or decorate one.
		for (const minor of ['warning', 'annotation']) {
			if (causes.some(cause => cause.kind !== minor)) {
				causes = causes.filter(cause => cause.kind !== minor);
			}
		}
		const total = causes.length;
		causes = causes.slice(0, MAX_CAUSES).map(({ order, ...cause }) => cause);
		const tail = this.tail.slice(-8);
		if (!causes.length && tail.length) {
			const line = tail.findLast(item => ERRORISH.test(item)) ?? tail.at(-1);
			causes = [{ kind: 'log', message: line.trim().slice(0, MAX_MESSAGE), file: undefined, line: undefined, column: undefined }];
		}
		return { causes, total: Math.max(total, causes.length), tail, exitCode: this.exitCode };
	}
}

/** Splits chunks into lines for `onLine`; a line without an end is cut, never gathered without bound. */
function lineReader(onLine) {
	const decoder = new TextDecoder('utf-8');
	let pending = '';
	let skipping = false;
	const feed = text => {
		let start = 0;
		for (let end = text.indexOf('\n'); end >= 0; end = text.indexOf('\n', start)) {
			if (!skipping) {
				onLine(pending + text.slice(start, end));
			}
			pending = '';
			skipping = false;
			start = end + 1;
		}
		if (skipping) {
			return;
		}
		pending += text.slice(start);
		if (pending.length > MAX_LINE * 4) {
			onLine(pending.slice(0, MAX_LINE * 4));
			pending = '';
			skipping = true;
		}
	};
	return {
		push: chunk => feed(typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })),
		end() {
			feed(decoder.decode());
			if (pending && !skipping) {
				onLine(pending);
			}
			pending = '';
		},
	};
}

module.exports = { Extractor, lineReader, cleanLine, MAX_CAUSES, ANSI, CONTROL };
