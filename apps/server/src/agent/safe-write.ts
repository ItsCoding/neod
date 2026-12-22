import { Readable } from "node:stream";
import { chainOf, hardDiskVolumes, type VmDriver } from "@neo/host";
import { NeoError, type PoolName } from "@neo/shared";
import { type VolumeLocks, volumeKey } from "./volume-locks.js";

// What box 1 sends as a volume is not trusted (box 1 may have been taken over), and neither is what a guest writes into its raw disk.
// The bytes are not looked at here: nothing on this box takes a volume's format from its content (see "FORMATS" in vm-ops.ts), so
// what lands in a volume is data until something opens it with a format, and a volume that is opened as qcow2 is looked at right
// then, under its lock. A write keeps two things:
//   1. the volume is locked (across all agent processes of the box) for the whole write, so a look and the open that follows it are
//      never split by a write;
//   2. a volume that a machine has (a disk, or a base of its qcow2 chain) is not written: its disks were looked at when it was defined
//      and are looked at again when the agent starts it, but libvirtd also starts machines at boot without asking the agent.

export const USED_TEXT =
	"A machine uses this disk; a disk is not written while a machine has it";

/** How the machines of this box use the volumes of the machines' pool. */
export interface DiskUses {
	/** Every volume a machine holds: each disk and the bases below its qcow2 disks. */
	all: Set<string>;
	/** Disks a definition opens as raw: their guests write them. */
	raw: Set<string>;
	/** Volumes a definition opens as qcow2 (a qcow2 disk, or a base its overlay says is qcow2). */
	qcow2: Set<string>;
	/** Volumes a machine that is not stopped holds: its guest may be writing them right now. */
	live: Set<string>;
}

/** What the machines of this box hold, from every definition (stopped machines included). */
export async function diskUses(
	vm: Pick<VmDriver, "list" | "dumpXml" | "readVolume">,
): Promise<DiskUses> {
	const uses: DiskUses = {
		all: new Set(),
		raw: new Set(),
		qcow2: new Set(),
		live: new Set(),
	};
	for (const machine of await vm.list()) {
		let xml: string;
		try {
			xml = await vm.dumpXml(machine.name);
		} catch (error) {
			// gone since the list was made
			if (error instanceof NeoError && error.code === "NOT_FOUND") continue;
			throw error;
		}
		for (const { volume, format } of hardDiskVolumes(xml)) {
			if (format !== "qcow2") uses.raw.add(volume);
			for (const link of await chainOf(vm, volume, format)) {
				uses.all.add(link.name);
				if (link.qcow2) uses.qcow2.add(link.name);
				if (machine.state !== "stopped") uses.live.add(link.name);
			}
		}
	}
	return uses;
}

/** The volumes of the machines' pool that a machine of this box holds. */
export async function volumesInUse(
	vm: Pick<VmDriver, "list" | "dumpXml" | "readVolume">,
): Promise<Set<string>> {
	return (await diskUses(vm)).all;
}

export interface SafeWrite {
	vm: VmDriver;
	locks: VolumeLocks;
	pool: PoolName;
	name: string;
	bytes: number;
	/** Exactly `bytes` bytes (a stream that ends sooner throws). */
	input: AsyncGenerator<Buffer>;
	signal: AbortSignal;
}

/** Writes a volume as the rules above want it. */
export async function safeWriteVolume(w: SafeWrite): Promise<void> {
	const { vm, pool, name, bytes, signal } = w;
	await w.locks.hold([volumeKey(pool, name)], async () => {
		if (pool === "neo-vms" && (await volumesInUse(vm)).has(name))
			throw new NeoError("CONFLICT", USED_TEXT);
		signal.throwIfAborted();
		await vm.writeVolume(pool, name, bytes, Readable.from(w.input), {
			signal,
		});
	});
}
