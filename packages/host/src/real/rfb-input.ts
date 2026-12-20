import { connect as netConnect } from "node:net";
import type { Duplex } from "node:stream";
import { type InputEvent, type Keymap, NeoError } from "@neo/shared";
import { KEYSYM, keyToKeysyms, textToStrokes } from "./keymap.js";

/**
 * A minimal RFB 3.8 client for the VNC unix socket of a machine (spec 6, the A4 spike's candidate A). It does the
 * handshake with security type None (the socket is only reachable by the libvirt-qemu group, libvirt sets no password),
 * reads the framebuffer size from ServerInit and then only writes KeyEvent and PointerEvent messages. It never sends a
 * FramebufferUpdateRequest, so the server never sends pixels and nothing is decoded; whatever the server does send
 * (Bell, cut text) is read and dropped. ClientInit says "shared", so the owner's noVNC session stays connected.
 */

export interface RfbClient {
	/** The framebuffer size from ServerInit. */
	readonly width: number;
	readonly height: number;
	/** The desktop name from ServerInit. */
	readonly name: string;
	key(keysym: number, down: boolean): Promise<void>;
	/** `mask` is the RFB button mask: bit 0 left, 1 middle, 2 right, 3 wheel up, 4 wheel down, 5 wheel left, 6 wheel right. */
	pointer(x: number, y: number, mask: number): Promise<void>;
	/** Ends the connection (what was written is delivered first). Safe to call twice. */
	close(): Promise<void>;
}

export interface RfbOptions {
	/** Opens the transport (default: a unix socket at `path`). Tests and the dev-target fixture bring their own. */
	connect?: (path: string) => Duplex;
	/** Ends the connection and rejects everything pending with the signal's reason. */
	signal?: AbortSignal;
	/** The handshake gives up after this long (default 10 s). */
	handshakeTimeoutMs?: number;
}

const HANDSHAKE_MS = 10_000;
const MAX_NAME_BYTES = 4096;
const CLOSE_MS = 1000;

const closedError = (what: string): NeoError =>
	new NeoError("UNAVAILABLE", `The machine's screen connection ${what}`);

const abortReason = (signal: AbortSignal): unknown =>
	signal.reason ?? new Error("aborted");

/** Reads exact byte counts from a stream; rejects when the stream ends, fails, or the signal fires. */
class Reader {
	private buffer: Buffer = Buffer.alloc(0);
	private waiting: {
		n: number;
		resolve: (b: Buffer) => void;
		reject: (e: unknown) => void;
	} | null = null;
	private failure: unknown = null;

	constructor(stream: Duplex) {
		stream.on("data", (chunk: Buffer) => {
			// After the handshake nobody waits: what the server sends is dropped, not kept.
			if (this.draining) return;
			this.buffer = Buffer.concat([this.buffer, chunk]);
			this.flush();
		});
	}

	draining = false;

	fail(error: unknown): void {
		if (this.failure === null) this.failure = error;
		const waiting = this.waiting;
		this.waiting = null;
		waiting?.reject(this.failure);
	}

	private flush(): void {
		const waiting = this.waiting;
		if (!waiting || this.buffer.length < waiting.n) return;
		this.waiting = null;
		const out = this.buffer.subarray(0, waiting.n);
		this.buffer = this.buffer.subarray(waiting.n);
		waiting.resolve(out);
	}

	read(n: number): Promise<Buffer> {
		if (this.failure !== null) return Promise.reject(this.failure);
		return new Promise((resolve, reject) => {
			this.waiting = { n, resolve, reject };
			this.flush();
		});
	}
}

function failure(reasonBytes: Buffer, prefix: string): NeoError {
	const text = reasonBytes.toString("utf8").replace(/[^\x20-\x7e]/g, "?");
	return new NeoError("UNAVAILABLE", `${prefix}${text ? `: ${text}` : ""}`);
}

/**
 * Opens an RFB connection to `path` and finishes the handshake. Every failure is a NeoError (UNAVAILABLE: the socket is
 * not there, the server closed, it wants a password); an aborted signal rejects with the signal's reason.
 */
export async function connectRfb(
	path: string,
	options: RfbOptions = {},
): Promise<RfbClient> {
	const { signal } = options;
	if (signal?.aborted) throw abortReason(signal);
	const stream: Duplex = options.connect
		? options.connect(path)
		: netConnect({ path });
	const reader = new Reader(stream);
	let failed: unknown = null;
	const fail = (error: unknown) => {
		if (failed === null) failed = error;
		reader.fail(failed);
	};
	// A socket error and the close that follows it are the same event for the owner, so both say the same thing. A broken pipe or a
	// reset means the machine ended the connection (under load the error arrives before the close, and a write fails first).
	const socketError = (error: NodeJS.ErrnoException): NeoError => {
		if (error.code === "ENOENT" || error.code === "ECONNREFUSED")
			return closedError(
				"is not available (the machine's console socket is gone)",
			);
		if (error.code === "EACCES")
			return new NeoError(
				"UNAVAILABLE",
				"neod may not use the machine's console socket",
			);
		if (
			error.code === "EPIPE" ||
			error.code === "ECONNRESET" ||
			error.code === "ERR_STREAM_DESTROYED"
		)
			return closedError("was closed by the machine");
		return closedError(`failed: ${error.message}`);
	};
	stream.on("error", (error: NodeJS.ErrnoException) =>
		fail(socketError(error)),
	);
	stream.on("close", () => fail(closedError("was closed by the machine")));
	const onAbort = () => {
		fail(signal ? abortReason(signal) : new Error("aborted"));
		stream.destroy();
	};
	signal?.addEventListener("abort", onAbort, { once: true });
	const cleanup = () => signal?.removeEventListener("abort", onAbort);

	const write = (data: Buffer): Promise<void> =>
		new Promise((resolve, reject) => {
			if (failed !== null) return reject(failed);
			stream.write(data, (error) => {
				if (error) {
					// The write callback runs before the stream's own 'error' event: map the error here so the wording does not depend on that order.
					fail(socketError(error));
					reject(failed);
				} else resolve();
			});
		});

	const timer = setTimeout(() => {
		fail(new NeoError("UNAVAILABLE", "The machine's screen did not answer"));
		stream.destroy();
	}, options.handshakeTimeoutMs ?? HANDSHAKE_MS);

	let size: { width: number; height: number; name: string };
	try {
		const banner = (await reader.read(12)).toString("latin1");
		const version = /^RFB (\d{3})\.(\d{3})\n$/.exec(banner);
		if (!version)
			throw new NeoError(
				"UNAVAILABLE",
				"The console socket does not speak RFB",
			);
		const major = Number(version[1]);
		const minor = Number(version[2]);
		if (major < 3 || (major === 3 && minor < 7))
			throw new NeoError(
				"UNAVAILABLE",
				`The machine's screen uses RFB ${major}.${minor}, older than 3.7`,
			);
		const minor38 = major > 3 || minor >= 8;
		await write(
			Buffer.from(minor38 ? "RFB 003.008\n" : "RFB 003.007\n", "latin1"),
		);

		const count = (await reader.read(1))[0] ?? 0;
		if (count === 0) {
			const length = (await reader.read(4)).readUInt32BE(0);
			throw failure(
				await reader.read(Math.min(length, MAX_NAME_BYTES)),
				"The machine's screen refused the connection",
			);
		}
		const types = [...(await reader.read(count))];
		if (!types.includes(1))
			throw new NeoError(
				"UNAVAILABLE",
				`The machine's screen needs authentication (security types ${types.join(", ")}); only "none" is supported`,
			);
		await write(Buffer.from([1]));
		if (minor38) {
			const result = (await reader.read(4)).readUInt32BE(0);
			if (result !== 0) {
				const length = (await reader.read(4)).readUInt32BE(0);
				throw failure(
					await reader.read(Math.min(length, MAX_NAME_BYTES)),
					"The machine's screen refused the connection",
				);
			}
		}
		await write(Buffer.from([1])); // ClientInit: shared, so the owner's viewer is not disconnected
		const init = await reader.read(24);
		const nameLength = init.readUInt32BE(20);
		if (nameLength > MAX_NAME_BYTES)
			throw new NeoError("UNAVAILABLE", "The machine's screen sent a bad name");
		const name = (await reader.read(nameLength)).toString("utf8");
		size = { width: init.readUInt16BE(0), height: init.readUInt16BE(2), name };
	} catch (error) {
		clearTimeout(timer);
		cleanup();
		stream.destroy();
		throw error;
	}
	clearTimeout(timer);
	reader.draining = true;
	// From here the caller owns the abort (`sendInput` releases what is held, then closes); the socket must stay usable for that.
	cleanup();

	let closePromise: Promise<void> | null = null;
	return {
		...size,
		key: (keysym, down) => {
			const message = Buffer.alloc(8);
			message.writeUInt8(4, 0);
			message.writeUInt8(down ? 1 : 0, 1);
			message.writeUInt32BE(keysym >>> 0, 4);
			return write(message);
		},
		pointer: (x, y, mask) => {
			const message = Buffer.alloc(6);
			message.writeUInt8(5, 0);
			message.writeUInt8(mask & 0xff, 1);
			message.writeUInt16BE(Math.min(Math.max(x, 0), 0xffff), 2);
			message.writeUInt16BE(Math.min(Math.max(y, 0), 0xffff), 4);
			return write(message);
		},
		close() {
			closePromise ??= new Promise<void>((resolve) => {
				if (stream.destroyed) return resolve();
				// A server that does not answer the end of our side must not hold the caller up.
				const timer = setTimeout(() => stream.destroy(), CLOSE_MS);
				stream.once("close", () => {
					clearTimeout(timer);
					resolve();
				});
				stream.end();
			});
			return closePromise;
		},
	};
}

// ---- events to messages ----

/** RFB pointer button bits. */
export const BUTTON = {
	wheelUp: 1 << 3,
	wheelDown: 1 << 4,
	wheelLeft: 1 << 5,
	wheelRight: 1 << 6,
} as const;

const MAX_WHEEL_CLICKS = 100;

type Step =
	| { kind: "key"; keysym: number; down: boolean }
	| { kind: "pointer"; x: number; y: number; mask: number };

function wheel(x: number, y: number, mask: number, clicks: number): Step[] {
	if (clicks > MAX_WHEEL_CLICKS)
		throw new NeoError(
			"INVALID",
			`A scroll event is at most ${MAX_WHEEL_CLICKS} steps`,
		);
	const steps: Step[] = [];
	for (let i = 0; i < clicks; i++) {
		steps.push({ kind: "pointer", x, y, mask });
		steps.push({ kind: "pointer", x, y, mask: 0 });
	}
	return steps;
}

/**
 * The messages for a list of events, in order. Nothing is sent before every event is checked: an unsupported character or
 * an unknown key name is an INVALID error and no key has gone out. A full key press (`down` unset) or a typed character
 * holds its modifiers while the key is down and releases them in reverse; a scroll moves the pointer, then clicks the
 * wheel button once per step (positive `dy` scrolls down, positive `dx` right).
 */
export function compileInput(
	events: InputEvent[],
	keymap: Keymap | null,
): Step[] {
	const steps: Step[] = [];
	for (const event of events) {
		if (event.type === "text") {
			for (const stroke of textToStrokes(event.text, keymap)) {
				const held: number[] = [];
				if (stroke.shift) held.push(KEYSYM.Shift_L);
				if (stroke.altgr) held.push(KEYSYM.AltGr);
				for (const keysym of held)
					steps.push({ kind: "key", keysym, down: true });
				steps.push({ kind: "key", keysym: stroke.keysym, down: true });
				steps.push({ kind: "key", keysym: stroke.keysym, down: false });
				for (const keysym of held.reverse())
					steps.push({ kind: "key", keysym, down: false });
			}
		} else if (event.type === "key") {
			const keysyms = keyToKeysyms(event.key, keymap);
			if (event.down !== false)
				for (const keysym of keysyms)
					steps.push({ kind: "key", keysym, down: true });
			if (event.down !== true)
				for (const keysym of [...keysyms].reverse())
					steps.push({ kind: "key", keysym, down: false });
		} else if (event.type === "pointer") {
			steps.push({
				kind: "pointer",
				x: event.x,
				y: event.y,
				mask: event.buttons,
			});
		} else {
			steps.push({ kind: "pointer", x: event.x, y: event.y, mask: 0 });
			if (event.dy !== 0)
				steps.push(
					...wheel(
						event.x,
						event.y,
						event.dy > 0 ? BUTTON.wheelDown : BUTTON.wheelUp,
						Math.abs(event.dy),
					),
				);
			if (event.dx !== 0)
				steps.push(
					...wheel(
						event.x,
						event.y,
						event.dx > 0 ? BUTTON.wheelRight : BUTTON.wheelLeft,
						Math.abs(event.dx),
					),
				);
		}
	}
	return steps;
}

export interface SendOptions {
	/** `null`: a keymap neo does not recognise; typed text is refused, named keys go out. */
	keymap: Keymap | null;
	/** Pause between two messages (default 5 ms): a guest that gets keys faster than its input stack reads them drops some. */
	keyDelayMs?: number;
	signal?: AbortSignal;
	/** After a failure or an abort, how long to wait for each release message before giving up on a server that does not read (default 500 ms). */
	releaseTimeoutMs?: number;
}

const DEFAULT_KEY_DELAY_MS = 5;
const RELEASE_MS = 500;

/**
 * `promise`, unless the signal fires first: a write that the server never acknowledges (QEMU stopped reading, the socket
 * buffer is full) must not hold the call past Stop. The late settling of `promise` is ignored.
 */
function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise;
	return new Promise<T>((resolve, reject) => {
		if (signal.aborted) {
			promise.catch(() => undefined);
			return reject(abortReason(signal));
		}
		const onAbort = () => {
			promise.catch(() => undefined);
			reject(abortReason(signal));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

/** Waits for a release message, at most `ms`; true when it was sent. Never throws: a dead connection cannot be put right. */
function settled(promise: Promise<void>, ms: number): Promise<boolean> {
	return new Promise<boolean>((resolve) => {
		const timer = setTimeout(() => resolve(false), ms);
		promise.then(
			() => {
				clearTimeout(timer);
				resolve(true);
			},
			() => {
				clearTimeout(timer);
				resolve(false);
			},
		);
	});
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(abortReason(signal));
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal ? abortReason(signal) : new Error("aborted"));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * Sends `events` through `client`, paced, and ends early when the signal fires. Whatever is still held down when the call
 * ends (a failure or an abort in the middle of a key combination or a drag) is released again, best effort, so a guest
 * is never left with Shift or a mouse button stuck.
 */
export async function sendInput(
	client: RfbClient,
	events: InputEvent[],
	options: SendOptions,
): Promise<void> {
	const steps = compileInput(events, options.keymap);
	const delay = options.keyDelayMs ?? DEFAULT_KEY_DELAY_MS;
	const heldKeys: number[] = [];
	let pointerAt: { x: number; y: number; mask: number } | null = null;
	const maxX = Math.max(client.width - 1, 0);
	const maxY = Math.max(client.height - 1, 0);
	try {
		for (const [index, step] of steps.entries()) {
			if (options.signal?.aborted) throw abortReason(options.signal);
			if (step.kind === "key") {
				if (step.down) heldKeys.push(step.keysym);
				else {
					const at = heldKeys.lastIndexOf(step.keysym);
					if (at >= 0) heldKeys.splice(at, 1);
				}
				await raceAbort(client.key(step.keysym, step.down), options.signal);
			} else {
				// A position outside the screen is put on its edge (the guest's absolute pointer has no outside).
				const x = Math.min(step.x, maxX);
				const y = Math.min(step.y, maxY);
				pointerAt = { x, y, mask: step.mask };
				await raceAbort(client.pointer(x, y, step.mask), options.signal);
			}
			if (delay > 0 && index < steps.length - 1)
				await sleep(delay, options.signal);
		}
	} catch (error) {
		// Put right what the half-sent list left pressed; a dead connection simply cannot be put right.
		// A server that does not read (a blocked QEMU) would never acknowledge these either: the first release that
		// does not go through in time ends the attempt, and the caller's close() destroys the connection.
		const releaseMs = options.releaseTimeoutMs ?? RELEASE_MS;
		let responsive = true;
		for (const keysym of [...heldKeys].reverse()) {
			if (!responsive) break;
			responsive = await settled(client.key(keysym, false), releaseMs);
		}
		if (responsive && pointerAt && pointerAt.mask !== 0)
			await settled(client.pointer(pointerAt.x, pointerAt.y, 0), releaseMs);
		throw error;
	}
}
