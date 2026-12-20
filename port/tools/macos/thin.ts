/** Every Mach-O file under `folder`. */
export async function machOFiles(folder: string): Promise<string[]> {
	const machO = [];
	for (const line of (await Bun.$`find ${folder} -type f -print0 | xargs -0 file -F ${'\t'}`.text()).split('\n')) {
		const [file, kind] = line.split('\t');
		// A universal file has a line for itself, then one per arch under `<file> (for architecture x86_64)`.
		if (!/ \(for architecture \w+\):?$/.test(file) && kind?.trim().startsWith('Mach-O')) {
			machO.push(file);
		}
	}
	return machO;
}

/** The architectures of a Mach-O, as lipo names them. */
export async function archs(file: string): Promise<string[]> {
	return (await Bun.$`lipo -archs ${file}`.text()).trim().split(' ');
}

/** Cuts a universal Mach-O to `arch` in place; a file of one arch stays as it is. */
export async function thin(file: string, arch: string) {
	const found = await archs(file);
	if (!found.includes(arch)) {
		throw new Error(`${file} has no ${arch} (${found.join(' ')})`);
	}
	if (found.length > 1) {
		await Bun.$`lipo ${file} -thin ${arch} -output ${file}`;
	}
}
