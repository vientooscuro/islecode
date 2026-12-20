import { expect, test } from 'bun:test';
const { scanPreviews, previewsOfFile } = require('../lib/scan');

test('finds macros and providers, skips comments', () => {
	const found = scanPreviews(['#Preview {', '  Text("a")', '}', '// #Preview("no")', '/*', '#Preview("in block")', '*/', '#Preview("Named, with \\"quote\\"", traits: .landscapeLeft) {', '}', 'struct A_Previews: PreviewProvider {', '}', 'private struct B: View, PreviewProvider {', '}'].join('\n'));
	expect(found).toEqual([
		{ line: 0, kind: 'macro' },
		{ line: 7, kind: 'macro', name: 'Named, with \\"quote\\"' },
		{ line: 9, kind: 'provider', typeName: 'A_Previews' },
		{ line: 11, kind: 'provider', typeName: 'B' },
	]);
});

test('a catalog entry belongs to the file by file id or provider type', () => {
	const catalog = [
		{ id: 'M/One.swift:3', fileID: 'M/One.swift', typeName: '' },
		{ id: 'M/Two.swift:3', fileID: 'M/Two.swift', typeName: '' },
		{ id: 'M.A_Previews#0', fileID: '', typeName: 'M.A_Previews' },
		{ id: 'M.Other#0', fileID: '', typeName: 'M.Other' },
	];
	const declared = scanPreviews('struct A_Previews: PreviewProvider {}');
	expect(previewsOfFile({ catalog, filePath: '/w/One.swift', declared: [] }).map(item => item.id)).toEqual(['M/One.swift:3']);
	expect(previewsOfFile({ catalog, filePath: '/w/A.swift', declared }).map(item => item.id)).toEqual(['M.A_Previews#0']);
});
