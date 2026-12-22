'use strict';
// Findings about compose services and ports. Only names of services, containers and programs are shown.
const fs = require('fs');
const os = require('os');
const { readText, readJson, inside } = require('./files');

const COMPOSE = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'];
const NAME = /^[A-Za-z0-9][\w.-]*$/;
const unquote = value => value.trim().replace(/^["']/, '').replace(/["']$/, '');

// `8080:80`, `127.0.0.1:5432:5432`, `${DB_PORT:-5432}:5432`: the host port, if one is fixed.
function hostPort(spec) {
	const value = unquote(spec).replace(/\$\{\w+:?-(\d+)\}/g, '$1').split('/')[0];
	const pieces = value.split(':');
	const port = pieces.length > 1 ? Number(pieces[pieces.length - 2].split('-')[0]) : NaN;
	return port > 0 && port < 65536 ? port : undefined;
}

// The part of a compose file read here: service names, published ports, environment names and profiles.
function parseCompose(text) {
	const services = [];
	let inServices = false;
	let serviceIndent;
	let service;
	let section;
	let sectionIndent = 0;
	for (const raw of text.split('\n').slice(0, 5000)) {
		const line = raw.replace(/(^|\s)#.*$/, '$1').trimEnd();
		const trimmed = line.trim();
		if (!trimmed) {
			continue;
		}
		const indent = line.length - line.trimStart().length;
		if (indent === 0) {
			inServices = trimmed === 'services:';
			service = undefined;
			continue;
		}
		if (!inServices) {
			continue;
		}
		serviceIndent ??= indent;
		if (indent === serviceIndent) {
			const name = unquote(trimmed.split(':')[0]);
			service = NAME.test(name) ? { name, ports: [], env: [], optional: false, line: 0 } : undefined;
			if (service) {
				service.line = text.split('\n').indexOf(raw) + 1;
				services.push(service);
			}
			continue;
		}
		if (!service) {
			continue;
		}
		if (section && indent >= sectionIndent && trimmed.startsWith('- ') || section && indent > sectionIndent) {
			const item = trimmed.replace(/^- /, '');
			if (section === 'ports') {
				const published = /^published:\s*(.+)$/.exec(item);
				const port = published ? Number(unquote(published[1])) : hostPort(item);
				if (port) {
					service.ports.push(port);
				}
			} else {
				const name = /^["']?([A-Za-z_]\w*)/.exec(item)?.[1];
				if (name) {
					service.env.push(name);
				}
			}
			continue;
		}
		section = undefined;
		const key = /^(ports|environment|profiles):\s*(.*)$/.exec(trimmed);
		if (!key) {
			continue;
		}
		if (key[1] === 'profiles') {
			service.optional = true;
		} else if (!key[2]) {
			section = key[1];
			sectionIndent = indent;
		} else if (key[1] === 'ports' && key[2].startsWith('[')) {
			service.ports.push(...key[2].slice(1, -1).split(',').map(hostPort).filter(Boolean));
		}
	}
	return services;
}

async function readCompose(root) {
	for (const file of COMPOSE) {
		const text = await readText(root, file);
		if (text !== undefined) {
			return { file, services: parseCompose(text) };
		}
	}
	return undefined;
}

// Ports a dev script states outright.
async function scriptPorts(root) {
	const scripts = (await readJson(root, 'package.json'))?.scripts ?? {};
	const out = [];
	for (const script of ['dev', 'start', 'serve']) {
		const text = typeof scripts[script] === 'string' ? scripts[script].slice(0, 2000) : '';
		const port = Number(/(?:^|\s)(?:--port|-p)[ =](\d{2,5})(?!\S)|(?:^|\s)PORT=(\d{2,5})(?!\S)/.exec(text)?.slice(1).find(Boolean));
		if (port > 0 && port < 65536) {
			out.push({ script, port });
		}
	}
	return out;
}

async function listener(port, runner, signal) {
	const result = await runner('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpc'], { timeout: 4000, signal });
	const pid = /^p(\d+)$/m.exec(result.stdout)?.[1];
	const name = /^c(.+)$/m.exec(result.stdout)?.[1];
	return pid ? { pid, name: (name ?? 'a process').slice(0, 60) } : undefined;
}

// Whether the listener was started in this folder: then the port is the project's own server.
async function ownProcess(pid, root, runner, signal) {
	const result = await runner('lsof', ['-a', '-p', pid, '-d', 'cwd', '-Fn'], { timeout: 4000, signal });
	const cwd = /^n(.+)$/m.exec(result.stdout)?.[1];
	return !!cwd && inside(cwd, root);
}

async function starter(toolchain, root, platform) {
	const real = (await toolchain.locate('docker', root))?.real ?? '';
	if (real.includes('OrbStack')) {
		return 'open -a OrbStack';
	}
	if (real.includes('colima')) {
		return 'colima start';
	}
	return platform === 'darwin' ? 'open -a Docker' : platform === 'linux' ? 'sudo systemctl start docker' : undefined;
}

async function serviceFindings({ root, trusted, runner, toolchain, env, compose, signal }) {
	const out = [];
	const services = compose?.services.filter(service => !service.optional) ?? [];
	const scripts = await scriptPorts(root);
	if (!trusted || !services.length && !scripts.length) {
		return out;
	}
	const real = await fs.promises.realpath(root).catch(() => root);
	let docker;
	let up = new Set();
	if (services.length) {
		const at = await toolchain.locate('docker', root);
		if (!at) {
			out.push({ id: 'docker:missing', rank: 50, severity: 'error', title: 'Docker is not installed', detail: compose.file, file: compose.file, line: 1, action: { kind: 'open', file: compose.file, line: 1 } });
		} else {
			const info = await runner(at.path, ['info', '--format', '{{.ServerVersion}}'], { cwd: os.tmpdir(), env, timeout: 6000, signal });
			if (!info.ok || !info.stdout.trim()) {
				const command = await starter(toolchain, root, toolchain.platform);
				out.push({ id: 'docker:stopped', rank: 50, severity: 'error', title: 'Docker is not running', detail: `${compose.file} needs it for ${services.map(s => s.name).slice(0, 4).join(', ')}`, file: compose.file, line: 1, action: command ? { kind: 'terminal', command } : { kind: 'open', file: compose.file, line: 1 } });
			} else {
				docker = at.path;
				const result = await runner(docker, ['ps', '--filter', `label=com.docker.compose.project.working_dir=${real}`, '--format', '{{.Label "com.docker.compose.service"}}'], { env, timeout: 6000, signal });
				up = new Set(result.stdout.split('\n').map(line => line.trim()).filter(Boolean));
				const down = services.filter(service => !up.has(service.name));
				if (result.ok && down.length) {
					const list = down.map(s => s.name);
					out.push({
						id: `docker:down:${list.join(',')}`, rank: 55, severity: 'warning',
						title: down.length === 1 ? `${list[0]} is not running` : `${down.length} services not running`,
						detail: down.length === 1 ? compose.file : list.slice(0, 5).join(', '),
						file: compose.file, line: down[0].line,
						items: down.length > 1 ? down.map(s => ({ label: s.name, description: compose.file, file: compose.file, line: s.line })) : undefined,
						action: { kind: 'terminal', command: `docker compose up -d ${list.join(' ')}` },
					});
				}
			}
		}
	}
	const wanted = [
		...services.filter(service => !up.has(service.name)).flatMap(service => service.ports.map(port => ({ port, who: `service ${service.name}`, file: compose.file, line: service.line }))),
		...scripts.map(({ script, port }) => ({ port, who: `the ${script} script`, script: true, file: 'package.json', line: 1 })),
	].slice(0, 12);
	for (const want of wanted) {
		const holder = await listener(want.port, runner, signal);
		if (!holder || want.script && await ownProcess(holder.pid, real, runner, signal)) {
			continue;
		}
		let name = holder.name;
		if (docker) {
			const result = await runner(docker, ['ps', '--filter', `publish=${want.port}`, '--format', '{{.Names}}'], { env, timeout: 6000, signal });
			const container = result.stdout.split('\n')[0].trim();
			name = container ? `container ${container.slice(0, 60)}` : name;
		}
		out.push({
			id: `port:${want.port}:${name}`, rank: 60, severity: 'error',
			title: `Port ${want.port} is taken by ${name}`, detail: `${want.who} wants it, ${want.file}`,
			file: want.file, line: want.line,
			action: { kind: 'terminal', command: `lsof -nP -iTCP:${want.port} -sTCP:LISTEN` },
		});
	}
	return out;
}

module.exports = { serviceFindings, parseCompose, readCompose, hostPort };
