import { createReadStream, createWriteStream } from "node:fs";
import { stat, unlink } from "node:fs/promises";
import { type Duplex, Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
	AGENT_MAX_LINE_BYTES,
	type BoxId,
	IsoName,
	isNasPool,
	NeoError,
	NormalisedAbsolutePath,
	PoolName,
	parseWireLine,
	VM_EVENT_TOPIC,
	VmEventWire,
	VmWriteDone,
} from "@neo/shared";
import type { VmDriver, VmEvent } from "../ports.js";
import type { BoxConnection } from "./connection.js";
import { ConsoleBridge } from "./console-bridge.js";
import { LineReader } from "./lines.js";

// Box 1's VM driver for a machine host on a second box: every method of `VmDriver` asks the agent over the connection of phase 1
// (`vm.*` in @neo/shared/box-vm) and gives back what a local driver gives, so the callers do not know which box they talk to.
//
// A file path in an argument always means a file on THIS box (box 1): its bytes are streamed (`uploadVolume`, `downloadVolume`,
// `screenshot`), so the backup, restore, export and screenshot code works as it is. Work that is only about files of box 1
// (`convertImage`, `describeImage`) is done by box 1's own driver. The NAS pools stay on box 1 until phase 5. When the box is away
// every call fails at once with UNAVAILABLE (the connection says so).

const NAS_TEXT = "NAS storage pools are not available on a second box yet";

const unavailable = (message: string): NeoError =>
	new NeoError("UNAVAILABLE", message);

/** The same names the real driver accepts; anything else is INVALID before a byte moves. */
function checkVolume(pool: string, name: string): void {
	if (!PoolName.safeParse(pool).success)
		throw new NeoError("INVALID", "Unknown storage pool");
	if (!IsoName.safeParse(name).success)
		throw new NeoError("INVALID", "Invalid volume name");
}

function refuseNas(pool: string): void {
	if (isNasPool(pool)) throw unavailable(NAS_TEXT);
}

/** A file of box 1 for an upload or a download: absolute and normalised, never `/` itself (the same rule the real driver has). */
function hostFile(file: string): string {
	if (file === "/" || !NormalisedAbsolutePath.safeParse(file).success)
		throw new NeoError(
			"INVALID",
			"The file must be an absolute, normalised path",
		);
	return file;
}

/** A readable that carries exactly `bytes` bytes of `source` and fails with UNAVAILABLE when the box stops sooner. */
function exactly(source: Readable, bytes: number, what: string): Readable {
	let seen = 0;
	const out = new Transform({
		transform(chunk: Buffer, _encoding, done) {
			seen += chunk.length;
			if (seen > bytes)
				done(new NeoError("INTERNAL", `${what} sent more than it said`));
			else done(null, chunk);
		},
		flush(done) {
			done(
				seen === bytes
					? null
					: unavailable(`The connection broke while ${what} was sent`),
			);
		},
	});
	source.once("error", (error) => out.destroy(error));
	// the connection closing without an end (the box went away, or a signal destroyed it) is a broken copy, not a short one
	source.once("close", () => {
		if (!out.writableEnded)
			out.destroy(unavailable(`The connection broke while ${what} was sent`));
	});
	source.pipe(out);
	out.once("close", () => source.destroy());
	return out;
}

export interface RemoteVmOptions {
	connection: BoxConnection;
	/** The box's id: written on every machine it lists. */
	box: BoxId;
	/** Box 1's own driver, for the work on files of box 1 (`convertImage`, `describeImage`). */
	local: Pick<VmDriver, "convertImage" | "describeImage">;
	/** Where the private folder of the console sockets is made (default the temporary directory). */
	consoleDir?: string;
	/** How long a console socket nobody connected to lives (default 30 s). */
	consoleIdleMs?: number;
}

export type RemoteVmDriver = VmDriver & {
	readonly box: BoxId;
	/** Closes the console sockets and removes their folder. */
	dispose(): Promise<void>;
};

export function createRemoteVm(o: RemoteVmOptions): RemoteVmDriver {
	const conn = o.connection;
	const box = o.box;
	const tag = <T extends { box?: string; offline?: boolean }>(m: T): T => ({
		...m,
		box,
		offline: false,
	});

	const bridge = new ConsoleBridge({
		open: (name) => conn.stream("vm.console", { name }),
		baseDir: o.consoleDir,
		idleMs: o.consoleIdleMs,
	});

	// ---- events: one subscription to the connection for all listeners ----
	const listeners = new Set<(e: VmEvent) => void>();
	let offEvent: (() => void) | null = null;
	let offState: (() => void) | null = null;
	const emit = (event: VmEvent): void => {
		for (const listener of [...listeners]) {
			try {
				listener(event);
			} catch {
				// a broken listener must not stop the others
			}
		}
	};

	/** Sends the bytes and reads the line after them that says whether the box wrote them. */
	async function sendBytes(
		duplex: Duplex,
		source: Readable,
		bytes: number,
		signal: AbortSignal | undefined,
	): Promise<void> {
		const reader = new LineReader(duplex, AGENT_MAX_LINE_BYTES);
		// the box may say why it stopped taking bytes before they are all sent
		const answer = reader.readLine().then(
			(line) => ({ line }),
			(error: unknown) => ({ line: null as string | null, error }),
		);
		let seen = 0;
		const counter = new Transform({
			transform(chunk: Buffer, _encoding, done) {
				seen += chunk.length;
				if (seen > bytes)
					done(new NeoError("INVALID", "The source gave more bytes than said"));
				else done(null, chunk);
			},
		});
		const sent = pipeline(source, counter, duplex, {
			end: false,
			signal,
		}).then(
			() => ({ sent: true as const }),
			(error: unknown) => ({ error }),
		);
		const first = await Promise.race([answer, sent]);
		let line: string | null;
		if ("line" in first) line = first.line;
		else if ("sent" in first) {
			if (seen !== bytes) {
				duplex.destroy();
				throw new NeoError("INVALID", "The source gave fewer bytes than said");
			}
			line = (await answer).line;
		} else {
			line = await Promise.race([
				answer.then((a) => a.line),
				new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
			]);
			if (signal?.aborted) throw signal.reason ?? new Error("aborted");
			if (line === null) throw first.error;
		}
		if (line === null)
			throw unavailable("The box went away while data was sent");
		const parsed = parseWireLine(line, VmWriteDone);
		if (!parsed.ok)
			throw new NeoError(
				"INTERNAL",
				"The box answered a write in a way neod does not understand",
			);
		if ("failed" in parsed.value)
			throw new NeoError(
				parsed.value.failed.code,
				parsed.value.failed.message.replace(/[^\x20-\x7e]/g, "?").slice(0, 200),
			);
	}

	async function readStream(
		op: "vm.volume.read" | "vm.screenshot" | "vm.guest.read",
		args: never,
		signal: AbortSignal | undefined,
		what: string,
	): Promise<{ bytes: number; stream: Readable }> {
		const { stream, result } = await conn.streamWithResult(op, args, {
			signal,
		});
		const bytes = (result as { bytes: number }).bytes;
		return { bytes, stream: exactly(stream, bytes, what) };
	}

	async function readVolume(
		pool: PoolName,
		name: string,
		opts?: { signal?: AbortSignal },
	): Promise<{ bytes: number; stream: Readable }> {
		refuseNas(pool);
		opts?.signal?.throwIfAborted();
		return await readStream(
			"vm.volume.read",
			{ pool, name } as never,
			opts?.signal,
			"the volume",
		);
	}

	async function writeVolume(
		pool: PoolName,
		name: string,
		bytes: number,
		source: Readable,
		opts?: { signal?: AbortSignal; offset?: number },
	): Promise<void> {
		refuseNas(pool);
		opts?.signal?.throwIfAborted();
		// a write at a place of the file is the agent's own business: box 1 sends whole volumes
		if (opts?.offset)
			throw new NeoError(
				"INVALID",
				"A write at an offset is not available over a box connection",
			);
		const stream = await conn.stream(
			"vm.volume.write",
			{ pool, name, bytes },
			{ signal: opts?.signal },
		);
		try {
			await sendBytes(stream, source, bytes, opts?.signal);
		} finally {
			stream.destroy();
			source.destroy();
		}
	}

	return {
		box,
		dispose: () => bridge.dispose(),

		capabilities: () => conn.request("vm.capabilities", {}),
		list: async () => (await conn.request("vm.list", {})).map(tag),
		get: async (name) => {
			const detail = await conn.request("vm.get", { name });
			return detail ? tag(detail) : null;
		},
		power: async (name, action) => {
			await conn.request("vm.power", { name, action });
		},
		watch(listener) {
			listeners.add(listener);
			if (!offEvent) {
				offEvent = conn.onEvent((event) => {
					if (event.topic !== VM_EVENT_TOPIC) return;
					const parsed = VmEventWire.safeParse(event.data);
					if (parsed.success) emit(parsed.data);
				});
				let was = conn.state.link;
				offState = conn.onState((state) => {
					// after a reconnect the machines may have changed in the meantime: say so, the readers ask again
					if (state.link === "online" && was !== "online")
						emit({ type: "resync" });
					was = state.link;
				});
			}
			return () => {
				listeners.delete(listener);
				if (listeners.size === 0) {
					offEvent?.();
					offState?.();
					offEvent = null;
					offState = null;
				}
			};
		},
		async define(spec) {
			await conn.request("vm.define", { spec: spec as never });
		},
		async deleteMachine(name, opts) {
			await conn.request("vm.delete", { name, deleteDisks: opts.deleteDisks });
		},
		dumpXml: async (name) => (await conn.request("vm.dumpxml", { name })).xml,
		defineXml: (xml, mode) => conn.request("vm.definexml", { xml, mode }),
		async materializeNvram(name) {
			await conn.request("vm.nvram.materialize", { name });
		},
		async setTitle(name, title) {
			await conn.request("vm.title", { name, title });
		},
		retire: (name) => conn.request("vm.retire", { name }),
		pools: (opts) =>
			conn.request("vm.pools", opts?.refresh ? { refresh: true } : {}),
		async setNasPools(dirs) {
			if (dirs.length > 0) throw unavailable(NAS_TEXT);
		},
		volumes: async (pool, opts) => {
			refuseNas(pool);
			return await conn.request("vm.volumes", {
				pool,
				...(opts?.refresh ? { refresh: true } : {}),
			});
		},
		async createVolume(pool, name, capacityBytes, format) {
			refuseNas(pool);
			await conn.request("vm.volume.create", {
				pool,
				name,
				capacityBytes,
				format,
			});
		},
		async deleteVolume(pool, name) {
			refuseNas(pool);
			await conn.request("vm.volume.delete", { pool, name });
		},
		async resizeVolume(pool, name, capacityBytes, format) {
			refuseNas(pool);
			await conn.request("vm.volume.resize", {
				pool,
				name,
				capacityBytes,
				format,
			});
		},
		async cloneVolume(pool, from, to, format) {
			refuseNas(pool);
			await conn.call("vm.volume.clone", { pool, from, to, format });
		},
		async convertVolume(from, to) {
			refuseNas(from.pool);
			refuseNas(to.pool);
			await conn.call("vm.volume.convert", { from, to });
		},
		readVolume,
		writeVolume,
		async uploadVolume(pool, name, file) {
			checkVolume(pool, name);
			const path = hostFile(file);
			refuseNas(pool);
			const info = await stat(path).catch(() => null);
			if (!info?.isFile())
				throw new NeoError("NOT_FOUND", "There is no such file");
			await writeVolume(pool, name, info.size, createReadStream(path));
		},
		async downloadVolume(pool, name, file) {
			checkVolume(pool, name);
			const path = hostFile(file);
			refuseNas(pool);
			const read = await readVolume(pool, name);
			try {
				await pipeline(read.stream, createWriteStream(path));
			} catch (error) {
				await unlink(path).catch(() => undefined);
				throw error;
			}
		},
		async backupDisk(name, target, opts) {
			const stop = new AbortController();
			const onAbort = (): void => stop.abort(opts.signal?.reason);
			opts.signal?.addEventListener("abort", onAbort, { once: true });
			if (opts.signal?.aborted) stop.abort(opts.signal.reason);
			// onBegun may be async and may fail: a failure abandons the copy (the box removes its scratch file)
			let begun: Promise<void> | null = null;
			try {
				const made = await conn.call(
					"vm.backup.disk",
					{
						name,
						target,
						id: opts.id,
						quiesce: opts.quiesce,
						scratchDir: opts.scratchDir,
					},
					{
						signal: stop.signal,
						onProgress: (progress) => {
							const p = progress as { percent?: number; begun?: true };
							if (p.percent !== undefined) opts.onProgress?.(p.percent);
							if (p.begun && opts.onBegun && !begun)
								begun = Promise.resolve()
									.then(() => opts.onBegun?.())
									.catch((error: unknown) => {
										stop.abort(error);
										throw error;
									});
						},
					},
				);
				if (begun) await begun;
				return made;
			} catch (error) {
				if (begun) await (begun as Promise<void>).catch(() => undefined);
				throw error;
			} finally {
				opts.signal?.removeEventListener("abort", onAbort);
			}
		},
		updateHardware: (name, patch) =>
			conn.request("vm.hardware.update", { name, patch }),
		async expandDisk(name, target, newBytes) {
			await conn.call("vm.disk.expand", { name, target, newBytes });
		},
		addDisk: async (name, sizeBytes, bus) =>
			(await conn.request("vm.disk.add", { name, sizeBytes, bus })).target,
		async setCdrom(name, target, image) {
			if (image) refuseNas(image.pool);
			await conn.request("vm.cdrom.set", { name, target, image });
		},
		safetySupport: (name) => conn.request("vm.safety.support", { name }),
		safetySnapshot: (name, id) => conn.call("vm.safety.snapshot", { name, id }),
		async revertSafetySnapshot(name, id, savedXml) {
			await conn.call("vm.safety.revert", { name, id, savedXml });
		},
		async releaseSafetySnapshot(name, id) {
			await conn.call("vm.safety.release", { name, id });
		},
		snapshots: (name) => conn.request("vm.snapshots", { name }),
		createSnapshot: (name, input) =>
			conn.call("vm.snapshot.create", {
				name,
				snapshot: input.snapshot,
				description: input.description,
				memory: input.memory,
			}),
		async revertSnapshot(name, snapshot) {
			await conn.call("vm.snapshot.revert", { name, snapshot });
		},
		async deleteSnapshot(name, snapshot) {
			await conn.call("vm.snapshot.delete", { name, snapshot });
		},
		stats: () => conn.request("vm.stats", {}),
		addresses: (name) => conn.request("vm.address", { name }),
		agentInfo: (name) => conn.request("vm.agentinfo", { name }),
		consoleSocket: (name) => bridge.socketFor(name),
		async screenshot(name, file, opts) {
			const path = hostFile(file);
			opts?.signal?.throwIfAborted();
			const read = await readStream(
				"vm.screenshot",
				{ name } as never,
				opts?.signal,
				"the screenshot",
			);
			try {
				await pipeline(read.stream, createWriteStream(path, { mode: 0o600 }));
			} catch (error) {
				await unlink(path).catch(() => undefined);
				throw error;
			}
		},
		async input(name, events, opts) {
			await conn.call("vm.input", { name, events }, { signal: opts?.signal });
		},
		screenSize: (name) => conn.request("vm.screensize", { name }),
		guestExec: (name, request, opts) =>
			conn.call("vm.guest.exec", { name, request }, { signal: opts?.signal }),
		async guestFileRead(name, path, maxBytes, opts) {
			opts?.signal?.throwIfAborted();
			const read = await readStream(
				"vm.guest.read",
				{ name, path, maxBytes } as never,
				opts?.signal,
				"the file",
			);
			const chunks: Buffer[] = [];
			for await (const chunk of read.stream) chunks.push(chunk as Buffer);
			return Buffer.concat(chunks);
		},
		async guestFileWrite(name, path, data, mode, opts) {
			opts?.signal?.throwIfAborted();
			const stream = await conn.stream(
				"vm.guest.write",
				{
					name,
					path,
					bytes: data.length,
					...(mode === undefined ? {} : { mode }),
				},
				{ signal: opts?.signal },
			);
			try {
				await sendBytes(
					stream,
					Readable.from([data]),
					data.length,
					opts?.signal,
				);
			} finally {
				stream.destroy();
			}
		},
		convertImage: (src, dst, format, onProgress, opts) =>
			o.local.convertImage(src, dst, format, onProgress, opts),
		...(o.local.describeImage
			? {
					describeImage: (file: string, format: "qcow2" | "raw") =>
						o.local.describeImage?.(file, format) as Promise<string>,
				}
			: {}),
	} satisfies RemoteVmDriver & { box: BoxId } as RemoteVmDriver;
}
