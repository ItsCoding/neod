import type { Machine } from "@neo/shared";

/** States that count as running in the list's filter and order (the power is on or about to be). */
const RUNNING_LIKE = new Set(["running", "paused", "stopping"]);

export const isRunningLike = (m: Machine): boolean => RUNNING_LIKE.has(m.state);

/** The order of the machine list and the sidebar: running machines first, each group by name (the click dummy's order). */
export const byRunningThenName = (a: Machine, b: Machine): number =>
	Number(isRunningLike(b)) - Number(isRunningLike(a)) ||
	a.name.localeCompare(b.name);
