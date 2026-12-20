import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { endpointGate, gatedEndpoints, scanEndpoints, telemetryEndpoints } from './telemetry-endpoints.ts';

test('finds the endpoints of telemetry, experimentation and error reporting services', () => {
	const hosts = ['mobile.events.data.microsoft.com', 'default.exp-tas.com', 'o12.ingest.us.sentry.io', 'o12.ingest.sentry.io', 'us.i.posthog.com', 'api.segment.io', 'api2.amplitude.com', 'api-js.mixpanel.com', 'www.google-analytics.com'];
	for (const host of hosts) {
		expect(telemetryEndpoints(`x="https://${host}/v1"`)).toEqual([host]);
	}
});

test('a link to documentation or a package name is not an endpoint', () => {
	expect(telemetryEndpoints('https://docs.sentry.io/platforms @sentry/node https://posthog.com/docs https://segment.com segment.ion')).toEqual([]);
});

test('a gated endpoint is excused in its own file only', () => {
	const [{ file, endpoint, gate }] = gatedEndpoints;
	expect(endpointGate(`/app/extensions/${file}`, endpoint)).toBe(gate);
	expect(endpointGate(`/app/extensions/${file}`, 'o1.ingest.us.sentry.io')).toBeUndefined();
	expect(endpointGate('/app/extensions/sweetpad.sweetpad/out/extension.js', endpoint)).toBeUndefined();
	expect(endpointGate(`/app/extensions/not-${file}`, endpoint)).toBeUndefined();
});

test('a gate was read for the download port/product.json pins', () => {
	const product = JSON.parse(readFileSync(join(import.meta.dir, '../../product.json'), 'utf8'));
	const pinned = product.portBuiltInExtensions.flatMap((extension: { download?: { sha256: string } }) => extension.download?.sha256 ?? []);
	expect(gatedEndpoints.map(({ sha256 }) => sha256)).toEqual(pinned);
});

test('a scan reports a gated endpoint apart from a finding, and a link to a scanned file once', () => {
	const tmp = mkdtempSync(join(tmpdir(), 'endpoints-'));
	const [{ file, endpoint, gate }] = gatedEndpoints;
	const [cli, link, other] = [join(tmp, file), join(tmp, `${file}-dap`), join(tmp, 'extension.js')];
	mkdirSync(join(cli, '..'), { recursive: true });
	writeFileSync(cli, Buffer.concat([Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), Buffer.from(`https://${endpoint}/1`)]));
	symlinkSync('sweetpad', link);
	writeFileSync(other, `"https://${endpoint}/1"`);
	expect(scanEndpoints([cli, link])).toEqual({ findings: [], gated: [`${cli}: ${endpoint}, gated: ${gate}`] });
	expect(scanEndpoints([cli, link, other]).findings).toEqual([`${other}: ${endpoint}`]);
	// A link to a file outside the list is scanned itself.
	expect(scanEndpoints([link]).findings).toEqual([`${link}: ${endpoint}`]);
	rmSync(tmp, { recursive: true, force: true });
});
