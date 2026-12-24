import { randomBytes } from "node:crypto";
import { pipeline, Readable, Transform } from "node:stream";
import type { TerminalDriver } from "@neo/host";
import {
	isServerTarget,
	NeoError,
	type NeoErrorCode,
	PASTE,
} from "@neo/shared";
import { isBoxTarget } from "../access/terminal-target.js";
import type { TerminalRegistry } from "./registry.js";

/** A refusal with the HTTP status the route answers with. */
export class PasteFailure extends NeoError {
	constructor(
		readonly status: number,
		code: NeoErrorCode,
		message: string,
	) {
		super(code, message);
		this.name = "PasteFailure";
	}
}

const HEAD_BYTES = 32;
/** How long a failed upload waits for the machine to delete its partial file. */
const REMOVE_WAIT_MS = 3000;

/**
 * The type of a file from its first bytes, as the extension to give it, or null when it is none of the known ones.
 * Magic numbers only: neither the client's file name nor its declared type is believed.
 */
export function sniffExtension(head: Uint8Array): string | null {
	const at = (offset: number, ...bytes: number[]) =>
		bytes.every((byte, i) => head[offset + i] === byte);
	const text = (offset: number, value: string) =>
		[...value].every((char, i) => head[offset + i] === char.charCodeAt(0));
	if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "png";
	if (at(0, 0xff, 0xd8, 0xff)) return "jpg";
	if (text(0, "GIF87a") || text(0, "GIF89a")) return "gif";
	if (text(0, "RIFF") && text(8, "WEBP")) return "webp";
	if (text(0, "%PDF-")) return "pdf";
	// "BM", then the size, then two reserved 16-bit fields that are zero.
	if (text(0, "BM") && at(6, 0, 0, 0, 0)) return "bmp";
	if (at(0, 0x49, 0x49, 0x2a, 0x00) || at(0, 0x4d, 0x4d, 0x00, 0x2a))
		return "tiff";
	if (text(4, "ftyp")) {
		const brand = String.fromCharCode(...head.slice(8, 12));
		if (/^(heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(brand))
			return "heic";
	}
	return null;
}

/** Extensions taken from the client's file name when the bytes say nothing: a short whitelist, never anything else. */
const NAME_EXTENSIONS = new Set([
	"png",
	"jpg",
	"jpeg",
	"gif",
	"webp",
	"pdf",
	"bmp",
	"tif",
	"tiff",
	"heic",
	"heif",
	"txt",
	"md",
	"json",
	"csv",
	"log",
	"yaml",
	"yml",
	"xml",
	"zip",
]);

/** The whitelisted extension of a client file name, lower case, or null. */
export function extensionOfName(name: string | undefined): string | null {
	if (!name) return null;
	const base = name.split(/[\\/]/).pop() ?? "";
	const dot = base.lastIndexOf(".");
	if (dot <= 0) return null;
	const ext = base
		.slice(dot + 1)
		.normalize("NFKC")
		.toLowerCase();
	return NAME_EXTENSIONS.has(ext) ? ext : null;
}

/**
 * A client file name made fit for a toast and a log line: last path segment, letters, digits and `. _ - ( )` and spaces
 * only (control, format and bidi characters become `_`), cut to 40 characters. Never used to name a file.
 */
export function shortName(name: string | undefined): string {
	const base = (name ?? "").split(/[\\/]/).pop() ?? "";
	const clean = [...base.normalize("NFKC")]
		.map((char) => (/^[\p{L}\p{N} ._()-]$/u.test(char) ? char : "_"))
		.join("")
		.replace(/\s+/g, " ")
		.trim();
	const cut = [...clean].slice(0, 40).join("");
	return cut === "" || /^[._ ]+$/.test(cut) ? "file" : cut;
}

const two = (n: number) => String(n).padStart(2, "0");

/** `paste-<yyyymmddhhmmss UTC>-<16 hex>.<ext>`: the whole name is made here. */
export function pasteFileName(
	at: number,
	random: Buffer,
	extension: string,
): string {
	const d = new Date(at);
	const stamp = `${d.getUTCFullYear()}${two(d.getUTCMonth() + 1)}${two(d.getUTCDate())}${two(d.getUTCHours())}${two(d.getUTCMinutes())}${two(d.getUTCSeconds())}`;
	return `paste-${stamp}-${random.toString("hex")}.${extension}`;
}

async function* continued(
	head: Buffer[],
	iterator: AsyncIterator<Buffer>,
): AsyncGenerator<Buffer> {
	try {
		yield* head;
		for (;;) {
			const next = await iterator.next();
			if (next.done) return;
			yield next.value;
		}
	} finally {
		await iterator.return?.();
	}
}

/** The first `want` bytes (fewer if the stream ends first) and a stream that still has all of them in front. */
async function peek(
	source: Readable,
	want: number,
	idleMs: number,
): Promise<{ head: Buffer; whole: Readable }> {
	const iterator = source[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
	const chunks: Buffer[] = [];
	let length = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		while (length < want) {
			clearTimeout(timer);
			timer = setTimeout(
				() =>
					source.destroy(
						new PasteFailure(
							408,
							"UNAVAILABLE",
							"The upload stalled and was stopped",
						),
					),
				idleMs,
			);
			const next = await iterator.next();
			if (next.done) break;
			chunks.push(next.value);
			length += next.value.length;
		}
	} catch (error) {
		await iterator.return?.().catch(() => {});
		throw error;
	} finally {
		clearTimeout(timer);
	}
	return {
		head: Buffer.concat(chunks).subarray(0, want),
		whole: Readable.from(continued(chunks, iterator), { objectMode: false }),
	};
}

/**
 * Passes exactly `declared` bytes and nothing more, and drops a source that stalls: the limits hold while the body
 * streams, not only against a header the client may lie about.
 */
function limiter(declared: number, idleMs: number): Transform {
	let total = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const arm = (self: Transform) => {
		clearTimeout(timer);
		timer = setTimeout(
			() =>
				self.destroy(
					new PasteFailure(
						408,
						"UNAVAILABLE",
						"The upload stalled and was stopped",
					),
				),
			idleMs,
		);
		timer.unref();
	};
	const out: Transform = new Transform({
		construct(callback) {
			arm(out);
			callback();
		},
		transform(chunk: Buffer, _encoding, callback) {
			total += chunk.length;
			if (total > declared || total > PASTE.MAX_FILE_BYTES) {
				return callback(
					new PasteFailure(
						413,
						"INVALID",
						"The file is larger than it was announced to be, or than the limit",
					),
				);
			}
			arm(out);
			callback(null, chunk);
		},
		flush(callback) {
			clearTimeout(timer);
			callback(
				total === declared
					? null
					: new PasteFailure(400, "INVALID", "The file arrived incomplete"),
			);
		},
		destroy(error, callback) {
			clearTimeout(timer);
			callback(error);
		},
	});
	return out;
}

export interface PasteServiceOptions {
	registry: Pick<TerminalRegistry, "get">;
	driver: () => TerminalDriver;
	/** The `terminal.vms` feature: sessions on a machine are served only with it. */
	vmsEnabled: () => boolean;
	clock: () => number;
	/** Random bytes for the file name; the system's CSPRNG by default. */
	random?: (size: number) => Buffer;
	maxFiles?: number;
	windowMs?: number;
	maxConcurrent?: number;
	idleMs?: number;
	finishMs?: number;
}

export interface PasteStored {
	path: string;
	size: number;
	extension: string;
	/** The client's name, sanitised and short. */
	name: string;
	target: string;
}

/**
 * Stores a file a browser pasted into a terminal session on the machine the session runs on. The destination is derived
 * from the session alone (the client names no path and no machine), the file name is made here, and only the session's
 * controller may upload. The route (`paste-route.ts`) has done login, transport and CSRF before this runs.
 */
export class PasteService {
	readonly #o: Required<
		Pick<
			PasteServiceOptions,
			"maxFiles" | "windowMs" | "maxConcurrent" | "idleMs" | "finishMs"
		>
	> &
		PasteServiceOptions;
	readonly #recent = new Map<string, number[]>();
	readonly #active = new Map<string, number>();

	constructor(options: PasteServiceOptions) {
		this.#o = {
			maxFiles: PASTE.MAX_PER_WINDOW,
			windowMs: PASTE.WINDOW_MS,
			maxConcurrent: PASTE.MAX_CONCURRENT,
			idleMs: PASTE.IDLE_MS,
			finishMs: PASTE.FINISH_MS,
			// An option left undefined keeps its default.
			...(Object.fromEntries(
				Object.entries(options).filter(([, value]) => value !== undefined),
			) as PasteServiceOptions),
		};
	}

	async store(input: {
		sessionId: string;
		device: string;
		/** The declared length of the body; the stream must carry exactly this many bytes. */
		size: number;
		name?: string;
		stream: Readable;
		signal?: AbortSignal;
	}): Promise<PasteStored> {
		const { sessionId } = input;
		const session = this.#o.registry.get(sessionId);
		if (!session) {
			throw new PasteFailure(404, "NOT_FOUND", "There is no such session");
		}
		if (session.state === "ended") {
			throw new PasteFailure(409, "CONFLICT", "That session has ended");
		}
		// Only the device that controls the session types into it, so only it may put files there.
		if (session.controller?.device.id !== input.device) {
			throw new PasteFailure(
				403,
				"FORBIDDEN",
				"This device only watches the session (or another device took it over); take it over to paste files",
			);
		}
		const target = session.target;
		const driver = this.#o.driver();
		// a box and a saved server are no machine: terminal.vms does not decide about them
		const machine =
			target !== "host" && !isBoxTarget(target) && !isServerTarget(target);
		if (machine && !this.#o.vmsEnabled()) {
			throw new PasteFailure(
				501,
				"UNAVAILABLE",
				"Pasting files is not available for sessions on machines (terminal.vms is off)",
			);
		}
		const { storePaste } = driver;
		if (!storePaste) {
			throw new PasteFailure(
				501,
				"UNAVAILABLE",
				`Pasting files is not supported for this session's machine (${target})`,
			);
		}
		if (!Number.isSafeInteger(input.size) || input.size <= 0) {
			throw new PasteFailure(400, "INVALID", "That file is empty");
		}
		if (input.size > PASTE.MAX_FILE_BYTES) {
			throw new PasteFailure(
				413,
				"INVALID",
				`That file is larger than ${PASTE.MAX_FILE_BYTES / 1024 / 1024} MiB`,
			);
		}
		const release = this.#admit(sessionId);
		try {
			const { head, whole } = await peek(
				input.stream,
				HEAD_BYTES,
				this.#o.idleMs,
			);
			const extension =
				sniffExtension(head) ?? extensionOfName(input.name) ?? "bin";
			const name = pasteFileName(
				this.#o.clock(),
				(this.#o.random ?? randomBytes)(8),
				extension,
			);
			const guarded = limiter(input.size, this.#o.idleMs);
			pipeline(whole, guarded, () => {});
			// Once the whole body is in the machine's hands, it has `finishMs` to store it (ssh write, the cleanup sweep, the
			// final checks); the idle timer only covers the upload.
			const stop = new AbortController();
			let timedOut = false;
			let finishTimer: ReturnType<typeof setTimeout> | undefined;
			guarded.once("end", () => {
				finishTimer = setTimeout(() => {
					timedOut = true;
					stop.abort();
				}, this.#o.finishMs);
			});
			const onAbort = () => stop.abort();
			if (input.signal?.aborted) stop.abort();
			else input.signal?.addEventListener("abort", onAbort, { once: true });
			try {
				const stored = await storePaste
					.call(driver, {
						target: target === "host" ? undefined : target,
						name,
						size: input.size,
						stream: guarded,
						signal: stop.signal,
					})
					.finally(() => {
						clearTimeout(finishTimer);
						input.signal?.removeEventListener("abort", onAbort);
					});
				return {
					path: stored.path,
					size: input.size,
					extension,
					name: shortName(input.name),
					target,
				};
			} catch (error) {
				guarded.destroy();
				// Nothing half-written stays behind (the script removes its own part on a signal; this covers a script that
				// could not). A file that already existed under that name is not ours to remove.
				if (!(error instanceof NeoError && error.code === "CONFLICT")) {
					// Waited for, but not for long: the machine that just failed may not answer this either.
					let timer: ReturnType<typeof setTimeout> | undefined;
					await Promise.race([
						Promise.resolve(
							driver.removePaste?.(
								target === "host" ? undefined : target,
								name,
							),
						).catch(() => {}),
						new Promise<void>((resolve) => {
							timer = setTimeout(resolve, REMOVE_WAIT_MS);
						}),
					]);
					clearTimeout(timer);
				}
				if (timedOut) {
					throw new PasteFailure(
						504,
						"UNAVAILABLE",
						"The machine did not finish storing the file in time",
					);
				}
				if (error instanceof NeoError) throw error;
				throw new PasteFailure(
					502,
					"UNAVAILABLE",
					"Could not reach the machine this session runs on",
				);
			}
		} finally {
			release();
		}
	}

	/** Counts the upload against the session's limits; the returned function ends it. */
	#admit(sessionId: string): () => void {
		const now = this.#o.clock();
		const recent = (this.#recent.get(sessionId) ?? []).filter(
			(at) => now - at < this.#o.windowMs,
		);
		if ((this.#active.get(sessionId) ?? 0) >= this.#o.maxConcurrent) {
			throw new PasteFailure(
				429,
				"UNAVAILABLE",
				"Other files of this session are still uploading; wait a moment",
			);
		}
		if (recent.length >= this.#o.maxFiles) {
			throw new PasteFailure(
				429,
				"UNAVAILABLE",
				`At most ${this.#o.maxFiles} files can be pasted into a session per minute`,
			);
		}
		recent.push(now);
		this.#recent.set(sessionId, recent);
		this.#active.set(sessionId, (this.#active.get(sessionId) ?? 0) + 1);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const left = (this.#active.get(sessionId) ?? 1) - 1;
			if (left <= 0) this.#active.delete(sessionId);
			else this.#active.set(sessionId, left);
			if (this.#recent.size > 200) {
				for (const [key, times] of this.#recent) {
					if (times.every((at) => this.#o.clock() - at >= this.#o.windowMs)) {
						this.#recent.delete(key);
					}
				}
			}
		};
	}
}

const SWEEP_EVERY_MS = 6 * 60 * 60 * 1000;
const SWEEP_FIRST_MS = 60_000;

/**
 * Deletes our old paste files on the host shortly after start and every 6 hours (an upload does it on the machine it
 * goes to as well). Best effort: a failure is reported and the next round tries again. Returns the function that stops it.
 */
export function startPasteSweep(
	driver: Pick<TerminalDriver, "sweepPaste">,
	onError: (error: unknown) => void,
): () => void {
	const run = () => {
		void driver.sweepPaste?.().catch(onError);
	};
	const first = setTimeout(run, SWEEP_FIRST_MS);
	const every = setInterval(run, SWEEP_EVERY_MS);
	first.unref();
	every.unref();
	return () => {
		clearTimeout(first);
		clearInterval(every);
	};
}
