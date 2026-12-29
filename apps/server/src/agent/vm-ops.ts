import { createReadStream } from "node:fs";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
	assertDefinitionDisksSelfContained,
	assertReadable,
	assertVolumeSelfContained,
	auditAgentDomain,
	type DiskUse,
	type DomainSpec,
	firmwareHoldersOf,
	hardDiskVolumes,
	holdersIn,
	holdingsOf,
	machineFiles,
	parseDomainXml,
	type VmDriver,
	type VmEvent,
	type VolumeClaim,
} from "@neo/host";
import {
	AGENT_HELPER_OPS,
	type AgentError,
	FIRMWARE_MAX_BYTES,
	FirmwareReadResult,
	isNasPool,
	NeoError,
	type PoolName,
	VM_EVENT_TOPIC,
	type VM_OPS,
	type VmWriteDone,
} from "@neo/shared";
import { createLayers, type LayerOpsDeps } from "./layer-ops.js";
import type { AgentHelper } from "./ops.js";
import {
	type AgentVm,
	assertNotHeld,
	heldError,
	safeWriteVolume,
} from "./safe-write.js";
import type { AgentContext, AgentHandlers, StreamStart } from "./session.js";
import {
	defaultLocks,
	type MoreLocks,
	type VolumeLocks,
	volumeKey,
} from "./volume-locks.js";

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
// for an operation on a free volume, what box 1 says it is, and every tool is told it or kept from deciding: QEMU opens a disk with
// the definition's `driver type`; libvirt's copy and conversion run `qemu-img` with `-f` and the declared format; libvirt's resize
// of a qcow2 volume runs `qemu-img resize` without `-f`, which is safe because the driver has just required libvirt's own probe to
// say qcow2 (`storage.ts`, `routeOf`) and the volume was looked at under its lock; a raw volume is resized as a file, never by
// qemu-img; a raw volume that libvirt takes for anything else is copied or grown as bytes. What is said to be raw is never looked at.
// What is said to be qcow2 is looked at right before it is opened, with the volume and the bases of its chain locked (`withDisks`,
// `image-guard.ts`): a qcow2 image that names only volumes of the pool, none of them a raw disk of a machine (whose guest would write
// that header). qcow2 exists only in the machines' pool: the image library holds raw images (`qcow2Here`).
//
// HOLDINGS (the promise in one place; the list of definitions is in @neo/host `libvirt/holdings.ts`). A machine holds every volume
// that any definition libvirt keeps for it names (persistent, live, managed save, each snapshot's definitions, overlays and memory
// file), with the bases of its qcow2 chains. Four rules, and every operation goes through one of the functions below:
//   1. nothing a machine holds is written, created over or removed by box 1 (`assertNotHeld` in `safe-write.ts`);
//   2. an operation that opens a machine's disks (a start, a revert, a snapshot, a backup, an expand) looks at the disks of ALL its
//      kept definitions first, under their locks (`opening`); a definition that is defined is audited and looked at (`defineChecked`);
//   3. an operation that makes a volume for a machine (a new disk, a snapshot's overlays and memory file, a safety overlay, a backup's
//      scratch file) locks it before it exists and until a definition names it: the driver tells its name to `claim`;
//   4. a machine on the working layer of a backup, or one a unit holds a layer for, is not redefined, made bigger, snapshotted or
//      taken back to a snapshot, and not removed while a unit holds it (`layer-ops.ts`).

const LIVE_TEXT = "A machine that is not stopped uses this disk; stop it first";

const NOT_RAW_TOO =
	"That disk is opened as qcow2 by a machine (or a chain of one); it cannot also be a raw disk, whose guest would write its header";

const QCOW2_ONLY_VMS =
	"Only the machines' storage pool holds qcow2 images; the image library holds raw images";

/** The image library holds raw images only: a qcow2 there could chain to a disk of a machine, and nothing on box 1 needs one. */
function qcow2Here(pool: PoolName, format: "qcow2" | "raw"): void {
	if (format === "qcow2" && pool !== "neo-vms")
		throw new NeoError("INVALID", QCOW2_ONLY_VMS);
}

/** Locks the volumes a driver method is about to make for a machine (rule 3), until the operation that runs it ends. */
const claimWith =
	(more: MoreLocks): VolumeClaim =>
	async (volumes) =>
		await more(volumes.map((v) => volumeKey("neo-vms", v)));

/**
 * Runs `work` with the volumes of `disks` locked, after the look of `assertDefinitionDisksSelfContained` at every disk opened as qcow2
 * (the bases of its chain are locked as the look finds them), and a check that no volume is both a raw disk of a machine and opened
 * as qcow2 by one (this definition or any kept definition of any machine). A write of one of them (`safe-write.ts`) cannot come in
 * between, and cannot start afterwards because a machine holds the disk then. `work` gets the claim of rule 3.
 */
async function withDisks<T>(
	vm: AgentVm,
	locks: VolumeLocks,
	disks: readonly DiskUse[],
	work: (claim: VolumeClaim) => Promise<T>,
	/**
	 * The machine the operation is about (it opens that machine's own disks): only a machine that cannot be read refuses it. A define
	 * names no existing machine and may use a volume that any machine holds, so there any unreadable machine refuses (`assertReadable`).
	 */
	scope?: { machine: string },
): Promise<T> {
	return await locks.hold(
		disks.map((d) => volumeKey("neo-vms", d.volume)),
		async (more) => {
			const uses = await holdingsOf(vm);
			assertReadable(uses, scope);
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
			return await work(claimWith(more));
		},
	);
}

/**
 * Runs `work` for a machine with its disks locked and looked at as its definitions open them (`withDisks`, HOLDINGS rule 2): the
 * disks of every definition libvirt keeps for it (persistent, live, managed save, every snapshot), because a start may restore a
 * managed save and a revert brings back a snapshot's definition. Used by a start, where libvirt opens the disks, every operation
 * that opens them again or decides by them (snapshots, backups, a stopped machine's resize), and by the unit that makes and merges a
 * backup's layer (`jobs/kinds/vm-layer.ts`). While it runs, nothing starts the machine through the agent, so no guest writes a disk
 * between the look and the use.
 */
export async function openMachine<T>(
	vm: AgentVm,
	locks: VolumeLocks,
	name: string,
	work: (claim: VolumeClaim) => Promise<T>,
): Promise<T> {
	return await withDisks(
		vm,
		locks,
		machineFiles(await vm.definitions(name)).disks,
		work,
		{ machine: name },
	);
}

/** The audit, then `withDisks` for the hard disks it names. */
async function defineChecked<T>(
	vm: AgentVm,
	locks: VolumeLocks,
	xml: string,
	define: () => Promise<T>,
): Promise<T> {
	// the bridges are the box's own (what it reports as capabilities), not a name box 1 gives
	auditXml(xml, (await vm.capabilities()).bridges);
	return await withDisks(vm, locks, hardDiskVolumes(xml), define);
}

/** The machine a definition names, or null for text that is none. */
function nameIn(xml: string): string | null {
	try {
		return parseDomainXml(xml).name || null;
	} catch {
		return null;
	}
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
	work: () => Promise<unknown>,
): Promise<void> {
	let done: VmWriteDone;
	try {
		// (a firmware write may answer that it set older files aside: box 1 says so in its log)
		const kept = ((await work()) as { kept?: unknown } | null | undefined)
			?.kept;
		done = { done: true, ...(typeof kept === "string" ? { kept } : {}) };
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

/** The first four bytes of a qcow2 image. */
const QCOW2_MAGIC = Buffer.from([0x51, 0x46, 0x49, 0xfb]);

export function createVmHandlers(
	vm: AgentVm | undefined,
	locks: VolumeLocks = defaultLocks(),
	{
		streamIdleMs = STREAM_IDLE_MS,
		helper,
		helperAllow = AGENT_HELPER_OPS,
		layers,
	}: {
		streamIdleMs?: number;
		/** neo-helper of this box, for the UEFI variables and TPM state (only the two firmware operations are asked of it here). */
		helper?: AgentHelper;
		helperAllow?: readonly string[];
		/** The units that hold backup layers (`layer-ops.ts`); without them direct backups are not offered. */
		layers?: LayerOpsDeps;
	} = {},
): AgentHandlers<typeof VM_OPS> {
	const firmwareHelper = (): AgentHelper => {
		if (
			!helper ||
			!helperAllow.includes("vm.firmware.read") ||
			!helperAllow.includes("vm.firmware.write")
		)
			throw new NeoError("UNAVAILABLE", "neo-helper is not available");
		return helper;
	};
	const driver = (): AgentVm => {
		if (!vm) throw new NeoError("UNAVAILABLE", NO_VM);
		return vm;
	};
	const opening = async <T>(
		name: string,
		work: (claim: VolumeClaim) => Promise<T>,
	): Promise<T> => await openMachine(driver(), locks, name, work);
	// HOLDINGS rule 4: a machine on a backup's layer is not redefined, made bigger, snapshotted or taken back to a snapshot. (A retire
	// the driver refuses itself; a removal is its to judge while no unit holds a layer.)
	const layered = createLayers(vm, locks, layers);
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
		/** The volume the work makes (a copy, a conversion): locked meanwhile, and never one a machine holds (HOLDINGS rule 1). */
		into?: { pool: PoolName; name: string },
	): Promise<T> =>
		await locks.hold(
			[
				volumeKey(pool, name),
				...(into ? [volumeKey(into.pool, into.name)] : []),
			],
			async (more) => {
				const vm = driver();
				// outside the machines' pool nothing is qcow2 (`qcow2Here`), so nothing there is opened by its header
				qcow2Here(pool, format);
				const uses =
					pool === "neo-vms" || into?.pool === "neo-vms"
						? await holdingsOf(vm)
						: null;
				if (uses) assertReadable(uses);
				if (into?.pool === "neo-vms" && uses?.vms.has(into.name))
					throw heldError(uses.vms.get(into.name) ?? []);
				if (pool === "neo-vms" && uses?.live.has(name))
					throw new NeoError("CONFLICT", LIVE_TEXT);
				await assertVolumeSelfContained(vm, pool, name, format, {
					rawDisks: uses?.raw,
					enter: (link) => more([volumeKey(link.pool, link.name)]),
				});
				return await work();
			},
		);
	const progressOf = (ctx: AgentContext) => (percent: number) =>
		ctx.progress({ percent });

	return {
		...layered.handlers,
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
		"vm.delete": async ({ name, deleteDisks, onlyOff }) => {
			// a machine that cannot be read is still removed: that is the way out of one (`assertReadable`)
			await layered.changing(
				name,
				() =>
					driver().deleteMachine(name, {
						deleteDisks,
						...(onlyOff ? { onlyOff } : {}),
					}),
				{ removal: true },
			);
			return null;
		},
		"vm.dumpxml": async ({ name }) => ({ xml: await driver().dumpXml(name) }),
		"vm.definexml": async ({ xml, mode }) => {
			const vm = driver();
			const define = () =>
				defineChecked(vm, locks, xml, () => vm.defineXml(xml, mode));
			// (text that cannot be read names no machine: the audit refuses it)
			const replaced = mode === "replace" ? nameIn(xml) : null;
			return replaced
				? await layered.changing(replaced, define)
				: await define();
		},
		"vm.nvram.materialize": async ({ name }) => {
			await layered.changing(name, () => driver().materializeNvram(name));
			return null;
		},
		// The text that is defined is the box's own (box 1 sends none), so its disks need no second look.
		"vm.freedmemory": async ({ name }) =>
			await layered.changing(name, () => driver().returnFreedMemory(name)),
		"vm.title": async ({ name, title }) => {
			await driver().setTitle(name, title);
			return null;
		},
		// Taken out of libvirt under the same claim as a start: nothing starts the machine through this agent between the check that it
		// is stopped and the undefine (M-4; the driver closes the rest, a start from outside, by looking again after the undefine).
		"vm.retire": async ({ name }) =>
			await opening(name, () => driver().retire(name)),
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
		"vm.volume.create": async ({
			pool,
			name,
			capacityBytes,
			format,
			sparse,
		}) => {
			notNas(pool);
			qcow2Here(pool, format);
			await locks.hold([volumeKey(pool, name)], async () => {
				// a name a definition holds but that is missing (a base, a snapshot's file) is not box 1's to fill
				await assertNotHeld(driver(), pool, name);
				await driver().createVolume(
					pool,
					name,
					capacityBytes,
					format,
					sparse ? { sparse: true } : undefined,
				);
			});
			return null;
		},
		"vm.volume.delete": async ({ pool, name }) => {
			notNas(pool);
			await locks.hold([volumeKey(pool, name)], async () => {
				await assertNotHeld(driver(), pool, name);
				await driver().deleteVolume(pool, name);
			});
			return null;
		},
		"vm.volume.holders": async ({ pool, name }) => {
			notNas(pool);
			return {
				machines: holdersIn(await holdingsOf(driver()), pool, name),
			};
		},
		"vm.firmware.holders": async (who) => ({
			machines: await firmwareHoldersOf(driver(), who),
		}),
		"vm.pool.flush": async ({ pool, waitMs }) => {
			await driver().flushPool(pool, { waitMs });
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
				{ pool, name: to },
			);
			return null;
		},
		"vm.volume.convert": async ({ from, to }) => {
			notNas(from.pool);
			notNas(to.pool);
			qcow2Here(to.pool, to.format);
			await volumeOpening(
				from.pool,
				from.volume,
				from.format,
				() => driver().convertVolume(from, to),
				{ pool: to.pool, name: to.volume },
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
		"vm.volume.write": async ({ pool, name, bytes, offset }) => {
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
							...(offset !== undefined ? { offset } : {}),
							input: take(io.input, bytes, streamIdleMs),
							signal: io.signal,
						}),
					),
			};
			return start;
		},
		"vm.firmware.get": async ({ name, uuid }, ctx) => {
			const got = FirmwareReadResult.parse(
				await firmwareHelper().call(
					"vm.firmware.read",
					{ name, uuid },
					{ signal: ctx.signal },
				),
			);
			const parts: Buffer[] = [];
			const nvram =
				got.nvram === null ? null : Buffer.from(got.nvram, "base64");
			if (nvram) parts.push(nvram);
			const tpm = got.tpm?.map((f) => ({
				name: f.name,
				data: Buffer.from(f.data, "base64"),
			}));
			for (const f of tpm ?? []) parts.push(f.data);
			if (parts.reduce((sum, p) => sum + p.length, 0) > FIRMWARE_MAX_BYTES)
				throw new NeoError(
					"INTERNAL",
					"The firmware state is larger than allowed",
				);
			const start: StreamStart = {
				result: {
					nvram: nvram ? nvram.length : null,
					tpm: tpm
						? tpm.map((f) => ({ name: f.name, bytes: f.data.length }))
						: null,
					skipped: got.skipped,
				},
				run: async (io) => {
					for (const part of parts)
						await new Promise<void>((resolve, reject) =>
							io.output.write(part, (error) =>
								error ? reject(error) : resolve(),
							),
						);
				},
			};
			return start;
		},
		"vm.firmware.put": async ({ name, uuid, nvram, tpm }, ctx) => {
			const helper = firmwareHelper();
			const sizes = [
				...(nvram === null ? [] : [nvram]),
				...(tpm ?? []).map((f) => f.bytes),
			];
			const total = sizes.reduce((sum, n) => sum + n, 0);
			if (total > FIRMWARE_MAX_BYTES)
				throw new NeoError(
					"INVALID",
					"The firmware state is larger than allowed",
				);
			const start: StreamStart = {
				result: null,
				run: async (io) =>
					await answerWrite(io.output, async () => {
						// Box 1 chooses the machine, but the state is staged for the machine of that name with that UUID only: a name that a
						// machine has with another UUID, or a UUID that another machine has, is not this restore's (review m-7).
						const machines = await driver().list();
						const named = machines.find((m) => m.name === name);
						const owner = machines.find((m) => m.id === uuid);
						if ((named && named.id !== uuid) || (owner && owner.name !== name))
							throw new NeoError(
								"CONFLICT",
								"A machine of that name or with that identity exists, and it is not the same machine",
							);
						const parts: Buffer[] = [];
						for await (const chunk of take(io.input, total, streamIdleMs))
							parts.push(chunk);
						const all = Buffer.concat(parts);
						let at = 0;
						const next = (n: number): string => {
							const slice = all.subarray(at, at + n).toString("base64");
							at += n;
							return slice;
						};
						// The UEFI variable store is a qcow2 image QEMU opens (and writes): one that names a backing file would make QEMU follow
						// it. Box 1 checks the header before it sends (restore); it is checked here as well, where the file is made (m-H).
						if (
							nvram !== null &&
							nvram >= 20 &&
							all.subarray(0, 4).equals(QCOW2_MAGIC)
						) {
							const backingOffset = all.readBigUInt64BE(8);
							if (backingOffset !== 0n)
								throw new NeoError(
									"INVALID",
									"The UEFI variable store names a backing file",
								);
						}
						const files = {
							...(nvram === null ? {} : { nvram: next(nvram) }),
							...(tpm === null
								? {}
								: {
										tpm: tpm.map((f) => ({
											name: f.name,
											data: next(f.bytes),
										})),
									}),
						};
						return await helper.call(
							"vm.firmware.write",
							{ name, uuid, step: "stage", ...files },
							{ signal: ctx.signal },
						);
					}),
			};
			return start;
		},
		"vm.backup.disk": async ({ name, target, id, quiesce, scratchDir }, ctx) =>
			await opening(name, (claim) =>
				driver().backupDisk(name, target, {
					id,
					quiesce,
					scratchDir,
					onProgress: progressOf(ctx),
					// the copy point is fixed: box 1 reads the UEFI and TPM state now (it asks this box's helper)
					onBegun: async () => ctx.progress({ begun: true }),
					signal: ctx.signal,
					claim,
				}),
			),
		"vm.hardware.update": async ({ name, patch }) =>
			await layered.changing(name, () => driver().updateHardware(name, patch)),
		"vm.disk.expand": async ({ name, target, newBytes }) => {
			// a stopped machine's disk is resized as its definition says (raw as bytes, qcow2 after the look), and is not started meanwhile
			await layered.changing(name, () =>
				opening(name, () => driver().expandDisk(name, target, newBytes)),
			);
			return null;
		},
		// HOLDINGS rule 3: the new volume is locked from before it exists until the machine has it (a hot-plug opens it at once)
		"vm.disk.add": async ({ name, sizeBytes, bus }) => ({
			target: await locks.hold([], (more) =>
				driver().addDisk(name, sizeBytes, bus, { claim: claimWith(more) }),
			),
		}),
		"vm.cdrom.set": async ({ name, target, image }) => {
			if (image) notNas(image.pool);
			await driver().setCdrom(name, target, image);
			return null;
		},
		"vm.safety.support": async ({ name }) => await driver().safetySupport(name),
		"vm.safety.snapshot": async ({ name, id }) =>
			await layered.changing(name, () =>
				opening(name, (claim) => driver().safetySnapshot(name, id, { claim })),
			),
		"vm.safety.revert": async ({ name, id, savedXml }) => {
			const vm = driver();
			await layered.changing(name, () =>
				defineChecked(vm, locks, savedXml, () =>
					vm.revertSafetySnapshot(name, id, savedXml),
				),
			);
			return null;
		},
		"vm.safety.release": async ({ name, id }) => {
			await opening(name, () => driver().releaseSafetySnapshot(name, id));
			return null;
		},
		"vm.snapshots": async ({ name }) => await driver().snapshots(name),
		"vm.snapshot.create": async ({ name, snapshot, description, memory }) =>
			await layered.changing(name, () =>
				opening(name, (claim) =>
					driver().createSnapshot(
						name,
						{ snapshot, description, memory },
						{ claim },
					),
				),
			),
		// the snapshot's own definition is one of the machine's kept definitions: `opening` looks at its disks too (C-1)
		"vm.snapshot.revert": async ({ name, snapshot }) => {
			await layered.changing(name, () =>
				opening(name, () => driver().revertSnapshot(name, snapshot)),
			);
			return null;
		},
		"vm.snapshot.delete": async ({ name, snapshot }) => {
			await layered.changing(name, () =>
				opening(name, () => driver().deleteSnapshot(name, snapshot)),
			);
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
