'use strict';
// Finds the model a path belongs to and reads what can be read of it without Core ML: the report the editor shows.
// All reads are asynchronous and bounded: a model's weights are never read, a folder walk stops at MAX_FILES.
const fs = require('node:fs');
const path = require('node:path');
const { FileSource, ProtobufError } = require('./protobuf');
const { readModel, minimumOS, modelType, MODEL_TYPES } = require('./spec');
const { readCoreMLData, readMetadataJson, typeFromFiles } = require('./compiled');

const MAX_FILES = 2000;
const MAX_JSON = 4 * 1024 * 1024;
const DEFAULT_SPEC = 'Data/com.apple.CoreML/model.mlmodel';
const exists = file => fs.promises.access(file).then(() => true, () => false);

const TYPE_LABELS = new Map([...MODEL_TYPES.values()].map(([id, label]) => [id, label]));

/** The model a file or folder is or belongs to: { kind, root } or undefined. A path inside a package or a compiled model resolves to it. */
function locate(file) {
	const parts = path.resolve(file).split(path.sep);
	for (let index = parts.length; index > 0; index--) {
		const name = parts[index - 1];
		if (/\.mlpackage$/i.test(name)) {
			return { kind: 'mlpackage', root: parts.slice(0, index).join(path.sep) };
		}
	}
	for (let index = parts.length; index > 0; index--) {
		if (/\.mlmodelc$/i.test(parts[index - 1])) {
			return { kind: 'mlmodelc', root: parts.slice(0, index).join(path.sep) };
		}
	}
	if (/\.mlmodel$/i.test(file)) {
		return { kind: 'mlmodel', root: path.resolve(file) };
	}
	return undefined;
}

/** The file an editor opens for a model: the .mlmodel, a package's Manifest.json, a compiled model's coremldata.bin. */
function editorFile(model) {
	if (model.kind === 'mlpackage') return path.join(model.root, 'Manifest.json');
	if (model.kind === 'mlmodelc') return path.join(model.root, 'coremldata.bin');
	return model.root;
}

/** Files under `root` with sizes, at most MAX_FILES, depth first, sorted by path. */
async function listFiles(root) {
	const files = [];
	let truncated = false;
	const walk = async dir => {
		let entries;
		try {
			entries = await fs.promises.readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
			if (files.length >= MAX_FILES) {
				truncated = true;
				return;
			}
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				await walk(full);
			} else if (entry.isFile()) {
				const stat = await fs.promises.stat(full).catch(() => undefined);
				files.push({ path: path.relative(root, full), size: stat?.size ?? 0 });
			}
		}
	};
	const stat = await fs.promises.stat(root);
	if (stat.isDirectory()) {
		await walk(root);
	} else {
		files.push({ path: path.basename(root), size: stat.size });
	}
	return { files, truncated, size: files.reduce((sum, file) => sum + file.size, 0) };
}

async function readSmall(file, max = MAX_JSON) {
	const stat = await fs.promises.stat(file);
	if (stat.size > max) {
		throw new Error(`${path.basename(file)} is larger than ${max} bytes`);
	}
	return fs.promises.readFile(file);
}

/** The specification file of a package: Manifest.json's root item, else the usual place. */
async function packageSpec(root) {
	try {
		const manifest = JSON.parse((await readSmall(path.join(root, 'Manifest.json'))).toString('utf8'));
		const item = manifest?.itemInfoEntries?.[manifest.rootModelIdentifier];
		if (item?.path && typeof item.path === 'string') {
			const resolved = path.resolve(root, 'Data', item.path);
			if (resolved.startsWith(path.join(root, 'Data') + path.sep)) {
				return { file: resolved, manifest: true };
			}
		}
	} catch {
		// A missing or broken manifest leaves the usual place.
	}
	return { file: path.join(root, DEFAULT_SPEC), manifest: false };
}

/** Problems after which Core ML cannot load the model, so Load, Compute Plan and Measure Latency do not try. */
const BLOCKING = new Set(['encrypted', 'custom-layers', 'custom-model', 'unreadable', 'no-coremldata', 'missing-files']);

/**
 * A compiled folder without coremldata.bin that holds one compiled model (a copy dragged into a folder of the same
 * name) is that model.
 */
async function resolveCompiled(model) {
	if (model.kind !== 'mlmodelc' || await exists(path.join(model.root, 'coremldata.bin'))) {
		return model;
	}
	const inner = (await fs.promises.readdir(model.root, { withFileTypes: true }).catch(() => [])).filter(entry => entry.isDirectory() && /\.mlmodelc$/i.test(entry.name));
	if (inner.length === 1 && await exists(path.join(model.root, inner[0].name, 'coremldata.bin'))) {
		return { kind: 'mlmodelc', root: path.join(model.root, inner[0].name) };
	}
	return model;
}

function typeInfo(id) {
	if (!id) return undefined;
	return { id, label: TYPE_LABELS.get(id) ?? id };
}

/** Reasons a model cannot load that the files already show, before anything tries. */
function staticProblems(report) {
	const problems = [];
	if (report.encrypted) {
		problems.push({ severity: 'error', code: 'encrypted', message: 'The model is encrypted. Core ML decrypts it on a device with a key Apple issues to the team that encrypted it, so it cannot be read or loaded here. Its files and sizes are all that is shown.' });
	}
	const custom = report.details?.customLayers;
	if (custom?.length) {
		problems.push({ severity: 'warning', code: 'custom-layers', message: `The network has custom layers (${custom.join(', ')}). It loads only in an app that defines these classes (MLCustomLayer), so it cannot be loaded or measured here.` });
	}
	if (report.type?.id === 'customModel') {
		problems.push({ severity: 'warning', code: 'custom-model', message: `The model is a custom model${report.details?.className ? ` (${report.details.className})` : ''}. It loads only in an app that defines the class (MLCustomModel).` });
	}
	if (report.type?.id === 'linkedModel') {
		problems.push({ severity: 'info', code: 'linked-model', message: `The model links to another compiled model${report.details?.fileName ? ` (${report.details.fileName})` : ''}, which must be next to it to load.` });
	}
	return problems;
}

/** The report of the model at `file` (any path inside it). */
async function inspect(file) {
	const found = locate(file);
	if (!found) {
		throw new Error('Not a Core ML model: expected a .mlmodel file, a .mlpackage or a .mlmodelc folder.');
	}
	const model = await resolveCompiled(found);
	const report = { kind: model.kind, root: model.root, name: path.basename(model.root), compiled: model.kind === 'mlmodelc', problems: [] };
	const listing = await listFiles(model.root);
	report.files = listing.files;
	report.filesTruncated = listing.truncated;
	report.size = listing.size;
	if (model.kind === 'mlmodelc') {
		await readCompiled(model.root, report);
	} else {
		const spec = model.kind === 'mlpackage' ? await packageSpec(model.root) : { file: model.root };
		if (model.kind === 'mlpackage') {
			report.specFile = path.relative(model.root, spec.file);
			report.weightsSize = listing.files.filter(item => item.path.split(path.sep).includes('weights')).reduce((sum, item) => sum + item.size, 0);
		}
		await readSpecification(spec.file, report);
	}
	if (report.specificationVersion && !report.availability) {
		const os = minimumOS(report.specificationVersion);
		if (os) report.availability = { iOS: os.iOS, macOS: os.macOS };
		report.coreMLVersion = os?.label;
	} else if (report.specificationVersion) {
		report.coreMLVersion = minimumOS(report.specificationVersion)?.label;
	}
	report.problems.push(...staticProblems(report));
	report.loadable = !report.problems.some(problem => BLOCKING.has(problem.code));
	return report;
}

async function readSpecification(file, report) {
	let source;
	try {
		source = await FileSource.open(file);
	} catch (error) {
		report.problems.push({ severity: 'error', code: 'unreadable', message: `The specification ${path.basename(file)} cannot be opened: ${error.message}` });
		return;
	}
	try {
		const model = await readModel(source);
		if (!model.type && !model.specificationVersion) {
			throw new ProtobufError('no specification version and no model type');
		}
		report.source = 'specification';
		report.specificationVersion = model.specificationVersion || undefined;
		report.isUpdatable = model.isUpdatable;
		report.description = model.description;
		report.type = model.type ? { id: model.type.id, label: model.type.label } : undefined;
		report.details = model.details;
		report.bytesRead = source.bytesRead;
	} catch (error) {
		report.problems.push({ severity: 'error', code: 'unreadable', message: `The file is not a Core ML specification that can be read (${error.message}).` });
	} finally {
		await source.close();
	}
}

async function readCompiled(root, report) {
	const top = new Set();
	try {
		for (const entry of await fs.promises.readdir(root)) top.add(entry);
	} catch {
		// The listing above already shows what could be read.
	}
	report.encrypted = top.has('encryptionInfo');
	let data = {};
	if (top.has('coremldata.bin')) {
		try {
			data = readCoreMLData(await readSmall(path.join(root, 'coremldata.bin'), 64 * 1024 * 1024));
		} catch (error) {
			report.problems.push({ severity: 'warning', code: 'coremldata', message: `coremldata.bin cannot be read: ${error.message}` });
		}
	} else {
		report.problems.push({ severity: 'warning', code: 'no-coremldata', message: 'The folder has no coremldata.bin, so it is not a compiled model Core ML can load.' });
	}
	report.encrypted ||= Boolean(data.encrypted);
	let meta;
	if (top.has('metadata.json')) {
		meta = readMetadataJson((await readSmall(path.join(root, 'metadata.json')).catch(() => Buffer.alloc(0))).toString('utf8'));
	}
	report.specificationVersion = meta?.specificationVersion ?? data.specificationVersion;
	report.type = typeInfo(meta?.typeId ?? typeFromFiles(top));
	if (meta) {
		report.source = 'compiled metadata';
		report.availability = meta.availability;
		report.computePrecision = meta.computePrecision;
		report.isUpdatable = meta.isUpdatable;
		report.histogram = meta.histogram;
		if (meta.structure) report.details = { models: meta.structure.map(id => ({ type: typeInfo(id) })) };
		if (meta.customLayers?.length) report.details = { ...report.details, customLayers: meta.customLayers };
	}
	// The embedded description has the exact shapes and ranges; metadata.json has formatted strings.
	if (data.description) {
		report.description = data.description;
		report.source ??= 'compiled description';
		if (meta) report.description.metadata = { ...data.description.metadata, ...stripEmpty(meta.description.metadata), userDefined: data.description.metadata.userDefined.length ? data.description.metadata.userDefined : meta.description.metadata.userDefined };
	} else if (meta) {
		report.description = meta.description;
	}
	if (!report.encrypted && top.has('coremldata.bin') && top.has('neural_network_optionals') && !top.has('model.espresso.net')) {
		report.problems.push({ severity: 'error', code: 'missing-files', message: 'The compiled neural network has no model.espresso.net (and model.espresso.weights): its network files were removed or renamed, so Core ML cannot load it from this folder.' });
	}
	if (!report.type && !report.encrypted && !data.description && !meta) {
		report.problems.push({ severity: 'warning', code: 'unknown-format', message: 'Neither metadata.json nor coremldata.bin describes this model in a format the inspector reads.' });
	}
}

function stripEmpty(object) {
	return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined && value !== '' && !Array.isArray(value)));
}

/** What the Core ML Models view shows of a model: size, type and version, read from headers and small files only. */
async function summary(found) {
	const model = await resolveCompiled(found);
	const out = { kind: model.kind, root: model.root, name: path.basename(model.root) };
	const listing = await listFiles(model.root).catch(() => ({ files: [], size: undefined }));
	out.size = listing.size;
	if (model.kind === 'mlmodelc') {
		const top = new Set(listing.files.map(file => file.path.split(path.sep)[0]));
		out.encrypted = top.has('encryptionInfo');
		let meta;
		if (top.has('metadata.json')) {
			meta = readMetadataJson((await readSmall(path.join(model.root, 'metadata.json')).catch(() => Buffer.alloc(0))).toString('utf8'));
		}
		let data = {};
		if (!meta && top.has('coremldata.bin')) {
			data = readCoreMLData(await readHead(path.join(model.root, 'coremldata.bin'), 4096).catch(() => Buffer.alloc(0)));
		}
		out.encrypted ||= Boolean(data.encrypted);
		out.specificationVersion = meta?.specificationVersion ?? data.specificationVersion;
		out.typeLabel = typeInfo(meta?.typeId ?? typeFromFiles(top))?.label;
		return out;
	}
	const file = model.kind === 'mlpackage' ? (await packageSpec(model.root)).file : model.root;
	const source = await FileSource.open(file).catch(() => undefined);
	if (source) {
		try {
			const spec = await readModel(source, 0, source.size, 0, { shallow: true });
			out.specificationVersion = spec.specificationVersion || undefined;
			out.typeLabel = spec.type?.label;
		} catch {
			out.typeLabel = 'Unreadable';
		} finally {
			await source.close();
		}
	}
	return out;
}

async function readHead(file, length) {
	const handle = await fs.promises.open(file, 'r');
	try {
		const buffer = Buffer.alloc(length);
		const { bytesRead } = await handle.read(buffer, 0, length, 0);
		return buffer.subarray(0, bytesRead);
	} finally {
		await handle.close();
	}
}

module.exports = { summary, inspect, locate, resolveCompiled, editorFile, listFiles, packageSpec, typeInfo, modelType };
