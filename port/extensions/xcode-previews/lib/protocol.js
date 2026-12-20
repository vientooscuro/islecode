'use strict';
// The wire format between the editor and the kit inside the app: [u32 big-endian length][u8 kind][payload], the length
// counting the kind byte. Kind 1 is a JSON object, kind 2 an image frame. Everything read here comes from a process
// that runs project code, so it is validated and bounded.
const MAX_PAYLOAD = 32 * 1024 * 1024;
const KIND_JSON = 1;
const KIND_FRAME = 2;
const FRAME_HEADER = 9;

function encode(kind, payload) {
	const body = Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload));
	const out = Buffer.allocUnsafe(5 + body.length);
	out.writeUInt32BE(body.length + 1, 0);
	out.writeUInt8(kind, 4);
	body.copy(out, 5);
	return out;
}

/** Collects bytes and returns the complete messages. A length outside 1..MAX_PAYLOAD throws: the stream is not ours. */
class Decoder {
	constructor(maxPayload = MAX_PAYLOAD) {
		this.maxPayload = maxPayload;
		this.chunks = [];
		this.size = 0;
		this.needed = 4;
	}

	push(chunk) {
		this.chunks.push(chunk);
		this.size += chunk.length;
		const messages = [];
		for (;;) {
			if (this.size < this.needed) {
				break;
			}
			const buffer = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks);
			this.chunks = [buffer];
			const length = buffer.readUInt32BE(0);
			if (length < 1 || length > this.maxPayload + 1) {
				throw new Error('Bad message length');
			}
			if (buffer.length < 4 + length) {
				// Retain the fragments of a large image until the complete frame arrives.
				this.needed = 4 + length;
				break;
			}
			this.needed = 4;
			messages.push({ kind: buffer.readUInt8(4), payload: buffer.subarray(5, 4 + length) });
			const rest = buffer.subarray(4 + length);
			this.chunks = rest.length > 0 ? [rest] : [];
			this.size = rest.length;
		}
		return messages;
	}
}

/** The JSON object of a kind-1 payload, or undefined when it is not a plain object. */
function parseJson(payload) {
	try {
		const value = JSON.parse(payload.toString('utf8'));
		return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

const PNG_HEADER = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const pixelsFit = (width, height) => width > 0 && height > 0 && width <= 8192 && height <= 8192 && width * height <= 16 * 1024 * 1024;

// The point size in the envelope is independent of the pixel size the webview will decode.
function validImage(image, png) {
	if (png) {
		return image.length >= 24 && image.subarray(0, 16).equals(PNG_HEADER) && pixelsFit(image.readUInt32BE(16), image.readUInt32BE(20));
	}
	if (image[0] !== 0xff || image[1] !== 0xd8) {
		return false;
	}
	// UIKit JPEGs have the dimensions in the first Start of Frame segment, before the scan data.
	for (let at = 2; at + 4 <= image.length && image[at] === 0xff; ) {
		const marker = image[at + 1];
		const length = image.readUInt16BE(at + 2);
		if (length < 2 || at + 2 + length > image.length || marker === 0xda || marker === 0xd9) {
			return false;
		}
		if (marker >= 0xc0 && marker <= 0xc2) {
			return length >= 8 && pixelsFit(image.readUInt16BE(at + 7), image.readUInt16BE(at + 5));
		}
		at += 2 + length;
	}
	return false;
}

/** Frame payload: [format 0 jpeg|1 png][u32 sequence][u16 width][u16 height][image bytes], sizes in points. */
function parseFrame(payload) {
	if (payload.length <= FRAME_HEADER || payload.length > MAX_PAYLOAD || payload[0] > 1) {
		return undefined;
	}
	const width = payload.readUInt16BE(5);
	const height = payload.readUInt16BE(7);
	const image = payload.subarray(FRAME_HEADER);
	if (!width || !height || width > 4096 || height > 4096 || width * height > 8 * 1024 * 1024 || !validImage(image, payload[0] === 1)) {
		return undefined;
	}
	return { format: payload[0] === 1 ? 'png' : 'jpeg', sequence: payload.readUInt32BE(1), width, height, image };
}

const finite = value => typeof value === 'number' && Number.isFinite(value);
const text = (value, max = 4096) => (typeof value === 'string' && value.length <= max ? value : undefined);

/** What the kit says, field by field; anything else is dropped. */
function validateKitMessage(message) {
	switch (message?.type) {
		case 'hello':
			return typeof message.token === 'string' ? { type: 'hello', token: message.token, pid: finite(message.pid) ? message.pid : 0 } : undefined;
		case 'catalog': {
			if (!Array.isArray(message.previews) || message.previews.length > 2000) {
				return undefined;
			}
			const previews = message.previews.map(validatePreview).filter(Boolean);
			const screen = message.screen;
			return { type: 'catalog', previews, screen: screen && finite(screen.width) && finite(screen.height) ? { width: screen.width, height: screen.height, scale: finite(screen.scale) ? screen.scale : 1 } : undefined, os: text(message.os, 32) ?? '' };
		}
		case 'shown':
			return { type: 'shown', id: text(message.id) ?? '', width: finite(message.width) ? message.width : 0, height: finite(message.height) ? message.height : 0 };
		case 'error':
		case 'warning':
			return { type: message.type, message: text(message.message, 8192) ?? '' };
		case 'hierarchy':
			return { type: 'hierarchy', file: text(message.file), error: text(message.error, 8192) };
		default:
			return undefined;
	}
}

const KINDS = ['swiftUI', 'uiView', 'viewController'];

function validatePreview(item) {
	const id = text(item?.id);
	if (!id) {
		return undefined;
	}
	const layout = item.layout?.kind === 'fixed' && finite(item.layout.width) && finite(item.layout.height)
		? { kind: 'fixed', width: item.layout.width, height: item.layout.height }
		: { kind: item.layout?.kind === 'sizeThatFits' ? 'sizeThatFits' : 'device' };
	return {
		id,
		name: text(item.name, 256) ?? id,
		fileID: text(item.fileID, 1024) ?? '',
		typeName: text(item.typeName, 1024),
		line: Number.isInteger(item.line) && item.line >= 0 ? item.line : 0,
		kind: KINDS.includes(item.kind) ? item.kind : 'swiftUI',
		layout,
		orientation: ['portrait', 'portraitUpsideDown', 'landscapeLeft', 'landscapeRight'].includes(item.orientation) ? item.orientation : 'portrait',
	};
}

module.exports = { MAX_PAYLOAD, KIND_JSON, KIND_FRAME, encode, Decoder, parseJson, parseFrame, validImage, validateKitMessage };
