// The port's product values for a platform: port/product.json and, on macOS, port/product.darwin.json over it, whose
// null removes a key. native/crates/config/src/product.rs merges the same files for the app.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const port = join(import.meta.dir, '../..');
const read = (name: string) => JSON.parse(readFileSync(join(port, name), 'utf8'));

export const baseProduct = () => read('product.json');
export const darwinProduct = () => read('product.darwin.json');

export function mergeProduct(product: object, overlay: object): Record<string, any> {
	return Object.fromEntries(Object.entries({ ...product, ...overlay }).filter(([, value]) => value !== null));
}

export function portProduct(platform: string = process.platform) {
	return mergeProduct(baseProduct(), platform === 'darwin' ? darwinProduct() : {});
}
