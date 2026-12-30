import {
	freedMemoryReason,
	parseDomainXml,
	type VmDriver,
	vmOn,
} from "@neo/host";
import { DomainName, type Machine, NeoError } from "@neo/shared";
import type { BackupService } from "../backups/engine.js";
import type { JobService } from "../jobs/service.js";
import type { DiskMoves } from "./disk-move.js";
import type { OriginalStore } from "./originals.js";
import type { MachineService } from "./service.js";

// Memory a guest frees goes back to the host. New machines are made that way; the ones that were there before get it here: a line in
// their saved definition, which counts from their next full stop and start. neod restarts nothing for it.
//
// Nothing is noted about what was done: the definition itself says it. One that says nothing gets the setting, one that says "off" is
// the owner's choice. So a machine whose older definition comes back (a snapshot, a move that was taken back) gets it again.

/** The jobs and recoveries of the start take their machines again before the first look. */
const FIRST_MS = 90_000;
const EVERY_MS = 15 * 60_000;

/** One that was left is asked about again after this: libvirt, QEMU or the network of its host may be others by then. */
const AGAIN_MS = 24 * 3600_000;

const LINE =
	"Memory this machine frees goes back to the host from its next full stop and start on, if its system reports it";
/** The setting does no harm there, and counts by itself once a driver knows it. */
const LINE_WINDOWS =
	"The setting for freed memory is there from the next full stop and start on; the Windows driver does not report freed memory yet, so nothing changes";

const TWINS =
	"another computer has a machine with the same name or UUID, so neod changes neither";

export interface FreedMemoryDeps {
	driver: VmDriver;
	machines: Pick<MachineService, "aside" | "record" | "freedMemory">;
	/** Whether something has the machine that `machines` does not know as busy: a job, a move or a restore that is not over. */
	holds(machine: Pick<Machine, "id" | "name">): boolean;
	clock: () => number;
	/** A line for neod's own log. */
	log(line: string): void;
	onError(what: string, error: unknown): void;
}

/** What has a machine without `machines` knowing it as busy: a job, and a move or restore that is not over (also without its job). */
export function heldElsewhere(o: {
	originals: Pick<OriginalStore, "get" | "isActing">;
	jobs: Pick<JobService, "list">;
	backups?: Pick<BackupService, "hasOpenFirmware">;
	diskMoves?: Pick<DiskMoves, "unsettled">;
}): FreedMemoryDeps["holds"] {
	return ({ id, name }) => {
		const move = o.originals.get(id);
		return (
			(move !== null && move.state !== "kept") ||
			o.originals.isActing(id) ||
			(o.backups?.hasOpenFirmware(id) ?? false) ||
			(o.diskMoves?.unsettled(name) ?? false) ||
			o.jobs.list({ active: true }).some(
				(job) =>
					job.target === name ||
					// (the job of one disk names the machine and the disk)
					job.target?.startsWith(`${name} `) ||
					// it takes its machines one after the other
					job.kind === "autoupdate.run",
			)
		);
	};
}

export class FreedMemory {
	private timer: ReturnType<typeof setTimeout> | null = null;
	private sweeping = false;
	/** The definitions neod does not change, by machine, and when that was asked: not again until they are others, or a day later. */
	private readonly left = new Map<string, { xml: string; at: number }>();
	/** What went wrong with a machine the last time: said once, not at every look. */
	private readonly told = new Map<string, string>();

	constructor(private readonly deps: FreedMemoryDeps) {}

	start(): void {
		this.plan(FIRST_MS);
	}

	stop(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
	}

	private plan(ms: number): void {
		this.stop();
		this.timer = setTimeout(() => {
			this.plan(EVERY_MS);
			void this.sweep();
		}, ms);
		this.timer.unref?.();
	}

	/** One look at every machine of every box. Never throws. */
	async sweep(): Promise<void> {
		if (this.sweeping) return;
		this.sweeping = true;
		try {
			// the driver's own list: the machine service keeps one entry per name, and a name two boxes define is the owner's to settle
			const all = await this.deps.driver.list();
			const twice = (m: Machine) =>
				all.some((o) => o !== m && (o.name === m.name || o.id === m.id));
			this.told.delete("list");
			const ids = new Set(all.map((m) => m.id));
			this.deps.machines.freedMemory.keep((id) => ids.has(id));
			for (const machine of all) {
				if (machine.offline || this.deps.holds(machine)) continue;
				if (!DomainName.safeParse(machine.name).success) continue;
				if (twice(machine)) this.leave(machine, TWINS);
				else await this.look(machine);
			}
		} catch (error) {
			this.say("list", "the machines could not be listed", error);
		} finally {
			this.sweeping = false;
		}
	}

	private async look(machine: Machine): Promise<void> {
		const { id, name } = machine;
		const { machines, holds, clock } = this.deps;
		try {
			const driver = vmOn(this.deps.driver, machine.box);
			const xml = await driver.dumpXml(name);
			const state = parseDomainXml(xml).freedMemory;
			const reason = freedMemoryReason(state);
			if (reason) return this.leave(machine, reason);
			if (state === "on") return this.settled(id);
			const before = this.left.get(id);
			if (before?.xml === xml && clock() - before.at < AGAIN_MS) return;
			// A job may have come meanwhile. From here to the turn of this work nothing is waited for.
			if (holds(machine)) return;
			const result = await machines.aside(name, () =>
				driver.returnFreedMemory(name),
			);
			if (result.outcome === "left") {
				this.left.set(id, { xml, at: clock() });
				this.leave(machine, result.reason);
			} else {
				this.settled(id);
				if (result.outcome === "added")
					machines.record(
						name,
						"info",
						"neo",
						machine.os.family === "windows" ? LINE_WINDOWS : LINE,
					);
			}
			this.told.delete(id);
		} catch (error) {
			// something has the machine now, or it is gone: the next look
			if (
				error instanceof NeoError &&
				(error.code === "CONFLICT" || error.code === "NOT_FOUND")
			)
				return;
			this.say(
				id,
				`the definition of ${name} could not be changed (freed memory)`,
				error,
			);
		}
	}

	private settled(id: string): void {
		this.left.delete(id);
		this.deps.machines.freedMemory.keep((other) => other !== id);
	}

	/** Said once for a machine and a reason, in its own log and in neod's; its detail gives the reason for as long as it holds. */
	private leave({ id, name }: Machine, reason: string): void {
		const { machines, log } = this.deps;
		if (!machines.freedMemory.put(id, reason)) return;
		const line = `Memory this machine frees stays with it while it runs: ${reason}`;
		machines.record(name, "info", "neo", line);
		log(`${name}: ${line}`);
	}

	private say(key: string, what: string, error: unknown): void {
		const why = error instanceof Error ? error.message : "?";
		if (this.told.get(key) === why) return;
		this.told.set(key, why);
		this.deps.onError(what, error);
	}
}
