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

/** The pauses between two tries of a start that is refused: from one look to the next up to an hour. */
const PAUSE_MS = 30_000;
const MAX_PAUSE_MS = 3600_000;

interface Waiting {
	tries: number;
	/** Not asked for again before this. */
	due: number;
	/** The reasons that were said already. */
	told: Set<string>;
}

/** Follows the machines on data disks from look to look. What it knows goes with the process: after that nothing is certain. */
export class DiskReturn {
	private readonly before = new Map<string, "on" | "off">();
	/** Off because their disk is not there. */
	private readonly waiting = new Map<string, Waiting>();
	/** Left off by neod itself (a restore): its off is no lack of a disk until it ran again. */
	private readonly left = new Set<string>();

	/** Takes one look; answers with the machines to start now. One is named again until it runs or `started` is told. */
	look(machines: OnDataDisk[], at: number): OnDataDisk[] {
		const now = new Set(machines.map((m) => m.id));
		for (const id of [...this.before.keys()]) if (!now.has(id)) this.forget(id);
		return machines.filter((machine) => {
			const { id } = machine;
			if (machine.state !== "stopped") this.left.delete(id);
			const before = this.left.has(id) ? "off" : this.before.get(id);
			const known = this.waiting.get(id);
			// also when the disk went away once more: the pauses start over then
			if (known && !machine.ready) Object.assign(known, { tries: 0, due: 0 });
			if (!known && offForLackOfDisk(machine, before))
				this.waiting.set(id, { tries: 0, due: 0, told: new Set() });
			// somebody started it, turned it off or took it out of the start with the host in the meantime
			else if (
				machine.state !== "stopped" ||
				!machine.autostart ||
				!machine.offReason
			)
				this.waiting.delete(id);
			this.before.set(id, machine.state === "stopped" ? "off" : "on");
			const wait = this.waiting.get(id);
			return machine.ready && wait !== undefined && wait.due <= at;
		});
	}

	/** It could not be tried, and is asked for again after a pause that grows. True when this reason was not given before. */
	refused(id: string, why: string, at: number): boolean {
		const wait = this.waiting.get(id);
		if (!wait) return false;
		wait.due = at + Math.min(MAX_PAUSE_MS, PAUSE_MS * 2 ** wait.tries);
		wait.tries += 1;
		const news = !wait.told.has(why);
		wait.told.add(why);
		return news;
	}

	/** neod left it off on purpose. */
	leaveOff(id: string): void {
		this.waiting.delete(id);
		this.left.add(id);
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
