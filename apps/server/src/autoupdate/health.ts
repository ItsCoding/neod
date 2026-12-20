import type { ContainerRecord } from "@neo/host";

export interface HealthWatchDeps {
	containers(project: string): Promise<ContainerRecord[]>;
	sleep(ms: number, signal: AbortSignal): Promise<void>;
	now(): number;
}

export interface HealthResult {
	healthy: boolean;
	reason: string | null;
}

const ENDED = new Set(["exited", "dead"]);

/**
 * Watches a stack after an update (spec 3.3, step 4). Healthy at the end means: every container with a healthcheck is
 * `healthy`, and every other one is running. The watch fails early when a restart count rises, or when a container is
 * `exited` or `dead` on two polls in a row. A container that had already finished with exit code 0 when the watch began
 * and whose service is named in `oneShot` (the services that had finished by themselves before the update: a migration)
 * is left out. A service that exits 0 at once because the new version is broken is not a one-shot: it was running before.
 */
export async function watchHealth(
	d: HealthWatchDeps,
	project: string,
	opts: {
		durationMs: number;
		pollMs: number;
		signal: AbortSignal;
		/** The compose services that had finished with exit code 0 before the update. */
		oneShot?: string[];
	},
): Promise<HealthResult> {
	const oneShotServices = new Set(opts.oneShot ?? []);
	const start = d.now();
	const baseline = new Map<string, { restarts: number; oneShot: boolean }>();
	const streak = new Map<string, number>();
	let last: ContainerRecord[] = [];
	for (;;) {
		if (opts.signal.aborted) return { healthy: false, reason: "Cancelled" };
		last = await d.containers(project);
		for (const c of last) {
			let b = baseline.get(c.id);
			if (!b) {
				b = {
					restarts: c.restartCount,
					oneShot:
						ENDED.has(c.state) &&
						c.exitCode === 0 &&
						c.service !== null &&
						c.service !== undefined &&
						oneShotServices.has(c.service),
				};
				baseline.set(c.id, b);
			}
			if (c.restartCount > b.restarts)
				return { healthy: false, reason: `${c.name} restarted` };
			if (ENDED.has(c.state) && !b.oneShot) {
				const n = (streak.get(c.id) ?? 0) + 1;
				streak.set(c.id, n);
				if (n >= 2)
					return { healthy: false, reason: `${c.name} is ${c.state}` };
			} else streak.set(c.id, 0);
		}
		const left = opts.durationMs - (d.now() - start);
		if (left <= 0) break;
		await d.sleep(Math.min(opts.pollMs, left), opts.signal);
	}
	if (last.length === 0)
		return { healthy: false, reason: "The stack has no containers" };
	for (const c of last) {
		if (baseline.get(c.id)?.oneShot) continue;
		if (c.health !== null) {
			if (c.health !== "healthy")
				return { healthy: false, reason: `${c.name} is ${c.health}` };
		} else if (c.state !== "running")
			return { healthy: false, reason: `${c.name} is ${c.state}` };
	}
	return { healthy: true, reason: null };
}
