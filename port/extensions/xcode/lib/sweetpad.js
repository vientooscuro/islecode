'use strict';

const EXTENSION_ID = 'sweetpad.sweetpad';
const COMMANDS = {
	run: 'sweetpad.build.launch',
	build: 'sweetpad.build.build',
	stop: 'sweetpad.build.stop',
	clean: 'sweetpad.build.clean',
	test: 'sweetpad.build.test',
	chooseScheme: 'sweetpad.build.setDefaultScheme',
	chooseDestination: 'sweetpad.destinations.select',
};

// Can `id` be run now? SweetPad activates on its own events, so activate it when it is installed but idle.
async function plan({ extension, id, has }) {
	if (!extension) {
		return { ok: false, reason: 'missing' };
	}
	if (!extension.isActive) {
		try {
			await extension.activate();
		} catch {
			return { ok: false, reason: 'activation' };
		}
	}
	return (await has(id)) ? { ok: true } : { ok: false, reason: 'command' };
}

function message(reason) {
	switch (reason) {
		case 'missing':
			return 'SweetPad (sweetpad.sweetpad) is not installed or disabled. Enable it to launch Xcode projects on devices and simulators.';
		case 'command':
			return 'SweetPad is enabled but does not provide this command. Update SweetPad.';
		default:
			return 'SweetPad failed to start. See the SweetPad output for details.';
	}
}

module.exports = { EXTENSION_ID, COMMANDS, plan, message };
