import type { Weekday } from "@neo/shared";
import { hostZone, lastPlanned } from "../backups/time.js";
import type { VulnQueue } from "./queue.js";
import type { VulnStore } from "./store.js";
import type { Trivy } from "./trivy.js";

const EVERY_DAY: Weekday[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const DAY_MS = 24 * 60 * 60 * 1000;
/** Host time (spec section 6.2). */
export const DB_UPDATE_TIME = "02:30";
export const FULL_SCAN_TIME = "03:00";

export interface VulnScheduleDeps {
	clock: () => number;
	store: Pick<VulnStore, "lastFullRunStartedAt">;
	trivy: Pick<Trivy, "version">;
	queue: Pick<VulnQueue, "submit">;
	onError: (what: string, error: unknown) => void;
	/** The host's time zone. Default: the system's. */
	zone?: string;
	/** Default 60 s. */
	tickMs?: number;
	/** The first tick after `start()`. Default 45 s. */
	firstDelayMs?: number;
	/** False: not yet (the catch-up gate after neo started); the tick does nothing. Default: always. */
	gate?: () => boolean;
}

export interface VulnSchedule {
	/** One pass: whatever is due is asked of the queue. Never throws. Exposed for tests. */
	tick(): Promise<void>;
	/** A scan of one target, after an install or an update there. */
	scanTarget(kind: "host" | "vm" | "image", ref: string): Promise<void>;
	start(): void;
	stop(): void;
}

/**
 * The nightly work: the database update at 02:30 and the full scan at 03:00, host time. A one-minute tick asks "what was the
 * latest planned time, and has it been done since?", so a run that was missed while neo was down happens once, at the next
 * tick, whatever the hour (within a day of the planned time). A slot is tried once: a failed run is not repeated every minute.
 */
export function createVulnSchedule(deps: VulnScheduleDeps): VulnSchedule {
	const zone = deps.zone ?? hostZone();
	let dbSlot: number | null = null;
	let scanSlot: number | null = null;
	let timer: ReturnType<typeof setInterval> | null = null;
	let first: ReturnType<typeof setTimeout> | null = null;
	let busy = false;

	async function dbDue(now: number): Promise<void> {
		const planned = lastPlanned(now, DB_UPDATE_TIME, EVERY_DAY, zone);
		if (planned === null || now - planned >= DAY_MS || planned === dbSlot)
			return;
		dbSlot = planned;
		const version = await deps.trivy.version().catch((error: unknown) => {
			// no binary: nothing to update (the tab says so); any other failure is worth a line in the log
			if (!(error instanceof Error) || !/not installed/i.test(error.message))
				deps.onError("the vulnerability database check", error);
			return null;
		});
		if (version === null) return;
		if (version.dbDownloadedAt !== null && version.dbDownloadedAt >= planned)
			return;
		await deps.queue.submit({
			kind: "vuln.db.update",
			params: {},
			key: "db-update",
		});
	}

	async function scanDue(now: number): Promise<void> {
		const planned = lastPlanned(now, FULL_SCAN_TIME, EVERY_DAY, zone);
		if (planned === null || now - planned >= DAY_MS || planned === scanSlot)
			return;
		scanSlot = planned;
		const last = deps.store.lastFullRunStartedAt();
		if (last !== null && last >= planned) return;
		await deps.queue.submit({
			kind: "vuln.scan",
			params: { targets: "all" },
			key: "scan-all",
		});
	}

	const schedule: VulnSchedule = {
		async tick() {
			if (busy || (deps.gate && !deps.gate())) return;
			busy = true;
			try {
				const now = deps.clock();
				// the database first: both land in the queue, which runs them one after the other
				await dbDue(now).catch((e) => deps.onError("the database update", e));
				await scanDue(now).catch((e) => deps.onError("the nightly scan", e));
			} finally {
				busy = false;
			}
		},
		async scanTarget(kind, ref) {
			await deps.queue
				.submit({
					kind: "vuln.scan",
					params: { targets: [{ kind, ref }] },
					key: `scan:${kind}:${ref}`,
				})
				.catch((e) => deps.onError(`the scan of ${kind} ${ref}`, e));
		},
		start() {
			if (timer) return;
			first = setTimeout(
				() => void schedule.tick(),
				deps.firstDelayMs ?? 45_000,
			);
			first.unref();
			timer = setInterval(() => void schedule.tick(), deps.tickMs ?? 60_000);
			timer.unref();
		},
		stop() {
			if (timer) clearInterval(timer);
			if (first) clearTimeout(first);
			timer = null;
			first = null;
		},
	};
	return schedule;
}
