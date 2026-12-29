import { createReadStream, createWriteStream } from "node:fs";
import { stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
	type BoxId,
	IsoName,
	isNasPool,
	type LayerEndWire,
	NeoError,
	NormalisedAbsolutePath,
	PoolName,
	slotOfPool,
	VM_EVENT_TOPIC,
	VmEventWire,
} from "@neo/shared";
import { backupRunId, checkBackupTargets } from "../libvirt/backup-layer.js";
import { OwnerStep } from "../libvirt/backup-snapshot.js";
import { POOL_DIRS } from "../libvirt/parse.js";
import type { BoxLayerKeeper, VmDriver, VmEvent } from "../ports.js";
import type { BoxConnection } from "./connection.js";
import { ConsoleBridge } from "./console-bridge.js";
import { exactly, sendBytes, unavailable, writeSparse } from "./stream-io.js";

// Box 1's VM driver for a machine host on a second box: every method of `VmDriver` asks the agent over the connection of phase 1
// (`vm.*` in @neo/shared/box-vm) and gives back what a local driver gives, so the callers do not know which box they talk to.
//
// A file path in an argument always means a file on THIS box (box 1): its bytes are streamed (`uploadVolume`, `downloadVolume`,
// `screenshot`), so the backup, restore, export and screenshot code works as it is. Work that is only about files of box 1
// (`convertImage`, `describeImage`) is done by box 1's own driver. The NAS pools stay on box 1 until phase 5. When the box is away
// every call fails at once with UNAVAILABLE (the connection says so).

type BoxPool = "neo-vms" | "neo-iso";
const DATA_DISK_TEXT = "Data disks are not available on a second box";
const NAS_TEXT = "NAS storage pools are not available on a second box yet";

/** The same names the real driver accepts; anything else is INVALID before a byte moves. */
function checkVolume(pool: string, name: string): void {
	if (!PoolName.safeParse(pool).success)
		throw new NeoError("INVALID", "Unknown storage pool");
	if (!IsoName.safeParse(name).success)
		throw new NeoError("INVALID", "Invalid volume name");
}

function refuseNas(pool: PoolName): asserts pool is BoxPool {
	if (isNasPool(pool)) throw unavailable(NAS_TEXT);
	if (slotOfPool(pool)) throw unavailable(DATA_DISK_TEXT);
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

/** `backupSnapshotSupport`'s reason for a box whose agent has no layer operations (a build of one's own of the same release). */
export const NO_DIRECT_BACKUPS =
	"neod on that computer does not know direct backups yet";

/** An agent that does not know a call ends only that call's session, with these words (`agent/session.ts`). */
const unknownOperation = (error: unknown): boolean =>
	error instanceof NeoError &&
	error.code === "INVALID" &&
	error.message === "unknown operation";

const hasCode = (error: unknown, code: NeoError["code"]): boolean =>
	error instanceof NeoError && error.code === code;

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
		const stream = await conn.stream(
			"vm.volume.write",
			{
				pool,
				name,
				bytes,
				...(opts?.offset !== undefined ? { offset: opts.offset } : {}),
			},
			{ signal: opts?.signal },
		);
		try {
			await sendBytes(stream, source, bytes, opts?.signal);
		} finally {
			stream.destroy();
			source.destroy();
		}
	}

	// ---- the backup layer: a unit of the box keeps it (`vm.layer.*`), these only ask it ----

	const uuidOf = async (name: string): Promise<string> => {
		const machine = await conn.request("vm.get", { name });
		if (!machine)
			throw new NeoError("NOT_FOUND", `No machine named ${name} is there`);
		return machine.id;
	};

	const layers: BoxLayerKeeper = {
		begin: (input, opts) => conn.call("vm.layer.begin", input, opts),
		keep: (id) => conn.request("vm.layer.keep", { id }),
		end: (id) => conn.call("vm.layer.end", { id }),
		list: () =>
			conn.call("vm.layer.list", {}).catch((error: unknown) => {
				if (unknownOperation(error)) return { layers: [], unread: [] };
				throw error;
			}),
	};

	const support: VmDriver["backupSnapshotSupport"] = async (name, targets) => {
		checkBackupTargets(targets);
		const uuid = await uuidOf(name);
		try {
			return await conn.call("vm.layer.support", { name, uuid, targets });
		} catch (error) {
			if (unknownOperation(error))
				return { ok: false, reason: NO_DIRECT_BACKUPS };
			throw error;
		}
	};

	/** The answer of a finished unit in the port's words: what it could not merge is an error. */
	const outcomeOf = (end: LayerEndWire): "merged" | "part" | "nothing" => {
		if (end.result !== "failed") return end.result;
		if (end.ownerStep) throw new OwnerStep(end.ownerStep);
		throw new NeoError("CONFLICT", end.message);
	};

	return {
		box,
		dispose: () => bridge.dispose(),
		layers,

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
			await conn.request("vm.delete", {
				name,
				deleteDisks: opts.deleteDisks,
				...(opts.onlyOff ? { onlyOff: true } : {}),
			});
		},
		dumpXml: async (name) => (await conn.request("vm.dumpxml", { name })).xml,
		defineXml: (xml, mode) => conn.request("vm.definexml", { xml, mode }),
		async materializeNvram(name) {
			await conn.request("vm.nvram.materialize", { name });
		},
		async returnFreedMemory(name) {
			try {
				return await conn.call("vm.freedmemory", { name });
			} catch (error) {
				if (unknownOperation(error))
					return {
						outcome: "left",
						reason: "neod on its computer does not know this setting yet",
					};
				throw error;
			}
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
		async setDiskPool() {
			throw unavailable(DATA_DISK_TEXT);
		},
		async diskFacts() {
			throw unavailable(DATA_DISK_TEXT);
		},
		volumes: async (pool, opts) => {
			refuseNas(pool);
			return await conn.request("vm.volumes", {
				pool,
				...(opts?.refresh ? { refresh: true } : {}),
			});
		},
		async createVolume(pool, name, capacityBytes, format, opts) {
			refuseNas(pool);
			await conn.request("vm.volume.create", {
				pool,
				name,
				capacityBytes,
				format,
				...(opts?.sparse ? { sparse: true } : {}),
			});
		},
		async deleteVolume(pool, name) {
			refuseNas(pool);
			await conn.request("vm.volume.delete", { pool, name });
		},
		async volumeHolders(pool, volume) {
			refuseNas(pool);
			return (await conn.request("vm.volume.holders", { pool, name: volume }))
				.machines;
		},
		async firmwareHolders({ name, uuid }) {
			return (await conn.request("vm.firmware.holders", { name, uuid }))
				.machines;
		},
		async flushPool(pool, opts) {
			if (pool !== "neo-vms") throw unavailable(DATA_DISK_TEXT);
			await conn.request("vm.pool.flush", { pool, waitMs: opts.waitMs });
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
			await conn.call("vm.volume.convert", {
				from: { ...from, pool: from.pool },
				to: { ...to, pool: to.pool },
			});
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
				// Sparse like box 1's own `vol-download --sparse`: a raw disk that is mostly empty on the box is not written in full here.
				await writeSparse(read.stream, path);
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
		async addDisk(name, sizeBytes, bus, opts) {
			refuseNas(opts?.pool ?? "neo-vms");
			return (await conn.request("vm.disk.add", { name, sizeBytes, bus }))
				.target;
		},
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
		backupSnapshotSupport: support,
		// The backup job does not use this and `endBackupSnapshot` (it uses `layers`, which says who merged and why). They
		// give the port's meaning to everyone else: the contract, and the recovery of a layer that was left behind.
		async beginBackupSnapshot(name, idIn, targets) {
			const id = backupRunId(idIn);
			checkBackupTargets(targets);
			const can = await support(name, targets);
			if (!can.ok) throw new NeoError("CONFLICT", can.reason);
			const made = await layers.begin({
				id,
				name,
				uuid: await uuidOf(name),
				targets,
				floorBytes: 0,
			});
			if (!made.ok) throw new NeoError("CONFLICT", made.reason);
			return {
				id,
				disks: made.disks.map((d) => ({
					...d,
					// no path crosses the wire; a box keeps its machine storage where this server does (one release)
					basePath: join(POOL_DIRS["neo-vms"], d.base),
				})),
			};
		},
		async endBackupSnapshot(name, idIn) {
			const id = backupRunId(idIn);
			const found = await layers.list();
			if (
				!found.layers.some((l) => l.machine === name) &&
				!found.unread.includes(name)
			)
				return "nothing";
			// the run's own unit first, while it is there; else a unit of its own merges what was left behind
			const own = await conn
				.request("vm.layer.keep", { id })
				.catch((error: unknown) => {
					// CONFLICT: the unit is still making the layer. NOT_FOUND: there is no such unit here
					if (hasCode(error, "CONFLICT")) return { phase: "held" as const };
					if (hasCode(error, "NOT_FOUND")) return null;
					throw error;
				});
			if (own && own.phase !== "ended") return outcomeOf(await layers.end(id));
			const uuid = await uuidOf(name);
			return outcomeOf(await conn.call("vm.layer.merge", { id, name, uuid }));
		},
		async backupOverlayBytes(_name, idIn) {
			const suffix = `.neo-bk-${backupRunId(idIn)}.qcow2`;
			const volumes = await conn.request("vm.volumes", { pool: "neo-vms" });
			return volumes.reduce(
				(sum, v) => (v.name.endsWith(suffix) ? sum + v.allocationBytes : sum),
				0,
			);
		},
		async backupOverlays() {
			const found = await layers.list();
			return found.layers.map(({ id, volume, machine }) => ({
				id,
				volume,
				machine,
			}));
		},
		async removeBackupLayer(volume, opts) {
			try {
				const out = await conn.call("vm.layer.remove", {
					volume,
					remove: opts.remove,
				});
				return out.outcome === "unread"
					? { unread: out.machines }
					: out.outcome;
			} catch (error) {
				// a unit of the box works on that layer right now
				if (hasCode(error, "CONFLICT")) return "busy";
				if (unknownOperation(error)) return "used";
				throw error;
			}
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
