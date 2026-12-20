import { lstatSync, readFileSync, realpathSync } from 'node:fs';

// 1DS/OneCollector, Application Insights, Azure Monitor, the experimentation service (TAS), GitHub Copilot telemetry, an
// Application Insights connection string's ingestion endpoint, and the services extensions report to: Sentry, PostHog,
// Segment, Amplitude, Mixpanel and Google Analytics.
const endpoints = /[a-z0-9.-]*events\.data\.microsoft\.com|vortex\.data\.microsoft\.com|dc\.services\.visualstudio\.com|dc\.applicationinsights\.[a-z.]+|[a-z0-9.-]*applicationinsights\.azure\.com|js\.monitor\.azure\.com|collector\.azure\.cn|[a-z0-9.-]*exp-tas\.com|copilot-telemetry\.githubusercontent\.com|IngestionEndpoint=[^;"']+|[a-z0-9.-]*\bingest\.(?:[a-z]+\.)?sentry\.io|(?:app|[a-z]+\.i)\.posthog\.com|(?:api\.segment\.io|cdn\.segment\.com)|api[0-9]?\.amplitude\.com|api(?:-[a-z]+)?\.mixpanel\.com|[a-z.]*google-analytics\.com/g;

/** The telemetry, experimentation and error reporting endpoints a file's text names. */
export function telemetryEndpoints(text: string): string[] {
	return [...new Set([...text.matchAll(endpoints)].map(match => match[0]))];
}

/** Endpoints a shipped executable names and reaches only on a command its user types. Each entry was read for the download
 * with `sha256`: another one is read again before its hash goes here. */
export const gatedEndpoints = [{
	file: 'sweetpad.sweetpad/cli/sweetpad',
	sha256: '9b07a06a13639ec1367d7f58c2ad1a5abfd04d0630bf673dc2d13535a58ba5c8',
	endpoint: 'o325723.ingest.us.sentry.io',
	gate: 'only `sweetpad feedback submit <file> --approve <digest>` sends, the report it printed before; SweetPad never runs it',
}];

/** Why `endpoint` in `file` is no finding, or undefined when it is one. */
export function endpointGate(file: string, endpoint: string): string | undefined {
	return gatedEndpoints.find(gated => file.endsWith(`/${gated.file}`) && gated.endpoint === endpoint)?.gate;
}

/** The endpoints `files` name, one line per file: the findings, and those behind a gate with what opens it. */
export function scanEndpoints(files: string[]): { findings: string[]; gated: string[] } {
	const scanned = new Set(files.filter(file => !lstatSync(file).isSymbolicLink()).map(file => realpathSync(file)));
	const [findings, gated]: string[][] = [[], []];
	for (const file of files) {
		// SweetPad's cli/sweetpad-dap is a link to the executable beside it.
		if (lstatSync(file).isSymbolicLink() && scanned.has(realpathSync(file))) {
			continue;
		}
		// latin1 keeps every byte, so a binary is searched as well as the text files.
		const names = telemetryEndpoints(readFileSync(file, 'latin1'));
		const open = names.filter(name => !endpointGate(file, name));
		if (open.length) {
			findings.push(`${file}: ${open.join(', ')}`);
		}
		for (const name of names.filter(name => !open.includes(name))) {
			gated.push(`${file}: ${name}, gated: ${endpointGate(file, name)}`);
		}
	}
	return { findings, gated };
}
