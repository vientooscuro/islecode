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
