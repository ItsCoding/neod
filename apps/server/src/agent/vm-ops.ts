import { createReadStream } from "node:fs";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
	assertDefinitionDisksSelfContained,
	assertVolumeSelfContained,
	auditAgentDomain,
	type DiskUse,
	type DomainSpec,
	hardDiskVolumes,
	type VmDriver,
	type VmEvent,
} from "@neo/host";
import {
	type AgentError,
	isNasPool,
	NeoError,
	type PoolName,
	VM_EVENT_TOPIC,
	type VM_OPS,
	type VmWriteDone,
} from "@neo/shared";
import { diskUses, safeWriteVolume } from "./safe-write.js";
import type { AgentContext, AgentHandlers, StreamStart } from "./session.js";
import { defaultLocks, type VolumeLocks, volumeKey } from "./volume-locks.js";

// What the agent does for `vm.*` (the table is `VM_OPS` in @neo/shared/box-vm): each operation is one method of the box's own VM
// driver, asked with arguments the schema has already checked. This is the second place names, pools and volumes are checked (the
// driver is the third). Nothing here takes a path from box 1: a file is a stream, a screenshot is made in a folder of its own, and
// the NAS pools, which stay on box 1 until phase 5, are refused.

const NAS_TEXT = "NAS storage pools are not available on a second box yet";
const NO_VM = "Virtual machines are not available on this box";

/** What box 1 may be told of an error: the words of a `NeoError`, else a fixed phrase (a driver's message may hold a path). */
export function errorOf(error: unknown): AgentError {
	if (error instanceof NeoError)
		return { code: error.code, message: error.message.slice(0, 500) };
	return { code: "INTERNAL", message: "The operation failed" };
}

/**
 * The allow-list audit of a restore, run on the box that is going to define the text: a definition from box 1 is not trusted
 * (it may be box 1 that has been taken over). Refuses `qemu:commandline`, `hostdev`, `filesystem`, disks outside the `neo-vms`
 * pool and everything else the audit does not list.
 */
function auditXml(xml: string, bridges: readonly string[]): void {
	const problems = auditAgentDomain(xml, bridges);
	if (problems.length > 0)
		throw new NeoError(
			"INVALID",
			`The machine definition is not safe to define: ${problems.slice(0, 3).join("; ")}`,
		);
}

// FORMATS. A volume's format is never decided by its content. A guest writes the content of its raw disk and box 1 writes every
// volume, and the first bytes of a QED, VMDK, qcow or qcow2 image name other files of the box, which libvirt and qemu-img (root)
// would read or change. The format is the `driver type` of the disk that uses the volume (the audit allows qcow2 and raw only) or,
// for an operation on a free volume, what box 1 says it is, and every tool is given it: QEMU through the definition, libvirt's copy,
// conversion and resize through the driver (`storage.ts`: libvirt acts only when it takes the volume for the same format; a raw
// volume that looks like something else is copied or grown as bytes). What is said to be raw is never looked at. What is said to be
// qcow2 is looked at right before it is opened, with the volume and the bases of its chain locked (`withDisks`, `image-guard.ts`): a
// qcow2 image that names only volumes of the pool, none of them a raw disk of a machine (whose guest would write that header).

const LIVE_TEXT = "A machine that is not stopped uses this disk; stop it first";

const NOT_RAW_TOO =
	"That disk is opened as qcow2 by a machine (or a chain of one); it cannot also be a raw disk, whose guest would write its header";

/**
 * Runs `work` with the volumes of `disks` locked, after the look of `assertDefinitionDisksSelfContained` at every disk opened as qcow2
 * (the bases of its chain are locked as the look finds them), and a check that no volume is both a raw disk of a machine and opened
 * as qcow2 by one (this definition or another). A write of one of them (`safe-write.ts`) cannot come in between, and cannot start
 * afterwards because a machine has the disk then.
 */
async function withDisks<T>(
	vm: VmDriver,
	locks: VolumeLocks,
	disks: readonly DiskUse[],
	work: () => Promise<T>,
): Promise<T> {
	return await locks.hold(
		disks.map((d) => volumeKey("neo-vms", d.volume)),
		async (more) => {
			const uses = await diskUses(vm);
			const raw = new Set(uses.raw);
			for (const d of disks) if (d.format !== "qcow2") raw.add(d.volume);
			const opened = await assertDefinitionDisksSelfContained(vm, disks, {
				rawDisks: raw,
				enter: (link) => more([volumeKey(link.pool, link.name)]),
			});
			for (const d of disks)
				if (
					d.format !== "qcow2" &&
					(uses.qcow2.has(d.volume) || opened.has(d.volume))
				)
					throw new NeoError("INVALID", NOT_RAW_TOO);
			return await work();
		},
	);
}

/** The audit, then `withDisks` for the hard disks it names. */
async function defineChecked<T>(
	vm: VmDriver,
	locks: VolumeLocks,
	xml: string,
	define: () => Promise<T>,
): Promise<T> {
	// the bridges are the box's own (what it reports as capabilities), not a name box 1 gives
	auditXml(xml, (await vm.capabilities()).bridges);
	return await withDisks(vm, locks, hardDiskVolumes(xml), define);
}

/** A screenshot folder is gone within seconds; one this old was left by a session that ended between the answer and the copy. */
const STALE_SHOT_MS = 10 * 60_000;

/** Removes the `neo-shot-*` folders that sessions which ended in between left in the temporary folder (scratch of a job that broke). */
export async function sweepStaleShots(
	dir: string = tmpdir(),
	now: number = Date.now(),
): Promise<void> {
	for (const name of await readdir(dir).catch(() => [] as string[])) {
		if (!name.startsWith("neo-shot-")) continue;
		const path = join(dir, name);
		const info = await stat(path).catch(() => null);
		if (info?.isDirectory() && now - info.mtimeMs > STALE_SHOT_MS)
			await rm(path, { recursive: true, force: true }).catch(() => {});
	}
}

function notNas(pool: string): void {
	if (isNasPool(pool)) throw new NeoError("UNAVAILABLE", NAS_TEXT);
}

/** How long a stream from box 1 may stay without a byte before the agent gives it up (and lets go of the volume's lock). */
export const STREAM_IDLE_MS = 60_000;

const IDLE_TEXT =
	"No data came from the other box for a while; the write was given up";

/**
 * Exactly `bytes` bytes of `input`, then the end; a stream that ends sooner, or stays without a byte for `idleMs` (a box 1 that went
 * away without closing the connection), is an error. Never ends or destroys `input` itself.
 */
async function* take(
	input: Readable,
	bytes: number,
	idleMs: number,
): AsyncGenerator<Buffer> {
	let left = bytes;
	const it = input[Symbol.asyncIterator]();
	while (left > 0) {
		let timer: NodeJS.Timeout | undefined;
		const idle = new Promise<never>((_, reject) => {
			timer = setTimeout(
				() => reject(new NeoError("UNAVAILABLE", IDLE_TEXT)),
				idleMs,
			);
		});
		const next = await Promise.race([it.next(), idle]).finally(() =>
			clearTimeout(timer),
		);
		if (next.done)
			throw new NeoError(
				"UNAVAILABLE",
				"The connection ended before all the data had come",
			);
		let chunk = next.value as Buffer;
		if (chunk.length > left) chunk = chunk.subarray(0, left);
		left -= chunk.length;
		yield chunk;
	}
}

/** Runs a write and tells box 1 how it went, on the line after the bytes. */
async function answerWrite(
	output: NodeJS.WritableStream,
	work: () => Promise<void>,
): Promise<void> {
	let done: VmWriteDone;
	try {
		await work();
		done = { done: true };
	} catch (error) {
		done = { failed: errorOf(error) };
	}
	output.write(`${JSON.stringify(done)}\n`);
}

/** The agent's events: what the driver's `watch` tells, pushed on the control session. */
export function vmEvents(vm: VmDriver | undefined): {
	subscribe(push: (topic: string, data: unknown) => void): () => void;
} | null {
	if (!vm) return null;
	return {
		subscribe: (push) =>
			vm.watch((event: VmEvent) => push(VM_EVENT_TOPIC, event)),
	};
}

export function createVmHandlers(
	vm: VmDriver | undefined,
	locks: VolumeLocks = defaultLocks(),
	{ streamIdleMs = STREAM_IDLE_MS }: { streamIdleMs?: number } = {},
): AgentHandlers<typeof VM_OPS> {
	const driver = (): VmDriver => {
		if (!vm) throw new NeoError("UNAVAILABLE", NO_VM);
		return vm;
	};
	/**
	 * Runs `work` for a machine with its disks locked and looked at as its definition opens them (`withDisks`): a start, where libvirt
	 * opens the disks, and every operation that opens them again or decides by them (snapshots, a copy, a stopped machine's resize).
	 * While it runs, nothing starts the machine through the agent, so no guest writes a disk between the look and the use.
	 */
	const opening = async <T>(
		name: string,
		work: () => Promise<T>,
	): Promise<T> => {
		const vm = driver();
		return await withDisks(
			vm,
			locks,
			hardDiskVolumes(await vm.dumpXml(name)),
			work,
		);
	};
	/**
	 * The same for a volume that is copied, converted or resized with the format box 1 says it has (FORMATS). One that a machine
	 * which is not stopped holds is not: its guest may be writing it between the look and the use. A stopped machine is not started
	 * through the agent meanwhile (its start waits for the lock), and a raw disk of one is never taken as qcow2 (`rawDisks`).
	 */
	const volumeOpening = async <T>(
		pool: PoolName,
		name: string,
		format: "qcow2" | "raw",
		work: () => Promise<T>,
		/** Volumes the work makes or fills (nobody else writes them meanwhile). */
		alsoKeys: string[] = [],
	): Promise<T> =>
		await locks.hold([volumeKey(pool, name), ...alsoKeys], async (more) => {
			const vm = driver();
			const uses = pool === "neo-vms" ? await diskUses(vm) : null;
			if (uses?.live.has(name)) throw new NeoError("CONFLICT", LIVE_TEXT);
			await assertVolumeSelfContained(vm, pool, name, format, {
				rawDisks: uses?.raw,
				enter: (link) => more([volumeKey(link.pool, link.name)]),
			});
			return await work();
		});
	const progressOf = (ctx: AgentContext) => (percent: number) =>
		ctx.progress({ percent });

	return {
		"vm.capabilities": async () => await driver().capabilities(),
		"vm.list": async () => await driver().list(),
		"vm.get": async ({ name }) => await driver().get(name),
		"vm.power": async ({ name, action }) => {
			// a start is where libvirt opens the disks (and, for an overlay, its chain): look again right before
			if (action === "start")
				await opening(name, () => driver().power(name, action));
			else await driver().power(name, action);
			return null;
		},
		"vm.define": async ({ spec }) => {
			for (const cd of spec.cdroms) if (cd.image) notNas(cd.image.pool);
			const vm = driver();
			await withDisks(
				vm,
				locks,
				spec.disks.map((d) => ({ volume: d.volume, format: d.format })),
				() => vm.define(spec as DomainSpec),
			);
			return null;
		},
		"vm.delete": async ({ name, deleteDisks }) => {
			await driver().deleteMachine(name, { deleteDisks });
			return null;
		},
		"vm.dumpxml": async ({ name }) => ({ xml: await driver().dumpXml(name) }),
		"vm.definexml": async ({ xml, mode }) => {
			const vm = driver();
			return await defineChecked(vm, locks, xml, () => vm.defineXml(xml, mode));
		},
		"vm.nvram.materialize": async ({ name }) => {
			await driver().materializeNvram(name);
			return null;
		},
		"vm.title": async ({ name, title }) => {
			await driver().setTitle(name, title);
			return null;
		},
		"vm.retire": async ({ name }) => await driver().retire(name),
		"vm.pools": async ({ refresh }) =>
			(
				await driver().pools(refresh === undefined ? undefined : { refresh })
			).filter((p) => !isNasPool(p.name)),
		"vm.volumes": async ({ pool, refresh }) => {
			notNas(pool);
			return await driver().volumes(
				pool,
				refresh === undefined ? undefined : { refresh },
			);
		},
		"vm.volume.create": async ({ pool, name, capacityBytes, format }) => {
			notNas(pool);
			await locks.hold([volumeKey(pool, name)], () =>
				driver().createVolume(pool, name, capacityBytes, format),
			);
			return null;
		},
		"vm.volume.delete": async ({ pool, name }) => {
			notNas(pool);
			await locks.hold([volumeKey(pool, name)], () =>
				driver().deleteVolume(pool, name),
			);
			return null;
		},
		"vm.volume.resize": async ({ pool, name, capacityBytes, format }) => {
			notNas(pool);
			await volumeOpening(pool, name, format, () =>
				driver().resizeVolume(pool, name, capacityBytes, format),
			);
			return null;
		},
		"vm.volume.clone": async ({ pool, from, to, format }) => {
			notNas(pool);
			await volumeOpening(
				pool,
				from,
				format,
				() => driver().cloneVolume(pool, from, to, format),
				[volumeKey(pool, to)],
			);
			return null;
		},
		"vm.volume.convert": async ({ from, to }) => {
			notNas(from.pool);
			notNas(to.pool);
			await volumeOpening(
				from.pool,
				from.volume,
				from.format,
				() => driver().convertVolume(from, to),
				[volumeKey(to.pool, to.volume)],
			);
			return null;
		},
		"vm.volume.read": async ({ pool, name }, ctx) => {
			notNas(pool);
			const read = await driver().readVolume(pool, name, {
				signal: ctx.signal,
			});
			const start: StreamStart = {
				result: { bytes: read.bytes },
				run: async (io) => {
					await pipeline(read.stream, io.output, {
						end: false,
						signal: io.signal,
					});
				},
			};
			return start;
		},
		"vm.volume.write": async ({ pool, name, bytes }) => {
			notNas(pool);
			const vol = driver();
			const start: StreamStart = {
				result: null,
				// What box 1 sends is data: it is written under the volume's lock, never into a volume a machine has (`safe-write.ts`).
				run: async (io) =>
					await answerWrite(io.output, () =>
						safeWriteVolume({
							vm: vol,
							locks,
							pool,
							name,
							bytes,
							input: take(io.input, bytes, streamIdleMs),
							signal: io.signal,
						}),
					),
			};
			return start;
		},
		"vm.backup.disk": async ({ name, target, id, quiesce, scratchDir }, ctx) =>
			await opening(name, () =>
				driver().backupDisk(name, target, {
					id,
					quiesce,
					scratchDir,
					onProgress: progressOf(ctx),
					// the copy point is fixed: box 1 reads the UEFI and TPM state now (it asks this box's helper)
					onBegun: async () => ctx.progress({ begun: true }),
					signal: ctx.signal,
				}),
			),
		"vm.hardware.update": async ({ name, patch }) =>
			await driver().updateHardware(name, patch),
		"vm.disk.expand": async ({ name, target, newBytes }) => {
			// a stopped machine's disk is resized as its definition says (raw as bytes, qcow2 after the look), and is not started meanwhile
			await opening(name, () => driver().expandDisk(name, target, newBytes));
			return null;
		},
		"vm.disk.add": async ({ name, sizeBytes, bus }) => ({
			target: await driver().addDisk(name, sizeBytes, bus),
		}),
		"vm.cdrom.set": async ({ name, target, image }) => {
			if (image) notNas(image.pool);
			await driver().setCdrom(name, target, image);
			return null;
		},
		"vm.safety.support": async ({ name }) => await driver().safetySupport(name),
		"vm.safety.snapshot": async ({ name, id }) =>
			await opening(name, () => driver().safetySnapshot(name, id)),
		"vm.safety.revert": async ({ name, id, savedXml }) => {
			const vm = driver();
			await defineChecked(vm, locks, savedXml, () =>
				vm.revertSafetySnapshot(name, id, savedXml),
			);
			return null;
		},
		"vm.safety.release": async ({ name, id }) => {
			await opening(name, () => driver().releaseSafetySnapshot(name, id));
			return null;
		},
		"vm.snapshots": async ({ name }) => await driver().snapshots(name),
		"vm.snapshot.create": async ({ name, snapshot, description, memory }) =>
			await opening(name, () =>
				driver().createSnapshot(name, { snapshot, description, memory }),
			),
		"vm.snapshot.revert": async ({ name, snapshot }) => {
			await opening(name, () => driver().revertSnapshot(name, snapshot));
			return null;
		},
		"vm.snapshot.delete": async ({ name, snapshot }) => {
			await opening(name, () => driver().deleteSnapshot(name, snapshot));
			return null;
		},
		"vm.stats": async () => await driver().stats(),
		"vm.address": async ({ name }) => await driver().addresses(name),
		"vm.agentinfo": async ({ name }) => await driver().agentInfo(name),
		"vm.console": async ({ name }, ctx) => {
			const path = await driver().consoleSocket(name);
			const socket = await new Promise<net.Socket>((resolve, reject) => {
				const s = net.connect(path);
				s.once("connect", () => resolve(s));
				s.once("error", () =>
					reject(
						new NeoError(
							"UNAVAILABLE",
							"The screen of the machine is not there",
						),
					),
				);
				ctx.signal.addEventListener("abort", () => s.destroy(), {
					once: true,
				});
			});
			const start: StreamStart = {
				result: null,
				run: (io) =>
					new Promise<void>((resolve) => {
						socket.pipe(io.output, { end: false });
						io.input.pipe(socket);
						socket.once("close", () => resolve());
						socket.on("error", () => socket.destroy());
						io.input.once("end", () => socket.end());
						io.input.once("close", () => socket.destroy());
						io.signal.addEventListener("abort", () => socket.destroy(), {
							once: true,
						});
					}),
			};
			return start;
		},
		"vm.screenshot": async ({ name }, ctx) => {
			await sweepStaleShots();
			const dir = await mkdtemp(join(tmpdir(), "neo-shot-"));
			const file = join(dir, "screen.png");
			try {
				await driver().screenshot(name, file, { signal: ctx.signal });
				const size = (await stat(file)).size;
				const start: StreamStart = {
					result: { bytes: size },
					run: async (io) => {
						try {
							await pipeline(createReadStream(file), io.output, {
								end: false,
								signal: io.signal,
							});
						} finally {
							await rm(dir, { recursive: true, force: true });
						}
					},
				};
				return start;
			} catch (error) {
				await rm(dir, { recursive: true, force: true });
				throw error;
			}
		},
		"vm.input": async ({ name, events }, ctx) => {
			await driver().input(name, events, { signal: ctx.signal });
			return null;
		},
		"vm.screensize": async ({ name }) => await driver().screenSize(name),
		"vm.guest.exec": async ({ name, request }, ctx) =>
			await driver().guestExec(name, request, { signal: ctx.signal }),
		"vm.guest.read": async ({ name, path, maxBytes }, ctx) => {
			const data = await driver().guestFileRead(name, path, maxBytes, {
				signal: ctx.signal,
			});
			const start: StreamStart = {
				result: { bytes: data.length },
				run: async (io) => {
					await new Promise<void>((resolve, reject) =>
						io.output.write(data, (error) =>
							error ? reject(error) : resolve(),
						),
					);
				},
			};
			return start;
		},
		"vm.guest.write": async ({ name, path, bytes, mode }, ctx) => {
			const vol = driver();
			const start: StreamStart = {
				result: null,
				run: async (io) =>
					await answerWrite(io.output, async () => {
						const parts: Buffer[] = [];
						for await (const chunk of take(io.input, bytes, streamIdleMs))
							parts.push(chunk);
						await vol.guestFileWrite(name, path, Buffer.concat(parts), mode, {
							signal: ctx.signal,
						});
					}),
			};
			return start;
		},
	};
}
