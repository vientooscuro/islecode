// 1DS/OneCollector, Application Insights, Azure Monitor, the experimentation service (TAS), GitHub Copilot telemetry, an
// Application Insights connection string's ingestion endpoint, and the services extensions report to: Sentry, PostHog,
// Segment, Amplitude, Mixpanel and Google Analytics.
const endpoints = /[a-z0-9.-]*events\.data\.microsoft\.com|vortex\.data\.microsoft\.com|dc\.services\.visualstudio\.com|dc\.applicationinsights\.[a-z.]+|[a-z0-9.-]*applicationinsights\.azure\.com|js\.monitor\.azure\.com|collector\.azure\.cn|[a-z0-9.-]*exp-tas\.com|copilot-telemetry\.githubusercontent\.com|IngestionEndpoint=[^;"']+|[a-z0-9.-]*\bingest\.(?:[a-z]+\.)?sentry\.io|(?:app|[a-z]+\.i)\.posthog\.com|(?:api\.segment\.io|cdn\.segment\.com)|api[0-9]?\.amplitude\.com|api(?:-[a-z]+)?\.mixpanel\.com|[a-z.]*google-analytics\.com/g;

/** The telemetry, experimentation and error reporting endpoints a file's text names. */
export function telemetryEndpoints(text: string): string[] {
	return [...new Set([...text.matchAll(endpoints)].map(match => match[0]))];
}
