import type { Machine } from "@neo/shared";

/** States that count as running in the list's filter and order (the power is on or about to be). */
const RUNNING_LIKE = new Set(["running", "paused", "stopping"]);

/** A machine of a box that is away: what it was is shown, but nothing is known of what it is now. */
export const isOffline = (m: Machine): boolean => m.offline === true;

/** Running now: a machine of a box that is away is not known to run, whatever it was when the box left. */
export const isRunningLike = (m: Machine): boolean =>
	!isOffline(m) && RUNNING_LIKE.has(m.state);

/**
 * The order of the machine list and the sidebar: the machines that are there first (running ones first, each group by name, the
 * click dummy's order), then those of a box that is away.
 */
export const byRunningThenName = (a: Machine, b: Machine): number =>
	Number(isOffline(a)) - Number(isOffline(b)) ||
	Number(isRunningLike(b)) - Number(isRunningLike(a)) ||
	a.name.localeCompare(b.name);
