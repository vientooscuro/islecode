'use strict';
// Upper bounds also apply when the producer understates a count.
const MAX_NODES = 400_000;
const MAX_EDGES = 1_200_000;
class GraphError extends Error {}

function identifier(value, fallback) {
	// Snapshot string tables can also contain file names, property values and entire scripts.
	return typeof value === 'string' && value.length <= 160 && /^[\p{L}_$][\p{L}\p{M}\p{N}_$.<>:,?*()[\] -]*$/u.test(value) ? value : fallback;
}

module.exports = { MAX_NODES, MAX_EDGES, GraphError, identifier };
