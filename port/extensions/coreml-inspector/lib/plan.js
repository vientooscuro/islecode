'use strict';
// The compute plan summary: from the helper's rows (one per ML program operation or neural network layer, see
// helper/Plan.swift), the share of operations each device is preferred for, the share of the estimated cost when
// Core ML gives one, and the operations that cannot run on the Neural Engine, costliest first.

const DEVICES = ['neuralEngine', 'gpu', 'cpu'];
/** Operations that hold weights, not work: counted apart so that they do not swamp the shares (Xcode's report leaves them out too). */
const CONSTANT_OPERATIONS = new Set(['const']);
const MAX_LISTED = 200;

function summarizePlan(result, { maxListed = MAX_LISTED } = {}) {
	const rows = Array.isArray(result?.rows) ? result.rows : [];
	const devices = Object.fromEntries([...DEVICES, 'unknown'].map(device => [device, { count: 0, cost: 0 }]));
	const blocked = [];
	const blockedTypes = new Map();
	let total = 0;
	let constants = 0;
	let costTotal = 0;
	let costKnown = 0;
	let movable = 0;
	for (const row of rows) {
		const [type, preferred, supported = [], cost, name = '', fn = ''] = row;
		if (CONSTANT_OPERATIONS.has(type)) {
			constants++;
			continue;
		}
		total++;
		const device = DEVICES.includes(preferred) ? preferred : 'unknown';
		devices[device].count++;
		if (typeof cost === 'number' && Number.isFinite(cost)) {
			devices[device].cost += cost;
			costTotal += cost;
			costKnown++;
		}
		const list = Array.isArray(supported) ? supported : [];
		if (device !== 'unknown' && !list.includes('neuralEngine')) {
			blocked.push({ type, name, function: fn, preferred: device, supported: list, cost: typeof cost === 'number' ? cost : undefined });
			const group = blockedTypes.get(type) ?? { type, count: 0, cost: 0 };
			group.count++;
			group.cost += typeof cost === 'number' ? cost : 0;
			blockedTypes.set(type, group);
		} else if (device !== 'neuralEngine' && device !== 'unknown' && list.includes('neuralEngine')) {
			movable++;
		}
	}
	const share = (part, whole) => (whole > 0 ? part / whole : 0);
	const hasCost = costKnown > 0 && costTotal > 0;
	blocked.sort((a, b) => (b.cost ?? -1) - (a.cost ?? -1) || a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
	return {
		structure: result?.structure,
		loadMs: result?.loadMs,
		truncated: Boolean(result?.truncated),
		operations: total,
		constants,
		hasCost,
		devices: Object.fromEntries(Object.entries(devices).map(([device, value]) => [device, { count: value.count, share: share(value.count, total), costShare: hasCost ? share(value.cost, costTotal) : undefined }])),
		notOnNeuralEngine: { count: blocked.length, cost: hasCost ? share(blocked.reduce((sum, item) => sum + (item.cost ?? 0), 0), costTotal) : undefined, listed: blocked.slice(0, maxListed).map(item => ({ ...item, costShare: hasCost && item.cost !== undefined ? share(item.cost, costTotal) : undefined })) },
		notOnNeuralEngineByType: [...blockedTypes.values()].map(group => ({ type: group.type, count: group.count, costShare: hasCost ? share(group.cost, costTotal) : undefined })).sort((a, b) => (b.costShare ?? 0) - (a.costShare ?? 0) || b.count - a.count || a.type.localeCompare(b.type)),
		supportedOnNeuralEngineElsewhere: movable,
	};
}

module.exports = { summarizePlan, DEVICES, CONSTANT_OPERATIONS };
