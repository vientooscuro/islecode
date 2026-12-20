'use strict';
// A true rendering: the document is compiled by ibtool in scratch and instantiated on a simulator by a small host app that
// this file builds (host/RenderHost.swift) the first time. Document in, a PNG and the frame of every object out.
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { capture } = require('./exec');
const { compile } = require('./ibtool');
const { prepareForRender, sceneIdentifier } = require('./prepare');
const { frameOf } = require('./model');
const { documentScenes } = require('./outline');
const { screenOf } = require('./devices');
const { simulatedSize } = require('./simulated-size');
const simulator = require('./simulator');

const BUNDLE_ID = 'com.rscode.RenderHost';
const HOST_SOURCE = path.join(__dirname, '..', 'host', 'RenderHost.swift');

const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleIdentifier</key><string>${BUNDLE_ID}</string>
	<key>CFBundleExecutable</key><string>RenderHost</string>
	<key>CFBundleName</key><string>RenderHost</string>
	<key>CFBundlePackageType</key><string>APPL</string>
	<key>CFBundleVersion</key><string>1</string>
	<key>CFBundleShortVersionString</key><string>1.0</string>
	<key>MinimumOSVersion</key><string>17.0</string>
	<key>UILaunchScreen</key><dict/>
	<key>UIApplicationSceneManifest</key>
	<dict>
		<key>UIApplicationSupportsMultipleScenes</key><false/>
		<key>UISceneConfigurations</key>
		<dict>
			<key>UIWindowSceneSessionRoleApplication</key>
			<array><dict><key>UISceneConfigurationName</key><string>Render</string><key>UISceneDelegateClassName</key><string>RSCSceneDelegate</string></dict></array>
		</dict>
	</dict>
</dict>
</plist>
`;

async function run(file, args, options) {
	const result = await capture(file, args, options);
	if (result.aborted) {
		throw new Error('Cancelled.');
	}
	return result;
}

/** Builds the host app once per source version into `<root>/host-<hash>/RenderHost.app` and returns its path. */
async function ensureHost(root, { signal } = {}) {
	const source = await fs.readFile(HOST_SOURCE);
	const arch = process.arch === 'x64' ? 'x86_64' : 'arm64';
	const hash = crypto.createHash('sha256').update(arch).update(source).update(plist).digest('hex').slice(0, 12);
	const dir = path.join(root, `host-${hash}`);
	const app = path.join(dir, 'RenderHost.app');
	try {
		await fs.access(path.join(app, 'RenderHost'));
		return { app, hash };
	} catch {}
	await fs.rm(dir, { recursive: true, force: true });
	await fs.mkdir(app, { recursive: true });
	const sdk = (await run('xcrun', ['--sdk', 'iphonesimulator', '--show-sdk-path'], { signal })).stdout.trim();
	if (!sdk) {
		throw new Error('The iOS Simulator SDK was not found.');
	}
	const built = await run('xcrun', ['--sdk', 'iphonesimulator', 'swiftc', '-sdk', sdk, '-target', `${arch}-apple-ios17.0-simulator`, '-O', '-parse-as-library', '-module-name', 'RenderHost', '-o', path.join(app, 'RenderHost'), HOST_SOURCE], { signal, maxBytes: 1024 * 1024 });
	if (built.code !== 0) {
		await fs.rm(dir, { recursive: true, force: true });
		throw new Error(`The render host did not build: ${built.stderr.trim().slice(-600)}`);
	}
	await fs.writeFile(path.join(app, 'Info.plist'), plist);
	const signed = await run('codesign', ['--force', '--sign', '-', app], { signal });
	if (signed.code !== 0) {
		throw new Error(`The render host could not be signed: ${signed.stderr.trim().slice(0, 300)}`);
	}
	return { app, hash };
}

/** The items the host instantiates: each scene of a storyboard, or each independent view or controller of a xib. */
function itemsOf(doc, name, screen, { deviceId, orientation } = {}) {
	if (doc.kind === 'storyboard') {
		const rotate = orientation && orientation !== (doc.device?.orientation ?? 'portrait');
		return documentScenes(doc).filter(scene => scene.controller).map(scene => {
			const size = deviceId ? undefined : simulatedSize(scene.controller.el);
			const { width, height } = size ?? screen;
			const dimensions = size && rotate ? { width: height, height: width } : { width, height };
			return { id: scene.id, kind: 'storyboard', name, identifier: sceneIdentifier(scene.id), ...dimensions, freeform: size ? true : undefined };
		});
	}
	return documentScenes(doc).flatMap(scene => {
		const root = scene.objects.find(entry => entry.kind === 'view' || entry.kind === 'controller');
		if (!root) return [];
		const controller = root.kind === 'controller';
		const view = controller ? root.children.find(entry => entry.kind === 'view' && frameOf(entry.el)) : root;
		const size = simulatedSize(root.el) ?? (view && frameOf(view.el)) ?? screen;
		const item = { id: scene.id, kind: 'nib', name, width: size.width, height: size.height };
		if (controller || scene.id !== 'xib' || root.tag === 'window') item.identifier = `rsc_${root.id}`;
		return [item];
	});
}

/**
 * Renders documents in one launch of the host. `docs` is [{ key, text, fileName }]; options: root (scratch folder),
 * simName, dark, scale, orientation, deviceId, signal. Resolves with { results: { key: { scenes: { id: { png: Buffer, size,
 * frames, class, error } }, issues, screen } }, udid }. A document that cannot be prepared or compiled has `error`.
 */
async function renderBatch({ docs, root, simName = process.env.RSCODE_STORYBOARD_SIM_NAME ?? 'RSCode Storyboard', dark = false, scale = 2, orientation, deviceId, signal, only }) {
	await fs.mkdir(root, { recursive: true });
	const work = await fs.mkdtemp(path.join(root, 'render-'));
	try {
		const bundleDir = path.join(work, 'bundle');
		await fs.mkdir(bundleDir);
		const results = {};
		const items = [];
		const owner = new Map();
		let screen;
		for (const [index, entry] of docs.entries()) {
			let prepared;
			try {
				prepared = prepareForRender(entry.text);
			} catch (caught) {
				results[entry.key] = { scenes: {}, issues: [], error: caught.message };
				continue;
			}
			const { doc, text } = prepared;
			if (!doc.supported) {
				results[entry.key] = { scenes: {}, issues: [], error: 'Only UIKit documents can be rendered.' };
				continue;
			}
			const own = screenOf(deviceId ?? doc.device?.id, orientation ?? doc.device?.orientation);
			screen ??= own;
			const name = `d${index}`;
			const ext = doc.kind === 'storyboard' ? 'storyboard' : 'xib';
			const source = path.join(work, `${name}.${ext}`);
			await fs.writeFile(source, text);
			const compiled = await compile(source, path.join(bundleDir, `${name}.${doc.kind === 'storyboard' ? 'storyboardc' : 'nib'}`), { signal });
			results[entry.key] = { scenes: {}, issues: compiled.issues, screen: own };
			if (!compiled.ok) {
				results[entry.key].error = `ibtool could not compile the document: ${compiled.issues.find(i => i.severity === 'error')?.message ?? compiled.stderr}`;
				continue;
			}
			for (const item of itemsOf(doc, name, own, { deviceId, orientation })) {
				if (!only || only.includes(item.id)) {
					const id = `${index}_${items.length}`;
					owner.set(id, [entry.key, item.id]);
					items.push({ ...item, id });
				}
			}
		}
		if (items.length === 0) {
			return { results, udid: undefined };
		}
		const host = await ensureHost(root, { signal });
		const udid = await simulator.ensureBooted({ name: `${simName} ${screen.name}`, type: screen.type, signal });
		const installed = await simulator.simctl(['install', udid, host.app], { signal });
		if (installed.code !== 0) {
			throw new Error(`The render host could not be installed: ${installed.stderr.trim().slice(0, 300)}`);
		}
		const outDir = path.join(work, 'out');
		await fs.mkdir(outDir);
		const request = path.join(work, 'request.json');
		await fs.writeFile(request, JSON.stringify({ out: outDir, dark, scale, bundleDir, items }));
		const launched = await simulator.simctl(['launch', '--console', '--terminate-running-process', udid, BUNDLE_ID, request], { signal });
		let result;
		try {
			result = JSON.parse(await fs.readFile(path.join(outDir, 'result.json'), 'utf8'));
		} catch {
			throw new Error(`The render host did not answer (exit ${launched.code}): ${(launched.stderr || launched.stdout).trim().slice(-400)}`);
		}
		for (const [id, scene] of Object.entries(result.scenes ?? {})) {
			const [key, sceneId] = owner.get(id) ?? [];
			if (key !== undefined) {
				results[key].scenes[sceneId] = scene.error ? { error: String(scene.error) } : { png: await fs.readFile(path.join(outDir, path.basename(String(scene.image)))), size: scene.size, frames: scene.frames, class: scene.class };
			}
		}
		return { results, udid, scale: result.scale };
	} finally {
		await fs.rm(work, { recursive: true, force: true });
	}
}

/** Renders one document: the same as a batch of one. Throws when the document cannot be rendered. */
async function render({ text, fileName, ...options }) {
	const { results, udid, scale } = await renderBatch({ docs: [{ key: 'doc', text, fileName }], ...options });
	const one = results.doc;
	if (one.error) {
		throw new Error(one.error);
	}
	return { scenes: one.scenes, issues: one.issues, screen: one.screen, scale, udid };
}

module.exports = { render, renderBatch, ensureHost, itemsOf, BUNDLE_ID };
