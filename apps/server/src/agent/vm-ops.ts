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
import { safeWriteVolume } from "./safe-write.js";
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

/**
 * The audit, and then a look at the header of every hard disk it names that the definition says is qcow2 (a disk that says `raw`
 * is opened as raw whatever its content is, and needs no look): a qcow2 image may name a backing file or a data file elsewhere on
 * this box, which libvirt (root) would open and QEMU hand to the guest. Snapshot overlays, whose base is in the pool, pass.
 * The volumes are locked from the look until the definition is made: a write of one of them (`safe-write.ts`) cannot come in
 * between, and cannot start afterwards because a machine has the disk then.
 */
async function defineChecked<T>(
	vm: VmDriver,
	locks: VolumeLocks,
	xml: string,
	define: () => Promise<T>,
): Promise<T> {
	// the bridges are the box's own (what it reports as capabilities), not a name box 1 gives
	auditXml(xml, (await vm.capabilities()).bridges);
	return await locks.hold(
		hardDiskVolumes(xml).map((d) => volumeKey("neo-vms", d.volume)),
		async () => {
			await assertDefinitionDisksSelfContained(vm, xml);
			return await define();
		},
	);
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

/** Exactly `bytes` bytes of `input`, then the end; a stream that ends sooner is an error. Never ends or destroys `input` itself. */
async function* take(input: Readable, bytes: number): AsyncGenerator<Buffer> {
	let left = bytes;
	const it = input[Symbol.asyncIterator]();
	while (left > 0) {
		const next = await it.next();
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
): AgentHandlers<typeof VM_OPS> {
	const driver = (): VmDriver => {
		if (!vm) throw new NeoError("UNAVAILABLE", NO_VM);
		return vm;
	};
	/**
	 * Runs `work` for a machine after a look at the header of each of its disks that its definition says is qcow2 (what libvirt would
	 * open for it). The volumes are written only through `safe-write.ts`, which keeps a bad header out of a pool altogether; this is the
	 * second line, for anything that got there some other way.
	 */
	const opening = async <T>(
		name: string,
		work: () => Promise<T>,
	): Promise<T> => {
		const vm = driver();
		await assertDefinitionDisksSelfContained(vm, await vm.dumpXml(name));
		return await work();
	};
	/** The same for a volume that is copied or resized (libvirt decides its format by what it looks like). */
	const volumeOpening = async <T>(
		pool: PoolName,
		name: string,
		work: () => Promise<T>,
		/** Volumes the work makes or fills (nobody else writes them meanwhile). */
		alsoKeys: string[] = [],
	): Promise<T> =>
		await locks.hold([volumeKey(pool, name), ...alsoKeys], async () => {
			try {
				await assertVolumeSelfContained(driver(), pool, name);
			} catch (error) {
				// A raw disk of a guest that wrote the start of a qcow2 image into it looks like one here: say so.
				if (error instanceof NeoError && error.code === "INVALID")
					throw new NeoError(
						"INVALID",
						`${error.message} (a raw disk in which the guest has written something that looks like a qcow2 header cannot be copied or resized by libvirt either; the machine itself is not affected)`.slice(
							0,
							500,
						),
					);
				throw error;
			}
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
			await locks.hold(
				spec.disks.map((d) => volumeKey(d.pool, d.volume)),
				async () => {
					for (const disk of spec.disks)
						await assertVolumeSelfContained(
							vm,
							disk.pool,
							disk.volume,
							disk.format,
						);
					await vm.define(spec as DomainSpec);
				},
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
			// a resize runs qemu-img on the file, which follows its header: look first
			await volumeOpening(pool, name, () =>
				driver().resizeVolume(pool, name, capacityBytes, format),
			);
			return null;
		},
		"vm.volume.clone": async ({ pool, from, to, format }) => {
			notNas(pool);
			// a copy of an image follows what its header names: look first
			await volumeOpening(
				pool,
				from,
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
				// What box 1 sends is looked at before any byte of it reaches the volume (see `safe-write.ts`).
				run: async (io) =>
					await answerWrite(io.output, () =>
						safeWriteVolume({
							vm: vol,
							locks,
							pool,
							name,
							bytes,
							input: take(io.input, bytes),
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
			// a resize of a stopped machine's disk runs qemu-img on the file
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
						for await (const chunk of take(io.input, bytes)) parts.push(chunk);
						await vol.guestFileWrite(name, path, Buffer.concat(parts), mode, {
							signal: ctx.signal,
						});
					}),
			};
			return start;
		},
	};
}
