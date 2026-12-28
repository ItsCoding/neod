import type { Machine } from "@neo/shared";

// Which machines neod starts when a data disk is there again. Only the ones that are off because the disk was not there, and only
// where that is certain: a machine the owner turned off stays off.

/** A machine with a disk on a data disk, as one look finds it. */
export interface OnDataDisk
	extends Pick<Machine, "id" | "name" | "state" | "autostart" | "offReason"> {
	/** Every data disk it lies on is connected now. */
	ready: boolean;
}

/**
 * The rule. Off without its disk is a machine that is set to start with the host and that nobody turned off: libvirt itself says that
 * its start failed or that it crashed. `before` is how it was at the look before this one (undefined: neod had not looked yet). A
 * failed start counts unless it was off before the disk went away, a crash only when neod saw it run before. A machine that was shut
 * down or switched off, and one libvirt gives no reason for, never counts.
 */
export function offForLackOfDisk(
	machine: OnDataDisk,
	before: "on" | "off" | undefined,
): boolean {
	if (machine.ready || !machine.autostart || machine.state !== "stopped")
		return false;
	if (machine.offReason === "failed") return before !== "off";
	return machine.offReason === "crashed" && before === "on";
}

/** Follows the machines on data disks from look to look. What it knows goes with the process: after that nothing is certain. */
export class DiskReturn {
	private readonly before = new Map<string, "on" | "off">();
	/** Off because their disk is not there. */
	private readonly waiting = new Set<string>();

	/** Takes one look; answers with the machines to start now. One is named at each look until it runs or `started` is told. */
	look(machines: OnDataDisk[]): OnDataDisk[] {
		const now = new Set(machines.map((m) => m.id));
		for (const id of [...this.before.keys()]) if (!now.has(id)) this.forget(id);
		return machines.filter((machine) => {
			const { id } = machine;
			if (offForLackOfDisk(machine, this.before.get(id))) this.waiting.add(id);
			// somebody started it, turned it off or took it out of the start with the host in the meantime
			else if (
				machine.state !== "stopped" ||
				!machine.autostart ||
				!machine.offReason
			)
				this.waiting.delete(id);
			this.before.set(id, machine.state === "stopped" ? "off" : "on");
			return machine.ready && this.waiting.has(id);
		});
	}

	/** It was tried: neod does not try again. */
	started(id: string): void {
		this.waiting.delete(id);
	}

	private forget(id: string): void {
		this.before.delete(id);
		this.waiting.delete(id);
	}
}
