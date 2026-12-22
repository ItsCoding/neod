import {
	type HelperClient,
	type HostDrivers,
	helperOn,
	type VmDriver,
	vmOn,
} from "@neo/host";
import { BoxId, NeoError } from "@neo/shared";
import {
	clearLeftover,
	type Leftover,
	noteLeftover,
	stampLeftover,
} from "../leftovers.js";

// The box a job works on. Every job that follows the disks of a machine, or a pool, carries `box` in its parameters (absent means this
// server) and takes its VM driver and its helper from that box: `vmOn(host.vm, box)` says which box a pool or volume call is about.

export const JobBox = BoxId.optional();

/** The boxes (other than this server) a job with this `box` parameter works on: what `JobImpl.boxes` answers. */
export const boxesOf = (p: { box?: BoxId | undefined }): BoxId[] =>
	p.box && p.box !== "local" ? [p.box] : [];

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
	/** Records what a machine of the list looks like (see `Leftover.stamp`). */
	stamp(
		item: { kind: Leftover["kind"]; pool?: string; name: string },
		stamp: string,
	): void;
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
		return { note: () => {}, clear: () => {}, stamp: () => {} };
	return {
		note: (item) => noteLeftover(dir, { pool: "", ...item, box }),
		clear: (item) => clearLeftover(dir, { pool: "", ...item, box }),
		stamp: (item, stamp) =>
			stampLeftover(dir, { pool: "", ...item, box }, stamp),
	};
}

/** How long a job waits for a box that is away to come back before it gives up undoing, and how often it asks. */
export interface AwayWait {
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
 * error is the caller's at once. The last error is thrown when the box did not come back.
 */
export async function whileAway<T>(
	fn: () => Promise<T>,
	wait: AwayWait = AWAY_WAIT,
): Promise<T> {
	const now = wait.now ?? Date.now;
	const until = now() + wait.maxMs;
	for (;;) {
		try {
			return await fn();
		} catch (error) {
			if (
				!(error instanceof NeoError && error.code === "UNAVAILABLE") ||
				now() >= until
			)
				throw error;
			await wait.sleep(wait.pollMs);
		}
	}
}
