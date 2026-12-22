import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const chrome = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

function runPage(scenario: string, name = 'target-settings') {
	const folder = mkdtempSync(join(tmpdir(), 'target-settings-'));
	try {
		const script = readFileSync(join(import.meta.dir, `../webview/${name}.js`), 'utf8');
		const html = join(folder, 'index.html');
		writeFileSync(html, `<!doctype html><div id="app"></div>
<script>
const sent = [];
let saved;
const acquireVsCodeApi = () => ({ postMessage: message => sent.push(message), setState: data => saved = data, getState: () => saved });
${script}
${scenario}
</script>`);
		const result = spawnSync(chrome, ['--headless=new', '--force-dark-mode', '--disable-background-networking', '--no-first-run', '--disable-gpu', `--user-data-dir=${folder}/profile`, '--dump-dom', pathToFileURL(html).href], { encoding: 'utf8', timeout: 20000 });
		expect(result.status).toBe(0);
		return JSON.parse(/<body>([^<]+)<\/body>/.exec(result.stdout)?.[1] ?? 'null');
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}

test.skipIf(!existsSync(chrome))('Mac Catalyst renders inherited and mixed values and submits only deliberate changes', () => {
	const { load } = require('../lib/pbxproj');
	const { readFields } = require('../lib/target-fields');
	const model = load(readFileSync(join(import.meta.dir, 'fixtures/pbx/groups.pbxproj'), 'utf8'), '/w/GroupsApp.xcodeproj');
	const app = model.targets.find((target: any) => target.name === 'GroupsApp');
	const fields = () => readFields(model, app, {});
	const initial = fields();
	for (const config of model.configurations()) config.settings.SUPPORTS_MACCATALYST = 'YES';
	const inherited = fields();
	const configs = model.configurations(app.id);
	for (const config of configs) config.settings.TARGETED_DEVICE_FAMILY = '1';
	const phone = fields();
	for (const config of configs) config.settings.TARGETED_DEVICE_FAMILY = '1,2';
	configs[0].settings['TARGETED_DEVICE_FAMILY[sdk=macosx*]'] = '6';
	const mixed = fields();
	configs[1].settings['TARGETED_DEVICE_FAMILY[sdk=macosx*]'] = '$(UNKNOWN)';
	const unresolved = fields();
	configs[1].settings['TARGETED_DEVICE_FAMILY[arch=arm64]'] = '2';
	expect(runPage(`
const render = fields => window.dispatchEvent(new MessageEvent('message', { data: { type: 'state', state: {
	target: { name: 'GroupsApp', productType: 'Application' }, configurations: ['Debug', 'Release'], teams: [], fields, resolvedLoaded: [],
	settings: { Debug: [{ key: 'TARGETED_DEVICE_FAMILY', level: 'target', source: 'target', value: '1,2' }] }
} } }));
const control = id => document.querySelector('section[aria-label="Deployment"] #field-' + id);
const choose = (id, value) => {
	const input = control(id);
	input.value = value;
	input.dispatchEvent(new Event('change'));
};
render(${JSON.stringify(initial)});
const hidden = !control('macCatalystInterface');
choose('macCatalyst', 'YES');
render(${JSON.stringify(inherited)});
const label = control('macCatalyst').selectedOptions[0].textContent;
const mode = control('macCatalystInterface').selectedOptions[0].textContent;
control('macCatalystInterface').closest('.field').querySelector('.origin').click();
const origin = document.activeElement.getAttribute('aria-label');
document.querySelector('#tab-general').click();
render(${JSON.stringify(phone)});
const phone = control('macCatalystInterface').selectedOptions[0].textContent;
const enabled = !control('macCatalystInterface').disabled;
choose('macCatalystInterface', '6');
render(${JSON.stringify(mixed)});
const mixed = control('macCatalystInterface').selectedOptions[0].textContent;
choose('macCatalystInterface', '');
render(${JSON.stringify(unresolved)});
const disabled = control('macCatalystInterface').disabled;
render(${JSON.stringify(fields())});
const conditional = control('macCatalystInterface').closest('.field').querySelector('.hint').textContent;
document.body.textContent = JSON.stringify([hidden, label, mode, origin, phone, enabled, mixed, disabled, conditional, sent.slice(1)]);
`)).toEqual([true, 'Inherited (On)', 'Inherited (Scale to Match iPad)', 'Value of TARGETED_DEVICE_FAMILY', 'Inherited (Device Family 1)', true, 'Mixed', true, expect.stringMatching(/Debug  Optimize for Mac.*Release  Unavailable/), [
		{ type: 'setField', id: 'macCatalyst', value: 'YES' },
		{ type: 'setField', id: 'macCatalystInterface', value: '6' },
		{ type: 'setField', id: 'macCatalystInterface', value: '' },
	]]);
}, 25000);

test.skipIf(!existsSync(chrome))('General and Capabilities render editable fields and retain existing values', () => {
	expect(runPage(`
window.dispatchEvent(new MessageEvent('message', { data: { type: 'state', state: {
	target: { name: 'App', productType: 'Application' }, configurations: ['Debug'], teams: ['FIRST'],
	fields: [{ id: 'team', label: 'Team', value: 'FIRST', sources: {} }],
	capabilityFiles: {}, capabilities: [{ id: 'groups', label: 'App Groups', enabled: true, values: ['group.example'] }]
} } }));
const team = () => document.querySelector('#field-team');
const rows = () => [...document.querySelectorAll('#team-list [role="option"]')];
const options = () => rows().map(row => [...row.querySelectorAll('.team-text > *')].map(part => part.textContent).join(' | '));
const search = () => document.querySelector('#teams input');
const key = name => search().dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
const type = text => { search().value = text; search().dispatchEvent(new Event('input')); };
team().click();
const initial = [team().querySelector('.team-name').textContent, options()];
window.dispatchEvent(new MessageEvent('message', { data: { type: 'accountTeams', supported: true, complete: true, teams: [{ id: 'AAAAAAAAAA', name: 'My Company', kind: 'Company/Organization' }, { id: 'FIRST', name: 'Me', kind: 'Individual' }] } }));
initial.push(team().querySelector('.team-name').textContent, options(), document.activeElement === search());
type('comp');
key('Enter');
initial.push(document.querySelector('#teams'), document.activeElement === team());
team().click();
key('ArrowDown');
key('Enter');
team().click();
document.querySelector('.teams-foot button').click();
team().click();
type('zzzzz11111');
initial.push(options());
key('Enter');
team().click();
key('Enter');
team().click();
key('Escape');
initial.push(document.querySelector('#teams'));
document.querySelector('#tab-capabilities').click();
const text = document.querySelector('textarea');
document.querySelector('.cap-values button')?.click();
document.body.textContent = JSON.stringify([...initial, text?.value, sent.slice(1)]);
`)).toEqual([
		'FIRST', ['FIRST | Only named by the project', 'None | Leave the target without a team'],
		'Me', ['My Company | Organization  ·  AAAAAAAAAA', 'Me | Individual  ·  FIRST', 'None | Leave the target without a team'],
		true, null, true, ['Use ZZZZZ11111 | A team outside your accounts'], null, 'group.example', [
			{ type: 'setField', id: 'team', value: 'AAAAAAAAAA' },
			{ type: 'setField', id: 'team', value: '' },
			{ type: 'openAccounts' },
			{ type: 'setField', id: 'team', value: 'ZZZZZ11111' },
			{ type: 'setCapability', id: 'groups', enabled: true, values: ['group.example'], requestId: expect.any(Number) },
		],
	]);
}, 25000);

test.skipIf(!existsSync(chrome))('Info edits dictionary entries inside arrays using their typed paths and displayed revision', () => {
	expect(runPage(`
const state = {
	target: { name: 'App', productType: 'Application' }, configurations: ['Debug'], fields: [],
	info: { mode: 'file', file: 'Info.plist', revision: 12, rows: [
		{ key: 'Links', kind: 'array', editable: true, children: [
			{ key: 0, kind: 'dict', editable: true, children: [
				{ key: 'Enabled', kind: 'bool', editable: true, value: 'false' },
				{ key: 'Stamp', kind: 'date', editable: false, value: '2025-01-01' },
			] }
		] }
	] }
};
window.dispatchEvent(new MessageEvent('message', { data: { type: 'state', state } }));
document.querySelector('#tab-info').click();
const click = label => document.querySelector('[aria-label="' + label + '"]')?.click();
click('Expand Links');
click('Expand Links / 0');
const input = document.querySelector('[aria-label="Value of Links / 0 / Enabled"]');
if (input) { input.value = 'true'; input.dispatchEvent(new Event('change')); }
click('Remove Links / 0 / Stamp');
click('Add to Links');
const type = document.querySelector('[aria-label="New item type"]');
if (type) { type.value = 'dict'; type.dispatchEvent(new Event('change')); }
click('Insert Item');
click('Remove Links / 0 / Enabled');
document.body.textContent = JSON.stringify(sent.slice(1));
`)).toEqual([
		{ type: 'setInfoValue', path: ['Links', 0, 'Enabled'], revision: 12, kind: 'bool', value: 'true', add: false },
		{ type: 'setInfoValue', path: ['Links', 1], revision: 12, kind: 'dict', value: '', add: true, requestId: expect.any(Number) },
		{ type: 'removeInfoValue', path: ['Links', 0, 'Enabled'], revision: 12 },
	]);
}, 25000);

test.skipIf(!existsSync(chrome))('Jump to Setting finds nested properties and a configuration without changing any other setting', () => {
	expect(runPage(`
const setting = { key: 'SWIFT_OPTIMIZATION_LEVEL', value: '-O', level: 'project', source: 'project' };
const state = {
	target: { name: 'App', productType: 'Application' }, project: 'Example.xcodeproj', configurations: ['Debug', 'Release'],
	fields: [{ id: 'version', label: 'Version', value: '1.0', key: 'MARKETING_VERSION', sources: {} }],
	info: { mode: 'file', file: 'Info.plist', revision: 12, rows: [{ key: 'Links', kind: 'dict', editable: true, children: [
		{key:'CallbackURL', kind: 'string', editable: true, value: 'test'}
	] }] },
	settings: { Debug: [{ ...setting, value: '-Onone' }], Release: [setting] }, resolvedLoaded: [],
	targets: ['App', 'Kit'], packages: []
};
window.dispatchEvent(new MessageEvent('message', { data: { type: 'state', state } }));
const find = document.querySelector('[role="combobox"]');
const jump = query => {
	find.focus(); find.value = query; find.dispatchEvent(new Event('input'));
	find.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
	return document.activeElement.getAttribute('aria-label');
};
if (find) {
	const focus = [jump('marketing version'), jump('callback'), jump('release swift optimization')];
	const value = document.activeElement;
	value.value = '-Osize'; value.dispatchEvent(new Event('change'));
	const target = document.querySelector('select[aria-label="Target"]');
	target.value = 'Kit'; target.dispatchEvent(new Event('change'));
	document.body.textContent = JSON.stringify([focus, target.value, sent.slice(1)]);
}
`)).toEqual([
		['Version', 'Value of Links / CallbackURL', 'Value of SWIFT_OPTIMIZATION_LEVEL'], 'App', [
			{ type: 'setBuildSetting', key: 'SWIFT_OPTIMIZATION_LEVEL', value: '-Osize', level: 'project', configuration: 'Release' },
			{ type: 'switchTarget', target: 'Kit' },
		],
	]);
}, 25000);

test.skipIf(!existsSync(chrome))('device controls use stored family values, and an unapplied capability survives a tab change and refresh', () => {
	expect(runPage(`
const state = {
	target: { name: 'App', productType: 'Application' }, configurations: ['Debug', 'Release'],
	fields: [{ id: 'devices', label: 'Devices', mixed: true, value: '', sources: {}, perConfiguration: {Debug: '1', Release: '2'},
		options: [{ value:'1', label:'iPhone' }, { value:'2', label:'iPad' }, { value:'1,2', label:'iPhone and iPad' }] }],
	capabilityFiles: {}, capabilities: [{ id:'appGroups', label:'App Groups', enabled:true, values:['group.one'] }]
};
const refresh = () => window.dispatchEvent(new MessageEvent('message', { data: { type:'state', state } }));
refresh();
const choice = document.querySelector('input[type="radio"][value="1,2"]');
const original = document.querySelectorAll('input[type="radio"]:checked').length;
choice?.focus();
choice?.click();
Object.assign(state.fields[0], { mixed: false, value: '1,2' });
refresh();
const focused = document.activeElement.value;
document.querySelector('#tab-capabilities').click();
const input = document.querySelector('textarea');
input.value = 'group.unapplied';
input.dispatchEvent(new Event('input', { bubbles: true }));
document.querySelector('#tab-general').click();
document.querySelector('#tab-capabilities').click();
refresh();
const draft = document.querySelector('textarea').value;
document.querySelector('.cap-values button')?.click();
document.body.textContent = JSON.stringify([original, focused, draft, sent.slice(1)]);
`)).toEqual([0, '1,2', 'group.unapplied', [
		{ type: 'setField', id: 'devices', value: '1,2' },
		{ type: 'setCapability', id: 'appGroups', enabled: true, values: ['group.unapplied'], requestId: expect.any(Number) },
	]]);
}, 25000);

test.skipIf(!existsSync(chrome))('property list additions and build overrides keep independent drafts when the project refreshes', () => {
	expect(runPage(`
const state = {
	target: { name:'App' }, configurations:['Debug','Release'], fields: [], settings:{}, resolvedLoaded:[],
	info: { mode:'file', file:'Info.plist', revision:12, rows: [{ key:'Links', kind:'dict', editable:true, children:[] }] },
};
const refresh = () => window.dispatchEvent(new MessageEvent('message', { data: { type:'state', state } }));
const tab = id => document.querySelector('#tab-' + id).click();
const control = name => document.querySelector('[aria-label="' + name + '"]');
const type = (name, value) => {
	const field = control(name);
	field.value = value;
	field.dispatchEvent(new Event('input'));
	field.dispatchEvent(new Event('change'));
};
refresh();
tab('info');
control('Add to Links').click();
type('New key', 'Callback');
type('New item type', 'integer');
type('New item value', '42');
tab('settings');
document.querySelector('.toolbar button').click();
type('New setting name', 'OTHER_SWIFT_FLAGS');
type('New setting value', '-DDEMO');
type('Level', 'project');
type('Configuration of the new setting', 'Release');
tab('info');
state.info.revision++;
refresh();
control('Insert Item').click();
window.dispatchEvent(new MessageEvent('message', { data: { type:'notice', text:'Conflict' } }));
refresh();
const retry = control('New item value')?.value;
tab('settings');
document.querySelector('.editor .row-actions button:last-child').click();
document.body.textContent = JSON.stringify([retry, sent.slice(1)]);
`)).toEqual(['42', [
		{ type: 'setInfoValue', path: ['Links', 'Callback'], revision: 13, kind: 'integer', value: '42', add: true, requestId: expect.any(Number) },
		{ type: 'setBuildSetting', key: 'OTHER_SWIFT_FLAGS', level: 'project', configuration: 'Release', value: '-DDEMO', requestId: expect.any(Number) },
	]]);
}, 25000);

test.skipIf(!existsSync(chrome))('Signing highlights configuration differences without requesting profiles until asked', () => {
	expect(runPage(`
const target = { name: 'Debug', platform: 'iOS', style: 'Automatic', team: 'Shared', identity: 'Developer', signingAllowed: true };
const state = { target: 'App', project: 'App.xcodeproj', targets:['App', 'Kit'], configurations:[target, { ...target, name: 'Release', identity: 'Distribution' }] };
const post = profiles => window.dispatchEvent(new MessageEvent('message', { data: { type:'state', state, profiles } }));
post();
const action = text => Array.from(document.querySelectorAll('button')).find(el => el.textContent.trim() === text)?.click();
action('Differences Only');
const visible = document.body.innerText;
action('Read Profiles');
action('Read Profiles');
window.dispatchEvent(new MessageEvent('message', {data:{type:'failed', request:'readProfiles'}}));
action('Read Profiles');
const empty = { problems: ['Missing profile'], diff: [], outside: [], candidates: 0 };
post({ Debug: { ...empty, outside: [{ what: 'Keys', why: 'Set permissions', key: 'keys' }] }, Release: empty });
document.querySelector('[role="link"]')?.click();
action('Target Settings');
document.body.textContent = JSON.stringify([visible.includes('Shared'), visible.includes('Distribution'), document.body.innerText.includes('Missing profile'), sent]);
`, 'signing')).toEqual([false, true, true, [
		{ type: 'ready' }, { type: 'readProfiles' }, { type: 'readProfiles' }, { type: 'openLink', key: 'keys' }, { type: 'openSettings' },
	]]);
}, 25000);

const draftPage = `
const state = {
	target: {name:'App'}, targets:['App'], fields:[], configurations:['Debug','Release'],
	settings:{Debug:[], Release:[]}, resolvedLoaded:[], packages:[]
};
const post = data => window.dispatchEvent(new MessageEvent('message', {data}));
const refresh = () => post({type:'state',state});
const tab = name => document.getElementById('tab-' + name).click();
const control = name => document.querySelector('[aria-label="' + name + '"]');
const type = (name, value) => {
	const input = control(name);
	input.value = value;
	input.dispatchEvent(new Event('input'));
	input.dispatchEvent(new Event('change'));
};
const add = () => document.querySelector('.toolbar button').click();
const submit = () => document.querySelector('.editor .row-actions button:last-child')?.click();
const report = (...items) => document.body.textContent = JSON.stringify(items);
refresh();
`;

test.skipIf(!existsSync(chrome))('a removed build configuration cannot silently expand a draft to all configurations', () => {
	expect(runPage(draftPage + `
tab('settings');
add();
const config = 'Configuration of the new setting';
type('New setting name','SOME_FLAG');
type(config, 'Release');
state.configurations = ['Debug'];
refresh();
const blocked = [control(config).value,document.querySelector('.editor .row-actions button:last-child').disabled];
submit();
type(config,'Debug');
submit();
report(blocked, sent.slice(1).map(item => item.configuration));
`)).toEqual([['Release', true], ['Debug']]);
}, 25000);

test.skipIf(!existsSync(chrome))('only a successful matching request clears its submitted draft version', () => {
	expect(runPage(draftPage + `
tab('packages');
add();
const url = 'Package URL or folder';
const products = 'Products to link, separated by commas';
const read = () => control(products)?.value ?? null;
type(url,'./Local');
type(products,'First');
submit();
const first = sent.at(-1).requestId;
refresh();
post({type:'notice',text:'Cannot add package'});
refresh();
const failed = read();
if (failed === null) add();
type(url,'./Local');
type(products,'Second');
submit();
const second = sent.at(-1).requestId;
post({type:'applied',requestId:first});
const late = read();
type(products,'Third');
post({type:'applied',requestId:second});
refresh();
const typed = read();
submit();
const third = sent.at(-1).requestId;
post({type:'applied',requestId:third});
report(failed,late,typed,read(),new Set([first,second,third]).size);
`)).toEqual(['First','Second','Third',null,3]);
}, 25000);

test.skipIf(!existsSync(chrome))('draft insertions into a changed plist array item require an explicit review of the destination', () => {
	expect(runPage(draftPage + `
const name = {key:'Name',kind:'string',editable:true,value:'Old'};
state.info = {mode:'file',file:'App.plist',revision:4,rows:[
	{key:'Links',kind:'array',editable:true,children:[{key:0,kind:'dict',editable:true,children:[name]}]}
]};
tab('info');
control('Expand Links').click();
control('Add to Links / 0').click();
type('New key','URL');
type('New item value','before');
tab('general');
name.value = 'Replacement';
state.info.revision = 5;
refresh();
tab('info');
control('Insert Item').click();
control('New item value').dispatchEvent(new KeyboardEvent('keydown', {key:'Enter',bubbles:true}));
const before = [sent.length,control('New key').value,control('New item value').value];
control('Confirm Destination')?.click();
control('Insert Item').click();
report(before,sent.slice(1).map(({path,value,revision})=>[path,value,revision]));
`)).toEqual([[1,'URL','before'], [[['Links',0,'URL'],'before',5]]]);
}, 25000);

test.skipIf(!existsSync(chrome))('Show More retains the edited setting and focus across reloads, then resets on a filter or configuration change', () => {
	expect(runPage(draftPage + `
state.settings.Debug = state.settings.Release = Array.from({length:404}, (_, i) => ({
	key:'FLAG_' + (i + 1),value:'A',level:'target',source:'target'
}));
tab('settings');
const more = () => document.querySelector('.more').click();
const count = () => document.querySelectorAll('tbody tr').length;
more();
const input = control('Value of FLAG_401');
input.focus();
type('Value of FLAG_401','B');
state.settings.Debug[400].value='B';
refresh();
const edited = [count(),document.activeElement === control('Value of FLAG_401')];
type('Configuration','Release');
const configured = count();
more();
type('Search build settings','FLAG');
report(edited,configured,count(),sent.at(-1).configuration);
`)).toEqual([[404,true],400,400,'Debug']);
}, 25000);
