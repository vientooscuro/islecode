/** The checkout and the app bundle use the same counters and deployment target. */
export async function buildProcessMetrics(source: string, output: string, arch: 'arm64' | 'x86_64') {
	await Bun.$`xcrun --sdk macosx clang -std=c11 -arch ${arch} -mmacosx-version-min=13.0 -O2 -framework IOKit -framework CoreFoundation ${source} -o ${output}`;
}
