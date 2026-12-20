// The document types build/lib/electron.ts gives VS Code's Info.plist, as @vscode/gulp-electron writes them, read from
// that file for a machine without a reference build to copy the Info.plist of. The module itself loads gulp and
// Electron's download code, so only its type helpers and the list are evaluated.
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

type DocumentType = { name: string; role: string; ostypes: string[]; extensions: string[]; iconFile: string; utis?: string[] };

export function documentTypes(vscodeSrc: string, product: { nameLong: string }) {
	const file = join(vscodeSrc, 'build/lib/electron.ts');
	const source = readFileSync(file, 'utf8');
	const part = (start: string, end: string) => {
		const from = source.indexOf(start);
		const to = source.indexOf(end, from);
		if (from < 0 || to < 0) {
			throw new Error(`${file}: no ${start} before ${JSON.stringify(end)}`);
		}
		return source.slice(from, to + end.length);
	};
	const helpers = ['isDocumentSuffix', 'darwinBundleDocumentType', 'darwinBundleDocumentTypes'].map(name => part(`function ${name}(`, '\n}\n'));
	const list = part('\tdarwinBundleDocumentTypes: [', '\n\t],').replace('\tdarwinBundleDocumentTypes: ', '').replace(/,$/, '');
	const code = new Bun.Transpiler({ loader: 'ts', deadCodeElimination: false }).transformSync(`${helpers.join('\n')}\nglobalThis.types = ${list};`).replace('globalThis.types =', 'return');
	const types: DocumentType[] = new Function('product', code)(product);
	return types.map(type => ({
		CFBundleTypeName: type.name,
		CFBundleTypeRole: type.role,
		CFBundleTypeOSTypes: type.ostypes,
		CFBundleTypeExtensions: type.extensions,
		CFBundleTypeIconFile: basename(type.iconFile),
		...(type.utis ? { LSItemContentTypes: type.utis } : {}),
	}));
}
