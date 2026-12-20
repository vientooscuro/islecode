'use strict';
// Finds the previews a Swift file declares, for the code lens and for matching the kit's catalog to the file. A
// text scan: it skips comments and strings only roughly, which is enough for a lens on a line that starts with the macro.

/** [{ line (0-based), kind: 'macro'|'provider', name?, typeName? }] */
function scanPreviews(text) {
	const found = [];
	let inBlock = false;
	const lines = text.split('\n');
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index];
		if (inBlock) {
			inBlock = !line.includes('*/');
			continue;
		}
		const trimmed = line.trimStart();
		if (trimmed.startsWith('//')) {
			continue;
		}
		if (trimmed.startsWith('/*') && !trimmed.includes('*/')) {
			inBlock = true;
			continue;
		}
		if (/^#Preview\b/.test(trimmed)) {
			const name = /^#Preview\(\s*"((?:[^"\\]|\\.)*)"/.exec(trimmed)?.[1];
			found.push({ line: index, kind: 'macro', ...(name === undefined ? {} : { name }) });
			continue;
		}
		const provider = /^(?:(?:private|fileprivate|internal|public)\s+)?(?:struct|class|enum)\s+([A-Za-z_]\w*)\s*:[^{]*\bPreviewProvider\b/.exec(trimmed);
		if (provider) {
			found.push({ line: index, kind: 'provider', typeName: provider[1] });
		}
	}
	return found;
}

/**
 * The catalog entries (from the kit) that belong to a file. A macro preview carries `fileID` ("Module/File.swift") and
 * the line of its macro; a provider is matched by the type name the file declares.
 */
function previewsOfFile({ catalog, filePath, declared }) {
	const base = filePath.split('/').pop();
	const types = new Set(declared.filter(item => item.kind === 'provider').map(item => item.typeName));
	return catalog.filter(item => (item.fileID ? item.fileID.split('/').pop() === base : types.has(item.typeName?.split('.').pop())));
}

module.exports = { scanPreviews, previewsOfFile };
