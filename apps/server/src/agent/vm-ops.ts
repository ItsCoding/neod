import { createReadStream } from "node:fs";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
	assertDefinitionDisksSelfContained,
	assertVolumeSelfContained,
	auditAgentDomain,
	type DomainSpec,
	type VmDriver,
	type VmEvent,
} from "@neo/host";
import {
	type AgentError,
	isNasPool,
	NeoError,
	VM_EVENT_TOPIC,
	type VM_OPS,
	type VmWriteDone,
} from "@neo/shared";
import type { AgentContext, AgentHandlers, StreamStart } from "./session.js";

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
 * The audit, and then a look at the header of every hard disk it names: a qcow2 image from box 1 may name a backing file or a data
 * file elsewhere on this box, which libvirt (root) would open and QEMU hand to the guest. Snapshot overlays, whose base is in
 * the pool, pass.
 */
async function auditDefinition(vm: VmDriver, xml: string): Promise<void> {
	// the bridges are the box's own (what it reports as capabilities), not a name box 1 gives
	auditXml(xml, (await vm.capabilities()).bridges);
	await assertDefinitionDisksSelfContained(vm, xml);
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
): AgentHandlers<typeof VM_OPS> {
	const driver = (): VmDriver => {
		if (!vm) throw new NeoError("UNAVAILABLE", NO_VM);
		return vm;
	};
	const progressOf = (ctx: AgentContext) => (percent: number) =>
		ctx.progress({ percent });

	return {
		"vm.capabilities": async () => await driver().capabilities(),
		"vm.list": async () => await driver().list(),
		"vm.get": async ({ name }) => await driver().get(name),
		"vm.power": async ({ name, action }) => {
			await driver().power(name, action);
			return null;
		},
		"vm.define": async ({ spec }) => {
			for (const cd of spec.cdroms) if (cd.image) notNas(cd.image.pool);
			const vm = driver();
			for (const disk of spec.disks)
				await assertVolumeSelfContained(vm, disk.pool, disk.volume);
			await vm.define(spec as DomainSpec);
			return null;
		},
		"vm.delete": async ({ name, deleteDisks }) => {
			await driver().deleteMachine(name, { deleteDisks });
			return null;
		},
		"vm.dumpxml": async ({ name }) => ({ xml: await driver().dumpXml(name) }),
		"vm.definexml": async ({ xml, mode }) => {
			const vm = driver();
			await auditDefinition(vm, xml);
			return await vm.defineXml(xml, mode);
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
			await driver().createVolume(pool, name, capacityBytes, format);
			return null;
		},
		"vm.volume.delete": async ({ pool, name }) => {
			notNas(pool);
			await driver().deleteVolume(pool, name);
			return null;
		},
		"vm.volume.resize": async ({ pool, name, capacityBytes }) => {
			notNas(pool);
			await driver().resizeVolume(pool, name, capacityBytes);
			return null;
		},
		"vm.volume.clone": async ({ pool, from, to }) => {
			notNas(pool);
			const vm = driver();
			// a copy of an image follows what its header names: look first
			await assertVolumeSelfContained(vm, pool, from);
			await vm.cloneVolume(pool, from, to);
			return null;
		},
		"vm.volume.convert": async ({ from, to }) => {
			notNas(from.pool);
			notNas(to.pool);
			const vm = driver();
			await assertVolumeSelfContained(vm, from.pool, from.volume);
			await vm.convertVolume(from, to);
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
				run: async (io) =>
					await answerWrite(io.output, async () => {
						await vol.writeVolume(
							pool,
							name,
							bytes,
							Readable.from(take(io.input, bytes)),
							{ signal: io.signal },
						);
						// What box 1 wrote must not name other files of this box; a volume that does is removed again.
						try {
							await assertVolumeSelfContained(vol, pool, name);
						} catch (error) {
							await vol.deleteVolume(pool, name).catch(() => {});
							throw error;
						}
					}),
			};
			return start;
		},
		"vm.backup.disk": async ({ name, target, id, quiesce, scratchDir }, ctx) =>
			await driver().backupDisk(name, target, {
				id,
				quiesce,
				scratchDir,
				onProgress: progressOf(ctx),
				// the copy point is fixed: box 1 reads the UEFI and TPM state now (it asks this box's helper)
				onBegun: async () => ctx.progress({ begun: true }),
				signal: ctx.signal,
			}),
		"vm.hardware.update": async ({ name, patch }) =>
			await driver().updateHardware(name, patch),
		"vm.disk.expand": async ({ name, target, newBytes }) => {
			await driver().expandDisk(name, target, newBytes);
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
			await driver().safetySnapshot(name, id),
		"vm.safety.revert": async ({ name, id, savedXml }) => {
			const vm = driver();
			await auditDefinition(vm, savedXml);
			await vm.revertSafetySnapshot(name, id, savedXml);
			return null;
		},
		"vm.safety.release": async ({ name, id }) => {
			await driver().releaseSafetySnapshot(name, id);
			return null;
		},
		"vm.snapshots": async ({ name }) => await driver().snapshots(name),
		"vm.snapshot.create": async ({ name, snapshot, description, memory }) =>
			await driver().createSnapshot(name, { snapshot, description, memory }),
		"vm.snapshot.revert": async ({ name, snapshot }) => {
			await driver().revertSnapshot(name, snapshot);
			return null;
		},
		"vm.snapshot.delete": async ({ name, snapshot }) => {
			await driver().deleteSnapshot(name, snapshot);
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
