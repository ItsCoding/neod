import { Readable } from "node:stream";
import {
	assertReadable,
	type Holdings,
	holdingsOf,
	type VmDriver,
	type VmKeptDefinitions,
	type VmLayerFacts,
} from "@neo/host";
import { NeoError, type PoolName } from "@neo/shared";
import { type VolumeLocks, volumeKey } from "./volume-locks.js";

// What box 1 sends as a volume is not trusted (box 1 may have been taken over), and neither is what a guest writes into its raw disk.
// The bytes are not looked at here: nothing on this box takes a volume's format from its content (see "FORMATS" in vm-ops.ts), so
// what lands in a volume is data until something opens it with a format, and a volume that is opened as qcow2 is looked at right
// then, under its lock. A write keeps two things:
//   1. the volume is locked (across all agent processes of the box) for the whole write, so a look and the open that follows it are
//      never split by a write;
//   2. a volume that a machine holds (HOLDINGS in @neo/host: a disk of any definition libvirt keeps for it, snapshots and a managed
//      save included, a base below one of its qcow2 disks, a snapshot's memory file) is not written: its disks were looked at when it
//      was defined and are looked at again when the agent opens them, but libvirtd also starts machines at boot without asking the
//      agent.

export const USED_TEXT =
	"A machine uses this disk; a disk is not written while a machine has it";

/** The box's own VM driver, which also has the definitions libvirt keeps (the agent runs on the box). */
export type AgentVm = VmDriver & VmKeptDefinitions & VmLayerFacts;

export interface SafeWrite {
	vm: AgentVm;
	locks: VolumeLocks;
	pool: PoolName;
	name: string;
	bytes: number;
	/** Where in the volume's file the bytes land; the start when absent. */
	offset?: number;
	/** Exactly `bytes` bytes (a stream that ends sooner throws). */
	input: AsyncGenerator<Buffer>;
	signal: AbortSignal;
}

export const HELD_TEXT =
	"A machine holds this volume (a definition, a snapshot or a saved state of it names it); remove the machine or its snapshot first";

/**
 * HOLDINGS rule 1 in one place: a volume of the machines' pool that a machine holds is not written, created over or removed by box 1.
 * The caller holds the volume's lock. (The machine itself goes with `vm.delete`, its snapshots with theirs: those remove what they
 * hold inside the driver, not through here.)
 */
export async function assertNotHeld(
	vm: AgentVm,
	pool: PoolName,
	name: string,
	text = HELD_TEXT,
	/** The holdings the caller has read for this operation already (one read per operation, not one per question). */
	read?: Holdings,
): Promise<void> {
	if (pool !== "neo-vms") return;
	const h = read ?? (await holdingsOf(vm));
	// a volume is a thing any machine may hold: one that cannot be read refuses the change (see `assertReadable`)
	assertReadable(h, { volume: name });
	const holders = h.vms.get(name);
	if (holders) throw heldError(holders, text);
}

/** CONFLICT with the machines that hold the volume (the owner can tell which one to remove). */
export function heldError(holders: Iterable<string>, text = HELD_TEXT) {
	return new NeoError(
		"CONFLICT",
		`${text} (${[...holders].sort().join(", ")})`,
	);
}

/** Writes a volume as the rules above want it. */
export async function safeWriteVolume(w: SafeWrite): Promise<void> {
	const { vm, pool, name, bytes, signal } = w;
	await w.locks.hold([volumeKey(pool, name)], async () => {
		await assertNotHeld(vm, pool, name, USED_TEXT);
		signal.throwIfAborted();
		await vm.writeVolume(pool, name, bytes, Readable.from(w.input), {
			signal,
			...(w.offset !== undefined ? { offset: w.offset } : {}),
		});
	});
}
