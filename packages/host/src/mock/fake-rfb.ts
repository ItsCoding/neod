import { createServer, type Server, type Socket } from "node:net";
import zlib from "node:zlib";

/**
 * A tiny RFB 3.8 server for the mock: it lets the console proxy and the browser's noVNC connect without a VM. It says
 * the banner, offers the security type "None", answers ServerInit (800x600, the name `neo mock (<name>)`) and answers
 * a full FramebufferUpdateRequest with one solid raw rectangle. It never sends anything else, so a viewer sits idle.
 */
export const FAKE_RFB = {
	width: 800,
	height: 600,
	/** The colour of the framebuffer, as 0xRRGGBB. */
	color: 0x1e3a5f,
} as const;

/** A KeyEvent or PointerEvent a client sent (spec 6: what the Assistant's input path puts on the wire). */
export type FakeRfbEvent =
	| { type: "key"; keysym: number; down: boolean }
	| { type: "pointer"; x: number; y: number; mask: number };

export interface FakeRfbOptions {
	/** The security types offered to a client (default `[1]`, None). A server that offers only others is a VNC-password server. */
	securityTypes?: number[];
}

export interface FakeRfbServer {
	readonly path: string;
	/** Every KeyEvent and PointerEvent received so far, over all connections, in arrival order. */
	events(): FakeRfbEvent[];
	/** Forgets the recorded events. */
	clearEvents(): void;
	/** How many clients are connected right now (ServerInit sent, not closed). */
	connections(): number;
	/** The shared flag of every ClientInit received so far (1: shared, 0: exclusive). */
	clientInits(): number[];
	/** Ends every connection and stops listening (what a VM that was switched off does to its VNC socket). */
	close(): Promise<void>;
}

interface Recorder {
	events: FakeRfbEvent[];
	inits: number[];
	connected: number;
}

const BANNER = Buffer.from("RFB 003.008\n", "latin1");

/** ServerInit: size, a 32 bit true colour pixel format (little endian, 8 bits per colour) and the name. */
export function serverInit(name: string): Buffer {
	const text = Buffer.from(name, "utf8");
	const head = Buffer.alloc(24);
	head.writeUInt16BE(FAKE_RFB.width, 0);
	head.writeUInt16BE(FAKE_RFB.height, 2);
	// pixel format: bits per pixel 32, depth 24, big endian 0, true colour 1, max 255 x3, shifts 16, 8, 0, padding
	head.writeUInt8(32, 4);
	head.writeUInt8(24, 5);
	head.writeUInt8(0, 6);
	head.writeUInt8(1, 7);
	head.writeUInt16BE(255, 8);
	head.writeUInt16BE(255, 10);
	head.writeUInt16BE(255, 12);
	head.writeUInt8(16, 14);
	head.writeUInt8(8, 15);
	head.writeUInt8(0, 16);
	head.writeUInt32BE(text.length, 20);
	return Buffer.concat([head, text]);
}

/** An RFB pixel format (the fields of ServerInit and SetPixelFormat that decide how a raw pixel is laid out). */
export interface PixelFormat {
	bitsPerPixel: 8 | 16 | 32;
	bigEndian: boolean;
	redMax: number;
	greenMax: number;
	blueMax: number;
	redShift: number;
	greenShift: number;
	blueShift: number;
}

/** What `serverInit` announces: 32 bit, little endian, red at shift 16. */
export const SERVER_FORMAT: PixelFormat = {
	bitsPerPixel: 32,
	bigEndian: false,
	redMax: 255,
	greenMax: 255,
	blueMax: 255,
	redShift: 16,
	greenShift: 8,
	blueShift: 0,
};

/** The pixel format of a SetPixelFormat message (20 bytes), or null for a format this server does not draw (palette, odd depth). */
export function parsePixelFormat(message: Buffer): PixelFormat | null {
	const bits = message[4];
	if (bits !== 8 && bits !== 16 && bits !== 32) return null;
	if (message[7] === 0) return null; // not true colour
	return {
		bitsPerPixel: bits,
		bigEndian: message[6] !== 0,
		redMax: message.readUInt16BE(8),
		greenMax: message.readUInt16BE(10),
		blueMax: message.readUInt16BE(12),
		redShift: message[14] ?? 0,
		greenShift: message[15] ?? 0,
		blueShift: message[16] ?? 0,
	};
}

/** One pixel of the fake colour in `format`. */
function pixelBytes(format: PixelFormat): Buffer {
	const channel = (value: number, max: number, shift: number) =>
		(Math.round((value * max) / 255) << shift) >>> 0;
	const value =
		(channel((FAKE_RFB.color >> 16) & 0xff, format.redMax, format.redShift) |
			channel(
				(FAKE_RFB.color >> 8) & 0xff,
				format.greenMax,
				format.greenShift,
			) |
			channel(FAKE_RFB.color & 0xff, format.blueMax, format.blueShift)) >>>
		0;
	const out = Buffer.alloc(format.bitsPerPixel / 8);
	if (format.bitsPerPixel === 32) {
		if (format.bigEndian) out.writeUInt32BE(value);
		else out.writeUInt32LE(value);
	} else if (format.bitsPerPixel === 16) {
		if (format.bigEndian) out.writeUInt16BE(value & 0xffff);
		else out.writeUInt16LE(value & 0xffff);
	} else {
		out.writeUInt8(value & 0xff);
	}
	return out;
}

/** One FramebufferUpdate: a single raw rectangle of `w` x `h` pixels in the fake colour, laid out as `format` says. */
export function solidUpdate(
	x: number,
	y: number,
	w: number,
	h: number,
	format: PixelFormat = SERVER_FORMAT,
): Buffer {
	const head = Buffer.alloc(16);
	head.writeUInt8(0, 0); // FramebufferUpdate
	head.writeUInt16BE(1, 2); // one rectangle
	head.writeUInt16BE(x, 4);
	head.writeUInt16BE(y, 6);
	head.writeUInt16BE(w, 8);
	head.writeUInt16BE(h, 10);
	head.writeInt32BE(0, 12); // raw
	const pixel = pixelBytes(format);
	const pixels = Buffer.alloc(w * h * pixel.length);
	for (let at = 0; at < pixels.length; at += pixel.length)
		pixel.copy(pixels, at);
	return Buffer.concat([head, pixels]);
}

/** The bytes a client message of the given type needs before it is complete (null: not known yet), or -1 for garbage. */
function messageLength(buffer: Buffer): number | null {
	const type = buffer[0];
	switch (type) {
		case 0:
			return 20; // SetPixelFormat
		case 2: {
			// SetEncodings: type, padding, u16 count, then 4 bytes each
			if (buffer.length < 4) return null;
			return 4 + 4 * buffer.readUInt16BE(2);
		}
		case 3:
			return 10; // FramebufferUpdateRequest
		case 4:
			return 8; // KeyEvent
		case 5:
			return 6; // PointerEvent
		case 6: {
			// ClientCutText: type, 3 padding, u32 length, text
			if (buffer.length < 8) return null;
			return 8 + Math.abs(buffer.readInt32BE(4));
		}
		default:
			return -1;
	}
}

function handle(
	socket: Socket,
	name: string,
	record: Recorder,
	securityTypes: number[],
): void {
	type Phase = "version" | "security" | "init" | "run";
	let phase: Phase = "version";
	let buffer: Buffer = Buffer.alloc(0);
	// The viewer chooses the pixel format with SetPixelFormat (noVNC wants red first, shift 0); until then the announced one.
	let format: PixelFormat = SERVER_FORMAT;
	socket.write(BANNER);
	socket.on("error", () => socket.destroy());
	socket.on("close", () => {
		if (phase === "run") record.connected--;
	});
	socket.on("data", (chunk: Buffer) => {
		buffer = Buffer.concat([buffer, chunk]);
		for (;;) {
			if (phase === "version") {
				if (buffer.length < 12) return;
				const text = buffer.subarray(0, 12).toString("latin1");
				buffer = buffer.subarray(12);
				if (!/^RFB 00[0-9]\.00[0-9]\n$/.test(text)) return socket.destroy();
				socket.write(Buffer.from([securityTypes.length, ...securityTypes]));
				phase = "security";
			} else if (phase === "security") {
				if (buffer.length < 1) return;
				const type = buffer[0];
				buffer = buffer.subarray(1);
				if (type !== 1) return socket.destroy();
				socket.write(Buffer.from([0, 0, 0, 0])); // SecurityResult: OK
				phase = "init";
			} else if (phase === "init") {
				if (buffer.length < 1) return;
				record.inits.push(buffer[0] ?? 0); // ClientInit: the shared flag
				buffer = buffer.subarray(1);
				socket.write(serverInit(`neod mock (${name})`));
				record.connected++;
				phase = "run";
			} else {
				if (buffer.length < 1) return;
				const need = messageLength(buffer);
				if (need === -1) return socket.destroy();
				if (need === null || buffer.length < need) return;
				const message = buffer.subarray(0, need);
				buffer = buffer.subarray(need);
				if (message[0] === 0) format = parsePixelFormat(message) ?? format;
				if (message[0] === 4)
					record.events.push({
						type: "key",
						keysym: message.readUInt32BE(4),
						down: message[1] !== 0,
					});
				if (message[0] === 5)
					record.events.push({
						type: "pointer",
						mask: message[1] ?? 0,
						x: message.readUInt16BE(2),
						y: message.readUInt16BE(4),
					});
				// Only a full (non incremental) request is answered; a viewer that wants changes just waits.
				if (message[0] === 3 && message[1] === 0) {
					const x = Math.min(message.readUInt16BE(2), FAKE_RFB.width);
					const y = Math.min(message.readUInt16BE(4), FAKE_RFB.height);
					const w = Math.min(message.readUInt16BE(6), FAKE_RFB.width - x);
					const h = Math.min(message.readUInt16BE(8), FAKE_RFB.height - y);
					if (w > 0 && h > 0) socket.write(solidUpdate(x, y, w, h, format));
				}
			}
		}
	});
}

/** Listens on a unix socket at `path`; every connection speaks RFB as described above. */
export function startFakeRfb(
	path: string,
	name: string,
	options: FakeRfbOptions = {},
): Promise<FakeRfbServer> {
	return new Promise((resolve, reject) => {
		const sockets = new Set<Socket>();
		const record: Recorder = { events: [], inits: [], connected: 0 };
		const server: Server = createServer((socket) => {
			sockets.add(socket);
			socket.on("close", () => sockets.delete(socket));
			handle(socket, name, record, options.securityTypes ?? [1]);
		});
		server.once("error", reject);
		server.listen(path, () => {
			server.off("error", reject);
			// A listening mock must not keep a test or the process alive.
			server.unref();
			resolve({
				path,
				events: () => [...record.events],
				clearEvents: () => {
					record.events.length = 0;
				},
				connections: () => record.connected,
				clientInits: () => [...record.inits],
				close: () =>
					new Promise<void>((done) => {
						for (const socket of sockets) socket.destroy();
						server.close(() => done());
					}),
			});
		});
	});
}

function pngChunk(type: string, data: Buffer): Buffer {
	const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
	const out = Buffer.alloc(body.length + 8);
	out.writeUInt32BE(data.length, 0);
	body.copy(out, 4);
	out.writeUInt32BE(zlib.crc32(body), body.length + 4);
	return out;
}

/** A small solid PNG in the colour of the fake framebuffer: what `screenshot` of a mock machine writes. */
function solidPng(width: number, height: number): Buffer {
	const r = (FAKE_RFB.color >> 16) & 0xff;
	const g = (FAKE_RFB.color >> 8) & 0xff;
	const b = FAKE_RFB.color & 0xff;
	const row = Buffer.alloc(1 + width * 3);
	for (let x = 0; x < width; x++) {
		row[1 + x * 3] = r;
		row[2 + x * 3] = g;
		row[3 + x * 3] = b;
	}
	const raw = Buffer.concat(Array.from({ length: height }, () => row));
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr.writeUInt8(8, 8); // bit depth
	ihdr.writeUInt8(2, 9); // colour type: truecolour
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", zlib.deflateSync(raw)),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}

/** As big as the screen (`screenSize` says 800x600), so a click placed on a screenshot of a mock machine is not refused as "the screen size changed". */
export const FAKE_SCREENSHOT = solidPng(FAKE_RFB.width, FAKE_RFB.height);
