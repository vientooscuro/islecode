'use strict';
// Risk signals of one file, from its path and from the lines the change adds and removes. Deterministic.
const { scanner, words, tokens } = require('./code');
const { baseName, extension, family, isTest, isDoc, stopsRunning } = require('./paths');

// The weight orders "Read Closely": the higher, the sooner. The short name fits a tree row.
const SIGNALS = {
	conflict: ['Merge conflict', 100, 'Conflict'],
	secret: ['Secrets', 90, 'Secrets'],
	auth: ['Authentication or permissions', 80, 'Auth'],
	testsRemoved: ['Tests or assertions removed', 70, 'Tests removed'],
	skipped: ['Tests skipped', 65, 'Skipped'],
	unsafe: ['Unsafe or eval', 60, 'Unsafe'],
	sql: ['SQL or migration', 55, 'SQL'],
	errors: ['Error handling removed or swallowed', 50, 'Errors'],
	deploy: ['CI, build or deploy', 45, 'Deploy'],
	process: ['New process call', 40, 'Process'],
	network: ['New network call', 40, 'Network'],
	api: ['Public API or schema change', 35, 'API'],
	concurrency: ['Concurrency', 30, 'Concurrency'],
	untested: ['Large change without a test change', 25, 'No test'],
	uncovered: ['Changed lines not covered', 20, 'Not covered'],
};

const AUTH_PATH = new Set(['auth', 'authn', 'authz', 'authentication', 'authorization', 'login', 'logout', 'signin', 'session', 'sessions', 'permission', 'permissions', 'acl', 'rbac', 'oauth', 'jwt', 'password', 'passwords', 'credential', 'credentials', 'crypto', 'security']);
const AUTH_WORD = /^(authn|authz|authenticat\w*|authori[sz]\w*|auth|permissions?|passwords?|passwd|credentials?|jwt|oauth|rbac|acl|acls|sudo|csrf|cors)$/;
const AUTH_PAIRS = /\b(is (admin|owner|superuser|logged|signed)|has (role|access|permission)|can (access|edit|delete|view)|require (auth|login|admin|user|role)|verify (token|signature|session)|check (access|role|permission)|allowed (roles|users|origins)|login user|session (token|id|secret|cookie))\b/;

const PATTERNS = {
	skipped: /\b(it|test|describe|context|suite)\s*\.\s*(skip|only|todo)\s*\(|\b(xit|xdescribe|xtest|fit|fdescribe)\s*\(|#\[ignore|@pytest\.mark\.(skip|xfail)|@unittest\.skip|@Disabled\b|@Ignore\b|\bXCTSkip\b|\bt\.Skip\w*\(|\bskipTest\(|\{\s*skip\s*:\s*true/,
	unsafe: /\bunsafe\s*(\{|fn\b|impl\b|extern\b)|(?<![\w.])eval\s*\(|\bnew Function\s*\(|dangerouslySetInnerHTML|\.(inner|outer)HTML\s*\+?=|\bpickle\.loads?\(|\byaml\.load\s*\(|unsafeBitCast|\bshell\s*=\s*True\b|\bshell\s*:\s*true\b|\bverify\s*=\s*False\b|rejectUnauthorized\s*:\s*false|InsecureSkipVerify\s*:\s*true|\bmem::transmute\b/,
	network: /(?<![\w.])fetch\s*\(|\baxios\b|\bXMLHttpRequest\b|\bnew WebSocket\s*\(|\bEventSource\s*\(|\bhttps?\.(request|get|createServer)\s*\(|\bnet\.(connect|createConnection|createServer|Dial|Listen)\w*\s*\(|\brequests\.(get|post|put|patch|delete|request|Session)\b|\burllib\b|\bhttpx\.|\baiohttp\.|\bURLSession\b|\breqwest\b|\bTcp(Stream|Listener)\b|\bhttp\.(Get|Post|NewRequest)\w*\(|\bHttpClient\b|\bsocket\.socket\(/,
	process: /\bchild_process\b|\b(execFile|execSync|execFileSync|spawnSync)\s*\(|(?<![\w.])(spawn|exec)\s*\(|\bsubprocess\.\w+|\bos\.(system|popen|exec\w*)\s*\(|\bCommand::new\b|\bexec\.Command\w*\(|\bProcess\(\)|\bNSTask\b|getRuntime\(\)\.exec|\bProcessBuilder\b|\bpopen\s*\(|\bshell_exec\b|\bBun\.spawn\w*\(/,
	concurrency: /\b(Mutex|RwLock|Semaphore|Condvar|WaitGroup|CountDownLatch|ReentrantLock|OSAllocatedUnfairLock|NSRecursiveLock|NSLock|os_unfair_lock\w*|DispatchQueue|DispatchGroup|DispatchSemaphore|Atomic[A-Z]\w*|SharedArrayBuffer)\b|\bAtomics\.\w+|\bobjc_sync_enter\b|\bsynchronized\b|\bvolatile\b|\bthreading\.(Lock|RLock|Thread|Event)\b|\basyncio\.(Lock|Semaphore)\b|\bsync\.(Mutex|RWMutex|Once|WaitGroup)\b|\bgo\s+func\b|<-\s*chan\b|\bchan\s+\w|\bthread::spawn\b|\btokio::spawn\b|\b(unsafe\s+)?impl\b.*\b(Send|Sync)\s+for\b/,
};
const SQL_STATEMENT = /^\s*(SELECT\s[\s\S]*\bFROM\b|INSERT\s+INTO\b|UPDATE\s+[\w."`]+\s+SET\b|DELETE\s+FROM\b|(CREATE|ALTER|DROP)\s+(TABLE|INDEX|VIEW|TRIGGER|FUNCTION|SCHEMA|DATABASE|TYPE|COLUMN)\b|TRUNCATE\s+TABLE\b|GRANT\s+\w+[\s\S]*\bON\b|REVOKE\s)/i;
const SECRET_VALUE = /AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY|\bgh[pousr]_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{40,}|\bsk-(ant-)?[A-Za-z0-9_-]{32,}|\bxox[abprs]-[A-Za-z0-9-]{20,}|\bAIza[0-9A-Za-z_-]{35}\b|\beyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}/;
const SECRET_NAME = /(secret|passw(or)?d|passwd|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|auth[_-]?token|token)["']?\s*(:|=|:=|=>)\s*["'`]([^"'`\s]{8,})["'`]/i;
const PLACEHOLDER = /^(<.*>|\$\{?.*|\{\{.*|x+|\*+|your[_-].*|example.*|change[_-]?me.*|placeholder.*|dummy.*|test.*|fake.*|process\.env.*)$/i;
const SECRET_FILE = /(^|\/)(\.env(\.(?!example|sample|template|dist)[\w.-]+)?|\.npmrc|\.netrc|\.pypirc|id_(rsa|dsa|ecdsa|ed25519)|[^/]+\.(pem|key|p12|pfx|p8|keystore|jks|mobileprovision))$/i;
const DEPLOY_PATH = /^(\.github\/(workflows|actions)\/|\.circleci\/|\.buildkite\/)|(^|\/)(\.gitlab-ci\.yml|azure-pipelines\.yml|Jenkinsfile|Dockerfile[\w.-]*|[\w.-]*\.dockerfile|(docker-)?compose(\.[\w-]+)?\.ya?ml|Makefile|Procfile|build\.rs|fastlane\/.*|helm\/.*|k8s\/.*|kubernetes\/.*|terraform\/.*|[^/]+\.tf|[^/]+\.entitlements|project\.pbxproj|(deploy|release|publish|sign|codesign|notarize)([._-][\w.-]+)?\.(sh|py|js|ts|ps1|rb))$/i;
const SCHEMA_PATH = /\.(proto|graphql|graphqls|gql|avsc|thrift|xsd)$|(^|\/)(openapi|swagger)[\w.-]*\.(ya?ml|json)$|\.d\.ts$|\.schema\.json$|(^|\/)schema\.(prisma|rb|sql|json)$/i;
const MIGRATION_PATH = /(^|\/)(migrations?|migrate|db\/migrate|alembic\/versions)\/|\.prisma$/i;
const EXPORTED = {
	js: /^\s*export\s+(default\s+)?(async\s+)?(function|class|const|let|interface|type|enum|abstract)\b|^\s*(module\.)?exports\.\w+\s*=/,
	rs: /^\s*pub\s+((async|unsafe|const)\s+)*(fn|struct|enum|trait|type|const|static|mod)\b/,
	go: /^(func\s+(\([^)]*\)\s*)?[A-Z]\w*|type\s+[A-Z]\w*)/,
	java: /^\s*(public|open)\s+[^=]*(\(|\b(class|interface|enum|record|struct|protocol)\b)/,
};
const VALUE_EXPORT = /^\s*(export\s+(const|let)\b|(module\.)?exports\.)/;
const exportedPattern = path => {
	const ext = extension(path);
	return /^(m|c)?[jt]sx?$/.test(ext) ? EXPORTED.js : ext === 'rs' ? EXPORTED.rs : ext === 'go' ? EXPORTED.go : /^(java|kt|cs|swift)$/.test(ext) ? EXPORTED.java : undefined;
};
const ASSERTION = /\b(assert\w*!?|expect|XCTAssert\w*|XCTFail|should\w*|verify|require\.\w+)\s*[.(]/;
const TEST_CASE = /(^|\s)(it|test|specify)\s*(\.each\b.*)?\(|#\[(\w+::)?test\]|\bfunc\s+[Tt]est\w*\s*\(|\bdef\s+test_\w*|@Test\b|\bfunc\s+Test\w*\(/;
const CATCH = /\bcatch\b\s*[({]|\.catch\s*\(|^\s*except\b|^\s*rescue\b|\bif\s+err\s*!=\s*nil\b/;
const SWALLOW_LINE = /\bcatch\s*(\([^)]*\))?\s*\{\s*\}|\.catch\s*\(\s*(\(\s*\w*\s*\)|\w+)\s*=>\s*(\{\s*\}|null|undefined|void 0)\s*\)|^\s*except\b[^:]*:\s*(pass|continue|\.\.\.)\s*$|^\s*_\s*=\s*err\b|\brescue\s+nil\b/;

/** The changed lines of a file, scanned: moved lines and lines that only changed indentation are left out. */
function changes(path, file, moved) {
	const familyName = family(path);
	const added = [];
	const removed = [];
	file.hunks.forEach((hunk, h) => {
		const before = scanner(familyName);
		const after = scanner(familyName);
		let oldLine = hunk.oldStart;
		let newLine = hunk.newStart;
		hunk.lines.forEach((raw, i) => {
			const sign = raw[0];
			const text = raw.slice(1);
			const old = sign !== '+' ? before(text) : undefined;
			const now = sign !== '-' ? after(text) : undefined;
			if (sign === '+' && !moved?.has(`${h}:${i}`)) {
				added.push({ ...now, text, line: newLine, hunk: h });
			} else if (sign === '-' && !moved?.has(`${h}:${i}`)) {
				removed.push({ ...old, text, line: Math.max(newLine, 1), oldLine, hunk: h });
			}
			oldLine += sign !== '+' ? 1 : 0;
			newLine += sign !== '-' ? 1 : 0;
		});
	});
	// Lines that differ in spacing only are the same line.
	const keyOf = entry => tokens([entry.text]).join(' ');
	const tally = list => list.reduce((map, entry) => map.set(keyOf(entry), (map.get(keyOf(entry)) ?? 0) + 1), new Map());
	const cancel = (list, other) => list.filter(entry => {
		const key = keyOf(entry);
		const left = other.get(key) ?? 0;
		if (left) {
			other.set(key, left - 1);
		}
		return !left;
	});
	const [oldTally, newTally] = [tally(removed), tally(added)];
	return { added: cancel(added, oldTally), removed: cancel(removed, newTally), allAdded: added, allRemoved: removed };
}

/**
 * The signals of one changed file: `[{ id, label, line, detail }]`, one per id, at the first line that raised it.
 * `status` is git's letter; `file` the parsed patch (may be absent for a binary or mode change).
 */
function detect({ path, oldPath, status, file, moved, entryPoint = false }) {
	const found = new Map();
	// `byPath`: the file's name raised it, no changed line. A line that raises the same takes its place.
	const add = (id, line = 1, detail = '', byPath = false) => {
		if (!found.has(id) || (found.get(id).byPath && !byPath)) {
			found.set(id, { id, label: SIGNALS[id][0], line, detail: detail.trim().slice(0, 120), byPath });
		}
	};
	const test = isTest(path);
	const doc = isDoc(path);
	if (status === 'U') {
		add('conflict');
	}
	if (SECRET_FILE.test(path) && status !== 'D') {
		add('secret', 1, baseName(path), true);
	}
	if (status === 'R' && oldPath && stopsRunning(oldPath, path)) {
		add('testsRemoved', 1, `No longer runs as a test, was ${oldPath}`, true);
		found.get('testsRemoved').disabled = true;
	}
	const scanned = file ? changes(path, file, moved) : { added: [], removed: [], allAdded: [], allRemoved: [] };
	// A known token format is a secret wherever it stands, comments and documentation included.
	for (const { text, line } of scanned.added) {
		if (SECRET_VALUE.test(text)) {
			add('secret', line, 'A value in the format of a key or token');
		} else if (!test && !doc) {
			const match = SECRET_NAME.exec(text);
			if (match && !PLACEHOLDER.test(match[4]) && /[0-9]|[^A-Za-z_.-]/.test(match[4])) {
				add('secret', line, `A literal assigned to ${match[1]}`);
			}
		}
	}
	if (doc) {
		return [...found.values()];
	}
	const contentLine = scanned.added[0]?.line ?? scanned.removed[0]?.line ?? 1;
	if (test) {
		if (status === 'D') {
			add('testsRemoved', 1, 'Test file deleted', true);
		}
		for (const [pattern, noun] of [[ASSERTION, 'assertions'], [TEST_CASE, 'tests']]) {
			const gone = scanned.removed.filter(entry => pattern.test(entry.code));
			const net = gone.length - scanned.added.filter(entry => pattern.test(entry.code)).length;
			if (net > 0) {
				add('testsRemoved', gone[0].line, `${net} ${noun} fewer`);
			}
		}
		for (const entry of scanned.added) {
			if (PATTERNS.skipped.test(entry.code)) {
				add('skipped', entry.line, entry.text);
			}
		}
		return [...found.values()];
	}
	if (!/\.(json|lock)$/i.test(path)) {
		const segments = path.replace(/\.[^./]+$/, '').split('/');
		if (segments.some(segment => words(segment).some(word => AUTH_PATH.has(word)))) {
			add('auth', contentLine, 'In authentication or permission code', true);
		}
	}
	if (MIGRATION_PATH.test(path) || extension(path) === 'sql') {
		add('sql', contentLine, 'Schema or data statements', true);
	}
	if (DEPLOY_PATH.test(path)) {
		add('deploy', contentLine, '', true);
	}
	if (SCHEMA_PATH.test(path)) {
		add('api', contentLine, 'Schema or declaration file', true);
	}
	const config = /^(json|ya?ml|toml|xml|plist|ini|conf|css|scss|less|svg)$/.test(extension(path));
	for (const entry of [...scanned.added, ...scanned.removed]) {
		const all = words(entry.code);
		if (!config && (all.some(word => AUTH_WORD.test(word)) || AUTH_PAIRS.test(all.join(' ')))) {
			add('auth', entry.line, entry.text);
		}
	}
	const exported = exportedPattern(path);
	for (const entry of scanned.removed) {
		// A changed value is part of an interface only where the package hands it out.
		if (exported?.test(entry.code) && (entryPoint || !VALUE_EXPORT.test(entry.code))) {
			add('api', entry.line, entry.text);
		}
		if (PATTERNS.concurrency.test(entry.code)) {
			add('concurrency', entry.line, entry.text);
		}
		if (/\bassert\w*!?\s*[.(]|\bprecondition\(/.test(entry.code)) {
			add('testsRemoved', entry.line, entry.text);
		}
	}
	// A call already there on a removed line is not new.
	const had = id => scanned.allRemoved.some(entry => PATTERNS[id].test(entry.code));
	const shell = /^(sh|bash|zsh)$/.test(extension(path));
	for (const entry of scanned.added) {
		for (const id of ['unsafe', 'concurrency']) {
			if (PATTERNS[id].test(entry.code)) {
				add(id, entry.line, entry.text);
			}
		}
		for (const id of ['network', 'process']) {
			const hit = PATTERNS[id].test(entry.code) || (id === 'network' && shell && /(^|[;&|]\s*)(curl|wget|scp|ssh)\s/.test(entry.code))
				// A module imported by name stands in a string.
				|| (id === 'process' && /\b(require|import|from)\b/.test(entry.code) && entry.strings.some(value => /^(node:)?child_process$/.test(value)));
			if (hit && !had(id)) {
				add(id, entry.line, entry.text);
			}
		}
		if (entry.strings.some(value => SQL_STATEMENT.test(value) && /\b(TABLE|FROM|INTO|SET|INDEX|ON|VIEW|COLUMN|SCHEMA|DATABASE)\b/.test(value))) {
			add('sql', entry.line, entry.text);
		}
		if (SWALLOW_LINE.test(entry.code)) {
			add('errors', entry.line, entry.text);
		}
	}
	// `catch (e) {` followed by `}`, or `except X:` followed by `pass`, on added lines.
	scanned.allAdded.forEach((entry, i) => {
		const next = scanned.allAdded[i + 1];
		if (next && next.line === entry.line + 1 && ((/\bcatch\b.*\{\s*$/.test(entry.code) && /^\s*\}/.test(next.code)) || (/^\s*except\b.*:\s*$/.test(entry.code) && /^\s*(pass|continue|\.\.\.)\s*$/.test(next.code)))) {
			add('errors', entry.line, entry.text);
		}
	});
	const count = list => list.filter(entry => CATCH.test(entry.code)).length;
	if (status !== 'D' && count(scanned.removed) > count(scanned.added)) {
		const gone = scanned.removed.find(entry => CATCH.test(entry.code));
		add('errors', gone.line, `Removed: ${gone.text.trim()}`);
	}
	return [...found.values()].sort((a, b) => SIGNALS[b.id][1] - SIGNALS[a.id][1]);
}

module.exports = { detect, SIGNALS };
