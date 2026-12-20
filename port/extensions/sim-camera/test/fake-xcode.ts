// A stand-in for rscode.xcode's API (port/extensions/xcode/api.js): the selection, the runner and the simulator helpers
// Simulator Camera calls, recording what they were asked. The launched app prints two lines and runs until stopped.
import fs from 'node:fs';
const { parseLaunch } = require('../../xcode/lib/simctl');

export const simulator = { id: '12B1D6D9-0C7A-4CE8-9E2B-6B18F89B9C57', type: 'iOSSimulator', name: 'iPhone 17' };

export function fakeXcode({ destination = simulator as any, buildCode = 0, platform = 'iphonesimulator', debugging = false } = {}) {
	const calls: any[][] = [];
	const launches: { env: Record<string, string>; control: any }[] = [];
	let exit!: (code: number) => void;
	const api = {
		calls,
		launches,
		released: false,
		exit: (code = 0) => exit?.(code),
		requireTrust: async () => true,
		selection: async () => ({ container: { kind: 'project', path: '/work/App.xcodeproj' }, scheme: 'App', configuration: 'Debug', destination, derivedDataPath: '/dd', root: '/work' }),
		isDebuggingSimulator: () => debugging,
		isSimulatorDebugSession: () => true,
		holdSimulator: () => ({ ready: async () => {}, dispose: () => void (api.released = true) }),
		installSimulatorApp: async (_capture: any, udid: string, appPath: string) => (calls.push(['install', udid, appPath]), { code: 0, stdout: '', stderr: '' }),
		parseLaunch,
		runner: (signal?: AbortSignal) => ({
			log() {},
			capture: async (file: string, args: string[]) => {
				calls.push(['capture', file, ...args]);
				if (file === 'xcodebuild' && args[0] === '-version') return { code: 0, stdout: 'Xcode 27.2\nBuild version 27B52\n', stderr: '' };
				if (args.includes('--show-sdk-path')) return { code: 0, stdout: '/sdk\n', stderr: '' };
				if (args.includes('--show-sdk-version')) return { code: 0, stdout: '27.2\n', stderr: '' };
				if (args.includes('clang')) fs.writeFileSync(args[args.indexOf('-o') + 1], 'dylib');
				if (args.includes('-showBuildSettings')) {
					return { code: 0, stdout: JSON.stringify([{ buildSettings: { PRODUCT_TYPE: 'com.apple.product-type.application', TARGET_BUILD_DIR: '/dd/Build/Products/Debug-iphonesimulator', FULL_PRODUCT_NAME: 'App.app', PRODUCT_BUNDLE_IDENTIFIER: 'com.example.app', PRODUCT_NAME: 'App', PLATFORM_NAME: platform } }]), stderr: '' };
				}
				if (args[1] === 'boot') return { code: 149, stdout: '', stderr: 'Unable to boot device in current state: Booted' };
				return { code: 0, stdout: '', stderr: '' };
			},
			stream: async (file: string, args: string[], options: any) => {
				calls.push(['stream', file, ...args]);
				if (file === 'xcodebuild') {
					if (buildCode !== 0) options.onStderr('/work/App/View.swift:3:1: error: cannot find type');
					return { code: buildCode };
				}
				const control = options.env.SIMCTL_CHILD_RS_SIMCAM_CONTROL;
				launches.push({ env: options.env, control: control && JSON.parse(fs.readFileSync(control, 'utf8')) });
				options.onStdout('com.example.app: 4242');
				options.onStdout('FIXTURE second=1 frames=30');
				options.onStderr('[SimulatorCamera] Playing face.mov');
				return new Promise(resolve => {
					exit = code => resolve({ code });
					signal?.addEventListener('abort', () => resolve({ code: null, aborted: true }), { once: true });
				});
			},
		}),
	};
	return api;
}
