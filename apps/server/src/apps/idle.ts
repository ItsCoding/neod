import { randomUUID } from "node:crypto";
import type { DockerDriver } from "@neo/host";
import type { JobService } from "../jobs/service.js";
import type { StackService } from "../stacks/service.js";
import type { AppActivity } from "./activity.js";
import { devStackName, IDLE_EVERY_MS, IDLE_MS } from "./contract.js";

// The idle stop of dev stacks (design section 4): every 5 minutes the dev stack of an app that nothing has touched for 30 minutes
// is stopped (`docker compose stop`, the containers and volumes stay). Viewing the preview does not count; any app tool, a
// `container_exec` in the dev container or a file call starts it again (`exec`) or counts as activity.

export interface IdleDeps {
	activity: Pick<AppActivity, "idleSince">;
	stacks: Pick<StackService, "action">;
	docker: Pick<DockerDriver, "containers">;
	jobs: Pick<JobService, "ended">;
	/** Which apps are on the host's disk and have a dev stack: an offloaded app has none. */
	isLocal(name: string): boolean;
	onError?(error: unknown): void;
	idleMs?: number;
}

/** One pass: stops the dev stack of every app idle for more than `idleMs` that has a running dev container. The names stopped. */
export async function sweepIdle(deps: IdleDeps): Promise<string[]> {
	const stopped: string[] = [];
	for (const row of deps.activity.idleSince(deps.idleMs ?? IDLE_MS)) {
		if (!deps.isLocal(row.name)) continue;
		try {
			const dev = devStackName(row.name);
			const running = await deps.docker.containers({ project: dev });
			if (!running.some((c) => c.state === "running")) continue;
			// the list was made some stops ago: a call that touched this app since (and started it) is looked at again
			if (
				!deps.activity
					.idleSince(deps.idleMs ?? IDLE_MS)
					.some((r) => r.id === row.id)
			)
				continue;
			const { jobId } = await deps.stacks.action({
				name: dev,
				action: "stop",
				opId: randomUUID(),
			});
			await deps.jobs.ended(jobId);
			stopped.push(row.name);
		} catch (error) {
			// one app that cannot be stopped does not keep the others running
			deps.onError?.(error);
		}
	}
	return stopped;
}

/** Runs `sweepIdle` every `every` ms (default 5 minutes). Returns the function that stops it. */
export function startIdleSweep(
	deps: IdleDeps & { every?: number },
): () => void {
	let running = false;
	const timer = setInterval(() => {
		// a pass that is still going is not started twice
		if (running) return;
		running = true;
		sweepIdle(deps)
			.catch((error) => deps.onError?.(error))
			.finally(() => {
				running = false;
			});
	}, deps.every ?? IDLE_EVERY_MS);
	timer.unref?.();
	return () => clearInterval(timer);
}
