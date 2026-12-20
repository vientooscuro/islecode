'use strict';
// Text for sizes, feature types, constraints, durations and shares, shared by the page (a nonce script that sets
// CoreMLFormat) and the extension host (require), so the Core ML Models view and the editor say the same thing.
(function (root, factory) {
	if (typeof module === 'object' && module.exports) module.exports = factory();
	else root.CoreMLFormat = factory();
})(typeof self !== 'undefined' ? self : this, function () {
	const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

	/** Decimal units, as Finder shows sizes. */
	function bytes(value) {
		if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '';
		let unit = 0;
		let size = value;
		while (size >= 1000 && unit < UNITS.length - 1) {
			size /= 1000;
			unit++;
		}
		return unit === 0 ? `${size} B` : `${size >= 100 ? Math.round(size) : size.toFixed(1)} ${UNITS[unit]}`;
	}

	function ms(value) {
		if (typeof value !== 'number' || !Number.isFinite(value)) return '–';
		if (value >= 1000) return `${(value / 1000).toFixed(2)} s`;
		if (value >= 100) return `${Math.round(value)} ms`;
		if (value >= 10) return `${value.toFixed(1)} ms`;
		return `${value.toFixed(2)} ms`;
	}

	function percent(value) {
		if (typeof value !== 'number' || !Number.isFinite(value)) return '–';
		const scaled = value * 100;
		if (scaled > 0 && scaled < 0.1) return '<0.1%';
		return `${scaled >= 10 || scaled === 0 ? Math.round(scaled) : scaled.toFixed(1)}%`;
	}

	const dimension = value => (value === -1 ? '∞' : String(value));
	const range = item => (item ? (item.lower === item.upper ? String(item.lower) : `${item.lower}…${dimension(item.upper)}`) : '?');

	/** "MultiArray (Float32 1 × 3 × 224 × 224)", "Image (BGR 224 × 224)", "Int64", with "optional" last. */
	function featureType(type) {
		if (!type) return 'Unknown';
		let text;
		switch (type.kind) {
			case 'multiArray':
			case 'state': {
				const shape = Array.isArray(type.shape) && type.shape.length ? ` ${type.shape.join(' × ')}` : '';
				text = `${type.kind === 'state' ? 'State' : 'MultiArray'} (${type.dataType ?? 'Unspecified'}${shape})`;
				break;
			}
			case 'image':
				text = `Image (${type.colorSpace ?? 'Unknown'} ${type.width ?? 0} × ${type.height ?? 0})`;
				break;
			case 'int64':
				text = 'Int64';
				break;
			case 'double':
				text = 'Double';
				break;
			case 'string':
				text = 'String';
				break;
			case 'dictionary':
				text = `Dictionary (${type.keyType === 'string' ? 'String' : 'Int64'} → Double)`;
				break;
			case 'sequence':
				text = `Sequence (${type.elementType === 'string' ? 'String' : 'Int64'})`;
				break;
			default:
				text = type.formatted ?? 'Unknown';
		}
		return type.optional ? `${text}, optional` : text;
	}

	/** The flexibility and limits of a feature: ranges, enumerated shapes or sizes, the pixel format, a default value. */
	function constraints(type) {
		if (!type) return [];
		const out = [];
		if (type.kind === 'image' && type.pixelFormat) out.push(`Pixel format ${type.pixelFormat}`);
		if (Array.isArray(type.enumeratedShapes) && type.enumeratedShapes.length) out.push(`Shapes: ${type.enumeratedShapes.map(shape => shape.join(' × ')).join(', ')}`);
		if (Array.isArray(type.shapeRange) && type.shapeRange.length) out.push(`Shape range: ${type.shapeRange.map(range).join(' × ')}`);
		if (Array.isArray(type.enumeratedSizes) && type.enumeratedSizes.length) out.push(`Sizes: ${type.enumeratedSizes.map(size => `${size.width} × ${size.height}`).join(', ')}`);
		if (type.sizeRange && type.kind === 'image') out.push(`Size range: ${range(type.sizeRange.width)} × ${range(type.sizeRange.height)}`);
		if (type.sizeRange && type.kind === 'sequence') out.push(`Length ${range(type.sizeRange)}`);
		if (type.defaultValue !== undefined) out.push(`Default ${type.defaultValue}`);
		if (type.flexible && !out.length) out.push('Flexible shape');
		return out;
	}

	const COMPUTE_UNITS = { all: 'All', cpuOnly: 'CPU Only', cpuAndGPU: 'CPU and GPU', cpuAndNeuralEngine: 'CPU and Neural Engine' };
	const DEVICES = { neuralEngine: 'Neural Engine', gpu: 'GPU', cpu: 'CPU', unknown: 'Not Reported' };
	const KINDS = { mlmodel: 'Model', mlpackage: 'Package', mlmodelc: 'Compiled Model' };

	/** The one-line summary of the Core ML Models view: "12.3 MB · ML Program · Spec 7". */
	function modelLine(summary) {
		const parts = [bytes(summary.size)];
		parts.push(summary.encrypted ? `${summary.typeLabel ?? 'Compiled'}, Encrypted` : summary.typeLabel ?? KINDS[summary.kind] ?? summary.kind);
		if (summary.specificationVersion) parts.push(`Spec ${summary.specificationVersion}`);
		return parts.filter(Boolean).join(' · ');
	}

	return { bytes, ms, percent, featureType, constraints, modelLine, COMPUTE_UNITS, DEVICES, KINDS };
});
