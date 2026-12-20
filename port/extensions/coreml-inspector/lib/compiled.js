'use strict';
// What a compiled model (.mlmodelc) tells without Core ML: its files, `metadata.json` (written by coremlcompiler since
// Xcode 12) and the model description embedded in the top-level `coremldata.bin`. An encrypted model's files are an
// opaque container (`LMNE` magic) and give only their names and sizes.
const { Message } = require('./protobuf');
const { description } = require('./spec');

const ENCRYPTED_MAGIC = 'LMNE';
const NAME_LENGTH_OFFSET = 0x1c;
const NAME_OFFSET = 0x24;

/**
 * The header of an unencrypted top-level coremldata.bin: a u64 name length at 0x1c, the name (`generic`, or the
 * names of a pipeline's models), the specification version as a u64, 32 reserved bytes, the u64 length of the
 * serialized ModelDescription and the description itself. The layout is read from coremlcompiler's output, not
 * documented, so every step is checked and a description is also looked for by scanning when the fixed place fails.
 */
function readCoreMLData(buffer) {
	if (buffer.length >= 4 && buffer.toString('latin1', 0, 4) === ENCRYPTED_MAGIC) {
		return { encrypted: true };
	}
	if (buffer.length < NAME_OFFSET + 8) {
		return {};
	}
	const nameLength = Number(buffer.readBigUInt64LE(NAME_LENGTH_OFFSET));
	const versionOffset = NAME_OFFSET + nameLength;
	if (nameLength > 4096 || versionOffset + 8 > buffer.length) {
		return {};
	}
	const out = {};
	const version = Number(buffer.readBigUInt64LE(versionOffset));
	if (version >= 1 && version <= 64) {
		out.specificationVersion = version;
	}
	const fixed = versionOffset + 8 + 32;
	const found = tryDescription(buffer, fixed) ?? scanDescription(buffer, versionOffset + 8, Math.min(buffer.length - 8, versionOffset + 8 + 512));
	if (found) {
		out.description = found;
	}
	return out;
}

function tryDescription(buffer, offset) {
	if (offset + 8 > buffer.length) {
		return undefined;
	}
	const length = Number(buffer.readBigUInt64LE(offset));
	if (length <= 0 || offset + 8 + length > buffer.length) {
		return undefined;
	}
	try {
		const parsed = description(new Message(buffer, offset + 8, offset + 8 + length));
		return parsed.inputs.length || parsed.outputs.length ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function scanDescription(buffer, from, to) {
	for (let offset = from; offset < to; offset++) {
		const found = tryDescription(buffer, offset);
		if (found) {
			return found;
		}
	}
	return undefined;
}

/** `MLModelType_neuralNetwork` → `neuralNetwork`. */
const typeId = name => String(name ?? '').replace(/^MLModelType_/, '');

const flag = value => value === true || value === '1' || value === 1;

/** A schema entry of metadata.json as the spec reader's feature shape, so that the page draws both the same way. */
function schemaFeature(entry) {
	const type = { kind: 'unknown' };
	switch (entry.type) {
		case 'MultiArray':
			type.kind = 'multiArray';
			type.dataType = entry.dataType;
			try {
				type.shape = JSON.parse(entry.shape ?? '[]');
			} catch {
				type.shape = [];
			}
			break;
		case 'Image':
			type.kind = 'image';
			type.width = Number(entry.width) || 0;
			type.height = Number(entry.height) || 0;
			type.colorSpace = entry.colorspace;
			break;
		case 'Int64':
		case 'Double':
		case 'String':
			type.kind = entry.type.toLowerCase();
			break;
		case 'Dictionary':
			type.kind = 'dictionary';
			break;
		case 'Sequence':
			type.kind = 'sequence';
			break;
		case 'State':
			type.kind = 'state';
			type.dataType = entry.dataType;
			break;
		default:
			type.kind = 'unknown';
	}
	if (flag(entry.isOptional)) type.optional = true;
	if (flag(entry.hasShapeFlexibility) || flag(entry.hasSizeFlexibility)) type.flexible = true;
	if (entry.formattedType) type.formatted = entry.formattedType;
	return { name: entry.name ?? '', description: entry.shortDescription || undefined, type };
}

/** metadata.json (an array of one object) → the fields the report takes from it. */
function readMetadataJson(text) {
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return undefined;
	}
	const root = Array.isArray(parsed) ? parsed[0] : undefined;
	if (!root || typeof root !== 'object' || !root.metadataOutputVersion) {
		return undefined;
	}
	const histogram = root.mlProgramOperationTypeHistogram ?? root.neuralNetworkLayerTypeHistogram;
	const structure = root.modelType?.structure;
	return {
		specificationVersion: Number(root.specificationVersion) || undefined,
		typeId: typeId(root.modelType?.name),
		structure: Array.isArray(structure) ? structure.map(item => typeId(item?.name)) : undefined,
		availability: root.availability && typeof root.availability === 'object' ? root.availability : undefined,
		computePrecision: root.computePrecision,
		isUpdatable: flag(root.isUpdatable),
		generatedClassName: root.generatedClassName,
		customLayers: Array.isArray(root.customLayers) ? root.customLayers.map(layer => String(layer?.className ?? '')).filter(Boolean) : undefined,
		histogram: histogram && typeof histogram === 'object' ? Object.entries(histogram).map(([type, count]) => ({ type, count: Number(count) || 0 })).sort((a, b) => b.count - a.count || a.type.localeCompare(b.type)) : undefined,
		description: {
			inputs: (root.inputSchema ?? []).map(schemaFeature),
			outputs: (root.outputSchema ?? []).map(schemaFeature),
			states: (root.stateSchema ?? []).map(schemaFeature),
			trainingInputs: [],
			metadata: {
				shortDescription: root.shortDescription || undefined,
				version: root.version || undefined,
				author: root.author || undefined,
				license: root.license || undefined,
				userDefined: Object.entries(root.userDefinedMetadata ?? {}).map(([key, value]) => ({ key, value: String(value) })),
			},
		},
	};
}

/** The model type a compiled folder's files point to, for when nothing else names it. */
function typeFromFiles(names) {
	if (names.has('model.mil')) return 'mlProgram';
	if (names.has('model0') || names.has('modelNames')) return 'pipeline';
	if (names.has('model.espresso.net') || names.has('neural_network_optionals')) return 'neuralNetwork';
	return undefined;
}

module.exports = { readCoreMLData, readMetadataJson, typeFromFiles, ENCRYPTED_MAGIC };
