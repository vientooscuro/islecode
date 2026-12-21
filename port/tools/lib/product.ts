// The port's product.json and macOS overlay use null to remove inherited keys.
// native/crates/config/src/product.rs merges the same files for the app.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const port = join(import.meta.dir, '../..');
const read = (name: string) => JSON.parse(readFileSync(join(port, name), 'utf8'));

export const baseProduct = (upstream: object = {}) => mergeProduct(upstream, read('product.json'));
export const darwinProduct = () => read('product.darwin.json');

export function mergeProduct(product: object, overlay: object): Record<string, any> {
	return Object.fromEntries(Object.entries({ ...product, ...overlay }).filter(([, value]) => value !== null));
}

export function portProduct(platform: string = process.platform, upstream: object = {}) {
	const product = baseProduct(upstream);
	return platform === 'darwin' ? mergeProduct(product, darwinProduct()) : product;
}
