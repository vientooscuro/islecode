import { expect, test } from 'bun:test';
import { findUsages } from '../lib/usage.js';

const files = [
	{ path: '/w/A.swift', text: 'let a = Author(context: c)\nlet r = NSFetchRequest<Author>(entityName: "Author")\nlet n = author.name\nlet other = Authority()\n' },
	{ path: '/w/B.m', text: '[NSEntityDescription entityForName:@"Author" inManagedObjectContext:c];\nNSString *x = @"name";\n' },
	{ path: '/w/C.swift', text: 'let unrelated = person.name\n' },
];

test('a renamed entity is found as a class and as a string, not inside another word', () => {
	const hits = findUsages(files, { entity: 'Author', className: 'Author' });
	expect(hits.map(hit => `${hit.path}:${hit.line}`)).toEqual(['/w/A.swift:1', '/w/A.swift:2', '/w/B.m:1']);
	expect(hits[0].column).toBe(9);
});

test('a renamed property is listed in files that use its entity, as key path, string or access', () => {
	const hits = findUsages(files, { entity: 'Author', className: 'Author', property: 'name' });
	expect(hits.map(hit => `${hit.path}:${hit.line}`)).toEqual(['/w/A.swift:3', '/w/B.m:2']);
	expect(findUsages([{ path: '/w/D.swift', text: '#keyPath(Foo.name)\n' }], { entity: 'Author', className: 'Author', property: 'name' }).length).toBe(1);
});

test('the list is bounded', () => {
	const big = { path: '/w/big.swift', text: 'Author\n'.repeat(2000) };
	expect(findUsages([big], { entity: 'Author', className: 'Author' }).length).toBe(500);
});
