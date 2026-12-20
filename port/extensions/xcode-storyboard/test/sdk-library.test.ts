import { expect, test } from 'bun:test';
import { inspect } from '../lib/inspect.js';
import { frameOf, openDocument } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { addObject, kindsFor } from '../lib/structure.js';
import { newStoryboard } from '../lib/templates.js';
import { applyEdits } from '../lib/xml.js';

const add = (tag: string) => {
	const initial = openDocument(newStoryboard());
	const { id, edits } = addObject(initial, initial.initialViewController!, tag, { x: 14, y: 31 });
	let text = applyEdits(initial.text, edits);
	const doc = () => openDocument(text);
	const fields = () => {
		const data = inspect(doc(), id)!;
		return [...data.identity, ...data.sections.flatMap(section => section.fields)];
	};
	return {
		id, doc, fields,
		get: (key: string) => fields().find(item => item.id === key)?.value,
		set: (key: string, value: unknown) => {
			const current = doc();
			const changes = setField(current, current.objects.get(id), key, value);
			text = applyEdits(text, changes);
			return changes;
		},
	};
};

test('Color Well edits the selected color separately from the background and validates access to each control', () => {
	const well = add('colorWell');
	const data = inspect(well.doc(), well.id)!;
	expect(data.cls).toBe('UIColorWell');
	expect(frameOf(well.doc().objects.get(well.id).el)).toMatchObject({ x: 14, y: 31 });
	expect(well.get('supportsAlpha')).toBe(true);
	well.set('supportsAlpha', false);
	well.set('title', 'Select & Apply');
	const color = { kind: 'system', name: 'systemPinkColor' };
	well.set('selectedColor', color);
	well.set('backgroundColor', { kind: 'system', name: 'systemGrayColor' });
	expect(well.get('supportsAlpha')).toBe(false);
	expect(well.get('title')).toBe('Select & Apply');
	expect(well.get('selectedColor')).toEqual(color);
	expect(well.set('selectedColor', color)).toEqual([]);
	expect(() => well.set('supportsEyedropper', false)).toThrow();
	expect(kindsFor(well.doc(), well.id)).not.toContain('view');
	const tv = openDocument(well.doc().text.replace('iOS.CocoaTouch', 'tvOS.CocoaTouch'));
	expect(kindsFor(tv, tv.initialViewController!)).not.toContain('colorWell');
	expect(() => addObject(tv, tv.initialViewController!, 'colorWell')).toThrow();
});

test('graphics views expose only the enum spellings retained by Interface Builder', () => {
	const metal = add('mtkView');
	expect(inspect(metal.doc(), metal.id)?.cls).toBe('MTKView');
	expect(metal.get('colorPixelFormat')).toBe('BGRA8Unorm');
	expect(metal.get('depthStencilPixelFormat')).toBe('Depth32Float');
	expect(metal.get('sampleCount')).toBe('1');
	metal.set('sampleCount', '4');
	metal.set('colorPixelFormat', 'BGRA8Unorm_sRGB');
	metal.set('depthStencilPixelFormat', 'Depth32Float_Stencil8');
	expect(metal.get('sampleCount')).toBe('4');
	expect(metal.get('colorPixelFormat')).toBe('BGRA8Unorm_sRGB');
	expect(metal.get('depthStencilPixelFormat')).toBe('Depth32Float_Stencil8');
	expect(() => metal.set('sampleCount', '3')).toThrow();
	expect(() => metal.set('colorPixelFormat', 'RGBA8Unorm')).toThrow();
	expect(() => metal.set('clearDepth', 1.2)).toThrow();
	expect(() => metal.set('clearStencil', 2.5)).toThrow();
	expect(() => metal.set('framebufferOnly', false)).toThrow();
	const gl = add('glkView');
	expect(gl.get('drawableColorFormat')).toBe('RGBA8888');
	expect(gl.get('drawableDepthFormat')).toBe('None');
	expect(() => gl.set('drawableMultisample', '8X')).toThrow();
	const sprite = add('skView');
	expect(sprite.get('asynchronous')).toBe(true);
	expect(sprite.get('shouldCullNonVisibleNodes')).toBe(true);
	expect(() => sprite.set('showsFPS', true)).toThrow();
	expect(() => sprite.set('preferredFramesPerSecond', -1)).toThrow();
});

test('Map, SceneKit and Picker views preserve supported SDK properties and accessibility data', () => {
	const map = add('mapView');
	map.set('showsUserTrackingButton', true);
	map.set('pitchButtonVisibility', 'visible');
	expect(map.get('showsUserTrackingButton')).toBe(true);
	expect(map.get('pitchButtonVisibility')).toBe('visible');
	expect(() => map.set('pitchButtonVisibility', 'always')).toThrow();
	const scene = add('sceneKitView');
	scene.set('sceneName', 'Main.scn');
	scene.set('jitteringEnabled', true);
	expect(scene.get('sceneName')).toBe('Main.scn');
	expect(scene.get('jitteringEnabled')).toBe(true);
	const picker = add('pickerView');
	expect(inspect(picker.doc(), picker.id)?.cls).toBe('UIPickerView');
	picker.set('accessibilityIdentifier', 'items');
	picker.set('accessibilityLabel', 'List');
	picker.set('traitAdjustable', true);
	expect(picker.get('accessibilityIdentifier')).toBe('items');
	expect(picker.get('accessibilityLabel')).toBe('List');
	expect(picker.get('traitAdjustable')).toBe(true);
	expect(() => picker.set('showsSelectionIndicator', false)).toThrow();
	expect(() => picker.set('traitSupportsZoom', true)).toThrow();
});

test('WebKit detector and playback masks are independent and none is never combined with other choices', () => {
	const web = add('wkWebView');
	const media = 'mediaTypesRequiringUserActionForPlayback';
	web.set('findInteractionEnabled', true);
	web.set('ignoresViewportScaleLimits', true);
	web.set('detectLink', true);
	web.set('detectShipmentTrackingNumber', true);
	web.set(media, 'audioAndVideo');
	expect(web.get(media)).toBe('audioAndVideo');
	expect(web.get('findInteractionEnabled')).toBe(true);
	expect(web.get('ignoresViewportScaleLimits')).toBe(true);
	expect(web.doc().text).toContain('<dataDetectorTypes key="dataDetectorTypes" link="YES" trackingNumber="YES"/>');
	expect(web.doc().text).toContain('<audiovisualMediaTypes key="mediaTypesRequiringUserActionForPlayback" audio="YES" video="YES"/>');
	web.set('detectLink', false);
	expect(web.get('detectShipmentTrackingNumber')).toBe(true);
	web.set('detectShipmentTrackingNumber', false);
	web.set(media, 'none');
	expect(web.doc().text).toContain('<dataDetectorTypes key="dataDetectorTypes" none="YES"/>');
	expect(web.doc().text).toContain('<audiovisualMediaTypes key="mediaTypesRequiringUserActionForPlayback" none="YES"/>');
	web.set('detectCalendarEvent', true);
	web.set(media, 'video');
	expect(web.doc().text).not.toContain('none="YES"');
	expect(web.get(media)).toBe('video');
	expect(web.set(media, 'video')).toEqual([]);
	expect(() => web.set(media, 'all')).toThrow();
	web.set(media, '');
	expect(web.doc().text).not.toContain('audiovisualMediaTypes');
	expect(web.get('detectCalendarEvent')).toBe(true);
});

test('WebKit masks preserve other configuration children and reject ambiguous or referenced nodes', () => {
	const xml = (body: string) => `<document targetRuntime="iOS.CocoaTouch"><objects><wkWebView id="web">${body}</wkWebView></objects></document>`;
	const configuration = (items: string) => `<wkWebViewConfiguration key="configuration">${items}<wkPreferences key="preferences" minimumFontSize="17"/></wkWebViewConfiguration>`;
	const edit = (text: string, field: string, value: unknown) => {
		const doc = openDocument(text);
		return applyEdits(text, setField(doc, doc.objects.get('web'), field, value));
	};
	const all = xml(configuration('<dataDetectorTypes key="dataDetectorTypes" all="YES" future="abc"/>'));
	const reduced = edit(all, 'detectLink', false);
	expect(reduced).toContain('future="abc"');
	expect(reduced).toContain('trackingNumber="YES"');
	expect(reduced).not.toContain('all="YES"');
	expect(reduced).toContain('minimumFontSize="17"');
	const first = edit(xml(''), 'detectLink', true);
	expect(first).toContain('<wkWebViewConfiguration key="configuration">');
	expect(first).toContain('<wkPreferences key="preferences"/>');
	const name = 'mediaTypesRequiringUserActionForPlayback';
	const media = `<audiovisualMediaTypes key="${name}" audio="YES"/>`;
	expect(() => edit(xml(configuration(media + media)), name, 'video')).toThrow();
	expect(() => edit(xml(configuration(media.replace('audio=', 'ref="other" audio='))), name, 'video')).toThrow();
	expect(() => edit(xml(configuration(media.replace('audio=', 'future="keep" audio='))), name, '')).toThrow();
	expect(() => edit(xml(configuration('<reference key="dataDetectorTypes" ref="other"/>')), 'detectLink', true)).toThrow();
});
