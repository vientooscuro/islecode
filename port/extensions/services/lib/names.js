'use strict';
// A human name for a listening process, from its masked command line.

const { MASK } = require('./mask');

const basename = path => path.slice(path.lastIndexOf('/') + 1);

const APP = /^\/(?:(?! -| \/).)*?\.app\/Contents\//;

/** The program name: `ps` does not quote, so a bundle path with spaces is cut at its executable. */
function programOf(command, fallback) {
	const bundle = /^\/(?:(?! -| \/).)*?\.app\/Contents\/MacOS\/((?:(?! -| \/).)+)/.exec(command);
	const first = bundle ? bundle[1] : basename(command.split(' ')[0] ?? '');
	return first.replace(/:$/, '') || fallback || 'process';
}

const DATABASES = [
	[/^(postgres|postmaster)$/, 'PostgreSQL'],
	[/^redis-server$|^redis-sentinel$|^valkey-server$/, 'Redis'],
	[/^(mysqld|mariadbd)$/, 'MySQL'],
	[/^mongod$/, 'MongoDB'],
	[/^memcached$/, 'Memcached'],
	[/^clickhouse(-server)?$/, 'ClickHouse'],
];

const TOOLS = [
	[/(^|[/ ])vite(\.js)?( |$)/, 'Vite'],
	[/^next-server\b|(^|[/ ])next (dev|start)\b|next\/dist\/bin\/next\b/, 'Next.js'],
	[/(^|[/ ])nuxi?( |\.mjs )(dev|preview|start)\b/, 'Nuxt'],
	[/(^|[/ ])astro(\.js)? (dev|preview)\b/, 'Astro'],
	[/(^|[/ ])webpack(-dev-server|\.js serve| serve)/, 'webpack'],
	[/react-scripts(\/scripts\/| )start/, 'Create React App'],
	[/(^|[/ ])ng(\.js)? serve\b/, 'Angular'],
	[/(^|[/ ])storybook\b|start-storybook/, 'Storybook'],
	[/(^|[/ ])expo(\/bin\/cli)? start\b/, 'Expo'],
	[/(^|[/ ])react-native start\b|metro\/src\/cli/, 'Metro'],
	[/(^|[/ ])wrangler\b|workerd serve/, 'Wrangler'],
	[/manage\.py runserver\b|django-admin runserver\b/, 'Django'],
	[/(^|[/ ])uvicorn( |$)/, 'Uvicorn'],
	[/(^|[/ ])gunicorn( |:|$)/, 'Gunicorn'],
	[/(^|[/ ])flask( |.* )run\b/, 'Flask'],
	[/(^| )-m http\.server\b/, 'Python HTTP Server'],
	[/(^|[/ ])jupyter(-lab|-notebook| lab| notebook)?\b/, 'Jupyter'],
	[/(^|[/ ])(rails (s|server)\b|puma\b)/, 'Rails'],
	[/(^|[/ ])php .*-S /, 'PHP Server'],
	[/(^|[/ ])hugo (server|serve)\b/, 'Hugo'],
	[/(^|[/ ])jekyll (serve|s)\b/, 'Jekyll'],
];

const RUNTIMES = /^(node|bun|deno|python[\d.]*|ruby|java|php|dotnet|beam\.smp|perl)$/i;
const SERVERS = /^(nginx|httpd|caddy|traefik|ollama|esbuild|air|nodemon|tsx|ts-node)$/;

/**
 * `{ name, kind }`: kind `database`, `web` (a known dev server), `runtime`, `server` or `other`.
 * `parent` is the parent's command line: `cargo run` and `go run` listen in a child.
 */
function describe(command, parent = '', fallback = '') {
	// A name is at the start; the patterns are quadratic on a line made to be long.
	command = command.slice(0, 4000);
	parent = parent.slice(0, 4000);
	const program = programOf(command, fallback);
	// A bundle path gives no clean end to the executable's name: the first word is tried too.
	const database = DATABASES.find(([pattern]) => pattern.test(program.split(' ')[0]));
	if (database) {
		return { name: database[1], kind: 'database' };
	}
	const line = APP.test(command) ? `${program} ${command.replace(/^.*?\/MacOS\/(?:(?! -| \/).)+/, '')}` : command;
	const tool = TOOLS.find(([pattern]) => pattern.test(line));
	if (tool) {
		return { name: tool[1], kind: 'web' };
	}
	const runner = /(^|\/)(cargo (run|watch)|go run|swift run|dotnet (run|watch))\b/.exec(parent);
	if (runner) {
		return { name: runner[2], kind: 'runtime' };
	}
	const args = command.split(' ').slice(1);
	// A masked argument is never a name.
	const named = arg => (arg?.includes(MASK) ? undefined : arg);
	if (RUNTIMES.test(program)) {
		const jar = args.indexOf('-jar');
		const module = args.indexOf('-m');
		const script = named(jar >= 0 ? args[jar + 1] : module >= 0 && /^python/i.test(program) ? args[module + 1] : args.find(arg => !arg.startsWith('-') && arg !== 'run'));
		const label = program.toLowerCase().startsWith('python') ? 'python' : program;
		return { name: script ? `${label} ${basename(script)}` : label, kind: 'runtime' };
	}
	if (program === 'ssh' && args.some(arg => /^-[A-Za-z]*[LRD]/.test(arg))) {
		return { name: 'SSH Tunnel', kind: 'server' };
	}
	if (/\/target\/(debug|release)\/|\/go-build\d*\//.test(command)) {
		return { name: program, kind: 'runtime' };
	}
	return { name: program, kind: SERVERS.test(program) ? 'server' : 'other' };
}

module.exports = { describe, programOf, APP };
