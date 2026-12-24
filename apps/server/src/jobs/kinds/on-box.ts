import {
	type HelperClient,
	type HostDrivers,
	helperOn,
	UNREADABLE_TEXT,
	type VmDriver,
	vmOn,
} from "@neo/host";
import { BoxId, NeoError } from "@neo/shared";
import {
	clearLeftover,
	type Leftover,
	machinePicture,
	noteLeftover,
	stampLeftover,
	volumePicture,
} from "../leftovers.js";
import { LIBVIRT_STOP_ORDER } from "../systemd-runner.js";

// The box a job works on. Every job that follows the disks of a machine, or a pool, carries `box` in its parameters (absent means this
// server) and takes its VM driver and its helper from that box: `vmOn(host.vm, box)` says which box a pool or volume call is about.

export const JobBox = BoxId.optional();

/** The boxes (other than this server) a job with this `box` parameter works on: what `JobImpl.boxes` answers. */
export const boxesOf = (p: { box?: BoxId | undefined }): BoxId[] =>
	p.box && p.box !== "local" ? [p.box] : [];

/**
 * What a job's undo needs on this server, so that at a shutdown its unit is stopped before them (`JobImpl.stopAfter`): libvirt,
 * which asks polkit, and neod's helper. Nothing for a job on another box: that box does the work, and this server's guests must
 * not be held up while the undo waits for a box that is away.
 */
export const undoNeeds = (p: { box?: BoxId | undefined }): string[] =>
	boxesOf(p).length > 0 ? [] : [...LIBVIRT_STOP_ORDER, "neo-helper.service"];

/** The VM driver of the box the job works on. */
export const vmOfJob = (host: HostDrivers, box: BoxId | undefined): VmDriver =>
	vmOn(host.vm, box ?? "local");

/** The neo-helper of the box the job works on (UEFI variables, TPM state, the QEMU log). */
export const helperOfJob = (
	host: HostDrivers,
	box: BoxId | undefined,
): HelperClient => helperOn(host.vm, host.helper, box ?? "local");

/** What a job on another box has made there: written down before the call (and struck out when removed), see `jobs/leftovers.ts`. */
export interface LeftoverNotes {
	note(item: Omit<Leftover, "box" | "pool"> & { pool?: string }): void;
	clear(item: { kind: Leftover["kind"]; pool?: string; name: string }): void;
	/**
	 * Records what the thing looks like on the box now, as the box says it (see `Leftover.stamp`): the server removes it later only
	 * while it still looks like this. Call it when the job has done its last write to the thing. Never throws: a thing the box could
	 * not describe has no picture and is kept, not removed.
	 */
	mark(
		item: { kind: Leftover["kind"]; pool?: string; name: string },
		vm: Pick<VmDriver, "get" | "dumpXml" | "volumes">,
	): Promise<void>;
}

/**
 * The notes of a job about what it leaves on `box`. For this server (no box) and for a context with no folder they do nothing: what
 * a job leaves on box 1 is handled as it always was.
 */
export function leftoverNotes(
	ctx: { dir?: string },
	box: BoxId | undefined,
): LeftoverNotes {
	const dir = ctx.dir;
	if (!dir || !box || box === "local")
		return { note: () => {}, clear: () => {}, mark: async () => {} };
	return {
		note: (item) => noteLeftover(dir, { pool: "", ...item, box }),
		clear: (item) => clearLeftover(dir, { pool: "", ...item, box }),
		mark: async (item, vm) => {
			try {
				const picture =
					item.kind === "machine"
						? await machinePicture(vm, item.name)
						: await volumePicture(vm, item.pool ?? "", item.name);
				if (picture) stampLeftover(dir, { pool: "", ...item, box }, picture);
			} catch {
				// no picture: the thing is kept, not removed, if the job breaks later
			}
		},
	};
}

/**
 * A delete that is asked again after its answer was lost finds the machine gone: that is done. Use as the `.catch` of a delete of a
 * machine that was just seen there.
 */
export function goneIsDone(error: unknown): void {
	if (!(error instanceof NeoError && error.code === "NOT_FOUND")) throw error;
}

/** How long a job waits for a box that is away to come back before it gives up undoing, and how often it asks. */
export interface AwayWait {
	/**
	 * How long the call is asked again, counted from the first UNAVAILABLE: the whole wait can be one call longer before it and one
	 * after it (each call has its own limit).
	 */
	maxMs: number;
	pollMs: number;
	sleep: (ms: number) => Promise<void>;
	/** The clock `maxMs` is measured on (default `Date.now`). */
	now?: () => number;
}

export const AWAY_WAIT: AwayWait = {
	maxMs: 60_000,
	pollMs: 2_000,
	sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
};

/**
 * Runs `fn` again while the box answers UNAVAILABLE (the job's connection reconnects by itself), until `wait.maxMs` is over. Any other
 * error is the caller's at once, and so is the refusal that a machine of the box cannot be read (that is not the connection: waiting
 * does not mend it, and every retry costs the wait). The last error is thrown when the box did not come back.
 */
export async function whileAway<T>(
	fn: () => Promise<T>,
	wait: AwayWait = AWAY_WAIT,
): Promise<T> {
	const now = wait.now ?? Date.now;
	// The wait starts when the box is first found away: a call that ran for long before it lost the box is asked again too.
	let until: number | null = null;
	for (;;) {
		try {
			return await fn();
		} catch (error) {
			if (
				!(error instanceof NeoError && error.code === "UNAVAILABLE") ||
				error.message.includes(UNREADABLE_TEXT)
			)
				throw error;
			until ??= now() + wait.maxMs;
			if (now() >= until) throw error;
			await wait.sleep(wait.pollMs);
		}
	}
}
