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
	}

	push(chunk) {
		this.chunks.push(chunk);
		this.size += chunk.length;
		const messages = [];
		for (;;) {
			if (this.size < 4) {
				break;
			}
			const buffer = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks);
			this.chunks = [buffer];
			const length = buffer.readUInt32BE(0);
			if (length < 1 || length > this.maxPayload + 1) {
				throw new Error('Bad message length');
			}
			if (buffer.length < 4 + length) {
				break;
			}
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

/** Frame payload: [format 0 jpeg|1 png][u32 sequence][u16 width][u16 height][image bytes], sizes in points. */
function parseFrame(payload) {
	if (payload.length <= FRAME_HEADER || payload[0] > 1) {
		return undefined;
	}
	const image = payload.subarray(FRAME_HEADER);
	const magic = payload[0] === 1 ? image.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) : image[0] === 0xff && image[1] === 0xd8;
	if (!magic) {
		return undefined;
	}
	return { format: payload[0] === 1 ? 'png' : 'jpeg', sequence: payload.readUInt32BE(1), width: payload.readUInt16BE(5), height: payload.readUInt16BE(7), image };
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

module.exports = { MAX_PAYLOAD, KIND_JSON, KIND_FRAME, encode, Decoder, parseJson, parseFrame, validateKitMessage };
