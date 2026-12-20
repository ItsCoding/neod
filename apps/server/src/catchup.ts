// Catch-up after neo starts (state encryption, E2 task 8; harmless without the state lock). With the encrypted state neo starts
// when the owner unlocks, often long after the planned times of its backups, scans and update checks. Each scheduler already
// runs what it missed once (it compares the last planned time with its last run, never one run per missed slot); this gate only
// says WHEN: two minutes after neo started, and the next scheduler a minute after the one before, so that the backups, the
// vulnerability scan, the update checks and the disk scan do not all begin together on a host that has just unlocked.

/** The schedulers, in the order they are let go. */
export const CATCH_UP_ORDER = [
	"backups",
	"autoupdate",
	"vulns",
	"changelogs",
	"disk",
	"speedtest",
] as const;
export type CatchUpName = (typeof CATCH_UP_ORDER)[number];

export const CATCH_UP_DELAY_MS = 2 * 60_000;
export const CATCH_UP_STAGGER_MS = 60_000;

export interface CatchUpGate {
	/** True from `delay + position * stagger` after the start on: the scheduler may start what is due. */
	ready(name: CatchUpName): boolean;
	/** When a scheduler is let go (epoch ms), for the log and the tests. */
	opensAt(name: CatchUpName): number;
}

export function createCatchUpGate(
	clock: () => number,
	options: { delayMs?: number; staggerMs?: number } = {},
): CatchUpGate {
	const startedAt = clock();
	const delay = options.delayMs ?? CATCH_UP_DELAY_MS;
	const stagger = options.staggerMs ?? CATCH_UP_STAGGER_MS;
	const opensAt = (name: CatchUpName): number =>
		startedAt + delay + CATCH_UP_ORDER.indexOf(name) * stagger;
	return { ready: (name) => clock() >= opensAt(name), opensAt };
}
