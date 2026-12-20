// A stand-in for rscode.xcode's API (port/extensions/xcode/api.js): the selection, the runner that builds the library,
// and launchSimulatorApp, which records its options, reports the launch and runs until stopped or exit() is called.
import fs from 'node:fs';

export const simulator = { id: '12B1D6D9-0C7A-4CE8-9E2B-6B18F89B9C57', type: 'iOSSimulator', name: 'iPhone 17' };

export function fakeXcode({ destination = simulator as any, failure = undefined as string | undefined } = {}) {
	const calls: any[][] = [];
	const launches: { environment: Record<string, string>; control: any; selection: any }[] = [];
	let exit!: (code: number) => void;
	const api = {
		calls,
		launches,
		exit: (code = 0) => exit?.(code),
		requireTrust: async () => true,
		selection: async () => ({ container: { kind: 'project', path: '/work/App.xcodeproj' }, scheme: 'App', configuration: 'Debug', destination, derivedDataPath: '/dd', root: '/work' }),
		isSimulatorDebugSession: () => true,
		runner: () => ({
			log() {},
			capture: async (file: string, args: string[]) => {
				calls.push(['capture', file, ...args]);
				if (file === 'xcodebuild' && args[0] === '-version') return { code: 0, stdout: 'Xcode 27.2\nBuild version 27B52\n', stderr: '' };
				if (args.includes('--show-sdk-path')) return { code: 0, stdout: '/sdk\n', stderr: '' };
				if (args.includes('--show-sdk-version')) return { code: 0, stdout: '27.2\n', stderr: '' };
				if (args.includes('clang')) fs.writeFileSync(args[args.indexOf('-o') + 1], 'dylib');
				return { code: 0, stdout: '', stderr: '' };
			},
		}),
		launchSimulatorApp: async ({ selection, environment, signal, onLaunch }: any) => {
			calls.push(['launchSimulatorApp']);
			const control = environment.RS_SIMCAM_CONTROL;
			launches.push({ environment, selection, control: control && JSON.parse(fs.readFileSync(control, 'utf8')) });
			if (failure) throw new Error(failure);
			onLaunch({ udid: simulator.id, bundleId: 'com.example.app' });
			return new Promise(resolve => {
				exit = code => resolve({ code });
				signal.addEventListener('abort', () => resolve({ aborted: true }), { once: true });
			});
		},
	};
	return api;
}
