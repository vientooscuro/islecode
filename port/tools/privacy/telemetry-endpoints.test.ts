import { expect, test } from 'bun:test';
import { telemetryEndpoints } from './telemetry-endpoints.ts';

test('finds the endpoints of telemetry, experimentation and error reporting services', () => {
	const hosts = ['mobile.events.data.microsoft.com', 'default.exp-tas.com', 'o12.ingest.us.sentry.io', 'o12.ingest.sentry.io', 'us.i.posthog.com', 'api.segment.io', 'api2.amplitude.com', 'api-js.mixpanel.com', 'www.google-analytics.com'];
	for (const host of hosts) {
		expect(telemetryEndpoints(`x="https://${host}/v1"`)).toEqual([host]);
	}
});

test('a link to documentation or a package name is not an endpoint', () => {
	expect(telemetryEndpoints('https://docs.sentry.io/platforms @sentry/node https://posthog.com/docs https://segment.com segment.ion')).toEqual([]);
});
