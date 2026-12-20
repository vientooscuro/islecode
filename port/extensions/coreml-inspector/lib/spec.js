'use strict';
// The Core ML specification (Model.proto, FeatureTypes.proto, MIL.proto of coremltools' mlmodel/format, BSD-3-Clause),
// the fields the inspector shows: version, description, model type, a pipeline's models, the layer and operation
// types. Field numbers are the proto's; everything else in a model, its weights first, is skipped by length.
const { BYTES, VARINT, FIXED32, FIXED64 } = require('./protobuf');

/** Model.Type, by field number. */
const MODEL_TYPES = new Map([
	[200, ['pipelineClassifier', 'Pipeline Classifier']],
	[201, ['pipelineRegressor', 'Pipeline Regressor']],
	[202, ['pipeline', 'Pipeline']],
	[300, ['glmRegressor', 'GLM Regressor']],
	[301, ['supportVectorRegressor', 'Support Vector Regressor']],
	[302, ['treeEnsembleRegressor', 'Tree Ensemble Regressor']],
	[303, ['neuralNetworkRegressor', 'Neural Network Regressor']],
	[304, ['bayesianProbitRegressor', 'Bayesian Probit Regressor']],
	[400, ['glmClassifier', 'GLM Classifier']],
	[401, ['supportVectorClassifier', 'Support Vector Classifier']],
	[402, ['treeEnsembleClassifier', 'Tree Ensemble Classifier']],
	[403, ['neuralNetworkClassifier', 'Neural Network Classifier']],
	[404, ['kNearestNeighborsClassifier', 'k-Nearest Neighbors Classifier']],
	[500, ['neuralNetwork', 'Neural Network']],
	[501, ['itemSimilarityRecommender', 'Item Similarity Recommender']],
	[502, ['mlProgram', 'ML Program']],
	[555, ['customModel', 'Custom Model']],
	[556, ['linkedModel', 'Linked Model']],
	[560, ['classConfidenceThresholding', 'Class Confidence Thresholding']],
	[600, ['oneHotEncoder', 'One-Hot Encoder']],
	[601, ['imputer', 'Imputer']],
	[602, ['featureVectorizer', 'Feature Vectorizer']],
	[603, ['dictVectorizer', 'Dictionary Vectorizer']],
	[604, ['scaler', 'Scaler']],
	[606, ['categoricalMapping', 'Categorical Mapping']],
	[607, ['normalizer', 'Normalizer']],
	[609, ['arrayFeatureExtractor', 'Array Feature Extractor']],
	[610, ['nonMaximumSuppression', 'Non-Maximum Suppression']],
	[900, ['identity', 'Identity']],
	[2000, ['textClassifier', 'Text Classifier']],
	[2001, ['wordTagger', 'Word Tagger']],
	[2002, ['visionFeaturePrint', 'Vision Feature Print']],
	[2003, ['soundAnalysisPreprocessing', 'Sound Analysis Preprocessing']],
	[2004, ['gazetteer', 'Gazetteer']],
	[2005, ['wordEmbedding', 'Word Embedding']],
	[2006, ['audioFeaturePrint', 'Audio Feature Print']],
	[3000, ['serializedModel', 'Serialized Model']],
]);

/** NeuralNetworkLayer.layer, by field number. */
const LAYER_TYPES = new Map(Object.entries({
	100: 'convolution', 120: 'pooling', 130: 'activation', 140: 'innerProduct', 150: 'embedding', 160: 'batchnorm', 165: 'mvn', 170: 'l2normalize', 175: 'softmax', 180: 'lrn', 190: 'crop', 200: 'padding', 210: 'upsample', 211: 'resizeBilinear', 212: 'cropResize', 220: 'unary', 230: 'add', 231: 'multiply', 240: 'average', 245: 'scale', 250: 'bias', 260: 'max', 261: 'min', 270: 'dot', 280: 'reduce', 290: 'loadConstant', 300: 'reshape', 301: 'flatten', 310: 'permute', 320: 'concat', 330: 'split', 340: 'sequenceRepeat', 345: 'reorganizeData', 350: 'slice', 400: 'simpleRecurrent', 410: 'gru', 420: 'uniDirectionalLSTM', 430: 'biDirectionalLSTM', 500: 'custom', 600: 'copy', 605: 'branch', 615: 'loop', 620: 'loopBreak', 625: 'loopContinue', 635: 'rangeStatic', 640: 'rangeDynamic', 660: 'clip', 665: 'ceil', 670: 'floor', 680: 'sign', 685: 'round', 700: 'exp2', 710: 'sin', 715: 'cos', 720: 'tan', 730: 'asin', 735: 'acos', 740: 'atan', 750: 'sinh', 755: 'cosh', 760: 'tanh', 770: 'asinh', 775: 'acosh', 780: 'atanh', 790: 'erf', 795: 'gelu', 815: 'equal', 820: 'notEqual', 825: 'lessThan', 827: 'lessEqual', 830: 'greaterThan', 832: 'greaterEqual', 840: 'logicalOr', 845: 'logicalXor', 850: 'logicalNot', 855: 'logicalAnd', 865: 'modBroadcastable', 870: 'minBroadcastable', 875: 'maxBroadcastable', 880: 'addBroadcastable', 885: 'powBroadcastable', 890: 'divideBroadcastable', 895: 'floorDivBroadcastable', 900: 'multiplyBroadcastable', 905: 'subtractBroadcastable', 920: 'tile', 925: 'stack', 930: 'gather', 935: 'scatter', 940: 'gatherND', 945: 'scatterND', 950: 'softmaxND', 952: 'gatherAlongAxis', 954: 'scatterAlongAxis', 960: 'reverse', 965: 'reverseSeq', 975: 'splitND', 980: 'concatND', 985: 'transpose', 995: 'sliceStatic', 1000: 'sliceDynamic', 1005: 'slidingWindows', 1015: 'topK', 1020: 'argMin', 1025: 'argMax', 1040: 'embeddingND', 1045: 'batchedMatmul', 1065: 'getShape', 1070: 'loadConstantND', 1080: 'fillLike', 1085: 'fillStatic', 1090: 'fillDynamic', 1100: 'broadcastToLike', 1105: 'broadcastToStatic', 1110: 'broadcastToDynamic', 1120: 'squeeze', 1125: 'expandDims', 1130: 'flattenTo2D', 1135: 'reshapeLike', 1140: 'reshapeStatic', 1145: 'reshapeDynamic', 1150: 'rankPreservingReshape', 1155: 'constantPad', 1170: 'randomNormalLike', 1175: 'randomNormalStatic', 1180: 'randomNormalDynamic', 1190: 'randomUniformLike', 1195: 'randomUniformStatic', 1200: 'randomUniformDynamic', 1210: 'randomBernoulliLike', 1215: 'randomBernoulliStatic', 1220: 'randomBernoulliDynamic', 1230: 'categoricalDistribution', 1250: 'reduceL1', 1255: 'reduceL2', 1260: 'reduceMax', 1265: 'reduceMin', 1270: 'reduceSum', 1275: 'reduceProd', 1280: 'reduceMean', 1285: 'reduceLogSum', 1290: 'reduceSumSquare', 1295: 'reduceLogSumExp', 1313: 'whereNonZero', 1315: 'matrixBandPart', 1320: 'lowerTriangular', 1325: 'upperTriangular', 1330: 'whereBroadcastable', 1350: 'layerNormalization', 1400: 'NonMaximumSuppression', 1450: 'oneHot', 1455: 'cumSum', 1460: 'clampedReLU', 1461: 'argSort', 1465: 'pooling3d', 1466: 'globalPooling3d', 1470: 'sliceBySize', 1471: 'convolution3d',
}).map(([key, value]) => [Number(key), value]));

const NEURAL_NETWORKS = new Set([303, 403, 500]);
const PIPELINES = new Set([200, 201, 202]);

/**
 * The first release of each specification version (Model.proto's version history; coremltools
 * `_SPECIFICATION_VERSION_IOS_*`). A model runs on that release and later.
 */
const MINIMUM_OS = new Map([
	[1, { iOS: '11.0', macOS: '10.13', label: 'Core ML 1' }],
	[2, { iOS: '11.2', macOS: '10.13.2', label: 'Core ML 1.2' }],
	[3, { iOS: '12.0', macOS: '10.14', label: 'Core ML 2' }],
	[4, { iOS: '13.0', macOS: '10.15', label: 'Core ML 3' }],
	[5, { iOS: '14.0', macOS: '11.0', label: 'Core ML 4' }],
	[6, { iOS: '15.0', macOS: '12.0', label: 'Core ML 5' }],
	[7, { iOS: '16.0', macOS: '13.0', label: 'Core ML 6' }],
	[8, { iOS: '17.0', macOS: '14.0', label: 'Core ML 7' }],
	[9, { iOS: '18.0', macOS: '15.0', label: 'Core ML 8' }],
	[10, { iOS: '26.0', macOS: '26.0', label: 'Core ML 9' }],
]);

const ARRAY_TYPES = new Map([[65568, 'Float32'], [65600, 'Double'], [131104, 'Int32'], [131080, 'Int8'], [65552, 'Float16']]);
const COLOR_SPACES = new Map([[10, 'Grayscale'], [20, 'RGB'], [30, 'BGR'], [40, 'Grayscale Float16']]);
/** The pixel buffer format Core ML expects for an image's color space (MLImageConstraint.pixelFormatType). */
const PIXEL_FORMATS = new Map([[10, 'OneComponent8'], [20, '32BGRA'], [30, '32BGRA'], [40, 'OneComponent16Half']]);

const LIMITS = { layers: 100000, operations: 200000, depth: 8, labels: 20 };

function minimumOS(specificationVersion) {
	return MINIMUM_OS.get(specificationVersion) ?? (specificationVersion > 10 ? { iOS: 'newer than 26', macOS: 'newer than 26', label: `Core ML (specification ${specificationVersion})` } : undefined);
}

function modelType(field) {
	const known = MODEL_TYPES.get(field);
	return known ? { id: known[0], label: known[1], field } : { id: 'unknown', label: `Unknown (field ${field})`, field };
}

function sizeRange(message) {
	if (!message) {
		return undefined;
	}
	return { lower: message.int(1), upper: message.int(2) };
}

/** FeatureType → { kind, ...details } with only the fields the proto sets. */
function featureType(message) {
	if (!message) {
		return { kind: 'unknown' };
	}
	const optional = message.bool(1000);
	const base = optional ? { optional: true } : {};
	if (message.has(1)) return { kind: 'int64', ...base };
	if (message.has(2)) return { kind: 'double', ...base };
	if (message.has(3)) return { kind: 'string', ...base };
	if (message.has(4)) return { kind: 'image', ...base, ...imageType(message.message(4)) };
	if (message.has(5)) return { kind: 'multiArray', ...base, ...arrayType(message.message(5)) };
	if (message.has(6)) {
		const dictionary = message.message(6);
		return { kind: 'dictionary', ...base, keyType: dictionary.has(2) ? 'string' : 'int64' };
	}
	if (message.has(7)) {
		const sequence = message.message(7);
		return { kind: 'sequence', ...base, elementType: sequence.has(3) ? 'string' : 'int64', sizeRange: sizeRange(sequence.message(101)) };
	}
	if (message.has(8)) {
		const state = message.message(8);
		return { kind: 'state', ...base, ...(state.has(1) ? arrayType(state.message(1)) : {}) };
	}
	return { kind: 'unknown', ...base };
}

function imageType(message) {
	const color = message.int(3);
	const out = { width: message.int(1), height: message.int(2), colorSpace: COLOR_SPACES.get(color) ?? `Unknown (${color})`, pixelFormat: PIXEL_FORMATS.get(color) };
	if (message.has(21)) {
		out.enumeratedSizes = message.message(21).messages(1).map(size => ({ width: size.int(1), height: size.int(2) }));
	}
	if (message.has(31)) {
		const range = message.message(31);
		out.sizeRange = { width: sizeRange(range.message(1)), height: sizeRange(range.message(2)) };
	}
	return out;
}

function arrayType(message) {
	const code = message.int(2);
	const out = { shape: message.ints(1), dataType: ARRAY_TYPES.get(code) ?? (code ? `Unknown (${code})` : 'Unspecified') };
	if (message.has(21)) {
		out.enumeratedShapes = message.message(21).messages(1).map(shape => shape.ints(1));
	}
	if (message.has(31)) {
		out.shapeRange = message.message(31).messages(1).map(range => sizeRange(range));
	}
	if (message.has(41)) out.defaultValue = message.int(41);
	if (message.has(51)) out.defaultValue = message.float(51);
	if (message.has(61)) out.defaultValue = message.double(61);
	return out;
}

function feature(message) {
	return { name: message.string(1) ?? '', description: message.string(2) || undefined, type: featureType(message.message(3)) };
}

/** ModelDescription → inputs, outputs, states, metadata and the functions of a multi-function model. */
function description(message) {
	const metadata = message.message(100);
	const out = {
		inputs: message.messages(1).map(feature),
		outputs: message.messages(10).map(feature),
		states: message.messages(13).map(feature),
		trainingInputs: message.messages(50).map(feature),
		predictedFeatureName: message.string(11) || undefined,
		predictedProbabilitiesName: message.string(12) || undefined,
		metadata: metadata ? {
			shortDescription: metadata.string(1) || undefined,
			version: metadata.string(2) || undefined,
			author: metadata.string(3) || undefined,
			license: metadata.string(4) || undefined,
			userDefined: metadata.messages(100).map(entry => ({ key: entry.string(1) ?? '', value: entry.string(2) ?? '' })),
		} : { userDefined: [] },
	};
	const functions = message.messages(20);
	if (functions.length) {
		out.functions = functions.map(fn => ({ name: fn.string(1) ?? '', inputs: fn.messages(2).map(feature), outputs: fn.messages(3).map(feature), states: fn.messages(6).map(feature) }));
		out.defaultFunctionName = message.string(21) || undefined;
	}
	return out;
}

function count(map, key, by = 1) {
	map.set(key, (map.get(key) ?? 0) + by);
}

const histogram = map => [...map].map(([type, n]) => ({ type, count: n })).sort((a, b) => b.count - a.count || a.type.localeCompare(b.type));

/** A neural network's layers: their types counted, custom layers' class names, the classifier's labels. */
async function neuralNetwork(source, entry, typeField) {
	const types = new Map();
	const customClasses = new Set();
	let layers = 0;
	let truncated = false;
	const labels = { count: 0, sample: [] };
	for await (const field of source.fields(entry.start, entry.end)) {
		if (field.field === 1 && field.wire === BYTES) {
			if (++layers > LIMITS.layers) {
				truncated = true;
				break;
			}
			let type = 'unknown';
			for await (const part of source.fields(field.start, field.end)) {
				if (part.field >= 100) {
					type = LAYER_TYPES.get(part.field) ?? `field ${part.field}`;
					if (part.field === 500) {
						for await (const custom of source.fields(part.start, part.end)) {
							if (custom.field === 10 && custom.wire === BYTES) {
								customClasses.add(await source.string(custom, 256));
								break;
							}
						}
					}
					break;
				}
			}
			count(types, type);
		} else if (typeField === 403 && (field.field === 100 || field.field === 101) && field.wire === BYTES) {
			for await (const label of source.fields(field.start, field.end)) {
				if (label.field !== 1) continue;
				if (label.wire === BYTES) {
					labels.count++;
					if (labels.sample.length < LIMITS.labels) labels.sample.push(await source.string(label, 256));
				} else if (label.wire === VARINT) {
					labels.count++;
					if (labels.sample.length < LIMITS.labels) labels.sample.push(String(label.value));
				}
			}
		}
	}
	const out = { layers: Math.min(layers, LIMITS.layers), layerTypes: histogram(types), truncated };
	if (customClasses.size) out.customLayers = [...customClasses];
	if (typeField === 403) out.classLabels = labels;
	return out;
}

/** An ML program's functions with their opsets and operation types, nested blocks included. */
async function program(source, entry) {
	const functions = [];
	let version = 0;
	let total = 0;
	let truncated = false;
	const walkBlock = async (block, types, depth) => {
		for await (const field of source.fields(block.start, block.end)) {
			if (field.field !== 3 || field.wire !== BYTES) continue;
			if (++total > LIMITS.operations) {
				truncated = true;
				return;
			}
			let type = 'unknown';
			for await (const part of source.fields(field.start, field.end)) {
				if (part.field === 1 && part.wire === BYTES) {
					type = await source.string(part, 256);
				} else if (part.field === 4 && part.wire === BYTES && depth < LIMITS.depth) {
					await walkBlock(part, types, depth + 1);
				}
			}
			count(types, type);
		}
	};
	for await (const field of source.fields(entry.start, entry.end)) {
		if (field.field === 1 && field.wire === VARINT) {
			version = field.value;
		} else if (field.field === 2 && field.wire === BYTES) {
			const fn = { name: '', opset: undefined, specializations: [], operationTypes: [] };
			const types = new Map();
			for await (const part of source.fields(field.start, field.end)) {
				if (part.field === 1 && part.wire === BYTES) {
					fn.name = await source.string(part, 256);
				} else if (part.field === 2 && part.wire === BYTES) {
					for await (const body of source.fields(part.start, part.end)) {
						if (body.field === 2 && body.wire === BYTES) {
							fn.opset = await source.string(body, 64);
						} else if (body.field === 3 && body.wire === BYTES) {
							let key = '';
							for await (const spec of source.fields(body.start, body.end)) {
								if (spec.field === 1 && spec.wire === BYTES) {
									key = await source.string(spec, 64);
								} else if (spec.field === 2 && spec.wire === BYTES) {
									fn.specializations.push(key);
									if (fn.specializations.length === 1 || key === fn.opset) {
										types.clear();
										await walkBlock(spec, types, 0);
									}
								}
							}
						}
					}
				}
			}
			fn.operationTypes = histogram(types);
			fn.operations = fn.operationTypes.reduce((sum, item) => sum + item.count, 0);
			functions.push(fn);
		}
	}
	return { version, functions, truncated };
}

/**
 * One Model message at [start, end) of `source`: { specificationVersion, isUpdatable, description, type, details }.
 * `depth` bounds a pipeline's nesting; `shallow` reads only the version and the type (the Core ML Models view).
 */
async function readModel(source, start = 0, end = source.size, depth = 0, { shallow = false } = {}) {
	const model = { specificationVersion: 0, isUpdatable: false, description: undefined, type: undefined, details: {} };
	for await (const field of source.fields(start, end)) {
		if (field.field === 1 && field.wire === VARINT) {
			model.specificationVersion = field.value;
		} else if (shallow && field.wire === BYTES && field.field < 200) {
			continue;
		} else if (field.field === 2 && field.wire === BYTES) {
			model.description = description(await source.message(field));
		} else if (field.field === 10 && field.wire === VARINT) {
			model.isUpdatable = field.value !== 0;
		} else if (field.field >= 200 && (field.wire === BYTES || field.wire === FIXED32 || field.wire === FIXED64)) {
			model.type = modelType(field.field);
			model.typeBytes = field.end - field.start;
			if (shallow) {
				continue;
			}
			if (NEURAL_NETWORKS.has(field.field)) {
				model.details = await neuralNetwork(source, field, field.field);
			} else if (field.field === 502) {
				model.details = await program(source, field);
			} else if (PIPELINES.has(field.field)) {
				model.details = await pipeline(source, field, depth);
			} else if (field.field === 555) {
				const custom = await source.message(field, 1024 * 1024).catch(() => undefined);
				model.details = { className: custom?.string(10), description: custom?.string(40) };
			} else if (field.field === 556) {
				const linked = await source.message(field, 1024 * 1024).catch(() => undefined);
				const file = linked?.message(1);
				model.details = { fileName: file?.message(1)?.string(1), searchPath: file?.message(2)?.string(1) };
			}
		}
	}
	model.description ??= { inputs: [], outputs: [], states: [], trainingInputs: [], metadata: { userDefined: [] } };
	return model;
}

async function pipeline(source, entry, depth) {
	let body = entry;
	if (entry.field !== 202) {
		body = undefined;
		for await (const field of source.fields(entry.start, entry.end)) {
			if (field.field === 1 && field.wire === BYTES) {
				body = field;
			}
		}
		if (!body) {
			return { models: [] };
		}
	}
	const models = [];
	const names = [];
	for await (const field of source.fields(body.start, body.end)) {
		if (field.field === 1 && field.wire === BYTES) {
			models.push(depth < LIMITS.depth ? await readModel(source, field.start, field.end, depth + 1) : { truncated: true });
		} else if (field.field === 2 && field.wire === BYTES) {
			names.push(await source.string(field, 256));
		}
	}
	return { models: models.map((model, index) => ({ name: names[index], ...model })) };
}

module.exports = { readModel, description, featureType, minimumOS, modelType, MODEL_TYPES, LAYER_TYPES, MINIMUM_OS, LIMITS };
