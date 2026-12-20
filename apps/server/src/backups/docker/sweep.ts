import type { DockerDriver } from "@neo/host";
import { isFinal } from "../../jobs/store.js";
import {
	JOB_LABEL,
	RESTIC_LABELS,
	SERVER_JOB_PREFIX,
	SERVER_LABEL,
} from "./restic.js";

/**
 * A restic container outlives its client when neo or a job unit is killed (`docker run`'s client dies, the container does not), and it holds the
 * repository's lock: forget and prune wait for it. Every restic container of this release carries `dev.neo.backup`, `dev.neo.server` (the neo process
 * that made it) and `dev.neo.job`: the id of the job it works for, or `server-<id of that neo process>` for neo's own (repository check, init, forget,
 * snapshots). Jobs run in their own `neo-job-*` units and outlive a restart of neo, so the server's id says nothing about them:
 *   - a container of a job is removed only when that job is not running any more (its unit is gone or the job is final);
 *   - a container of neo's own is removed when it is of an earlier start of neo, and stays when it is of this one;
 *   - a container WITHOUT the job label was made by an earlier release, whose jobs may still be running right now (the restart that installs this
 *     release does not stop them): it is left alone and reported through `log`.
 * A container of a job that still runs is never touched (review 9, I1; review 10, m-F).
 */
export async function sweepResticContainers(
	docker: Pick<DockerDriver, "containers" | "containerAction">,
	o: {
		jobRunning: (jobId: string) => boolean;
		serverId?: string;
		/** told about every container that is left alone because it has no job label */
		log?: (message: string) => void;
	},
): Promise<string[]> {
	const serverId = o.serverId ?? RESTIC_LABELS[SERVER_LABEL];
	const swept: string[] = [];
	for (const c of await docker.containers({ all: true })) {
		if (c.labels["dev.neo.backup"] !== "1") continue;
		const job = c.labels[JOB_LABEL];
		if (job === undefined || job === "") {
			o.log?.(
				`${c.name} has no job label (made by an earlier release); it is left alone, remove it by hand when no backup, restore or prune is running`,
			);
			continue;
		}
		if (job.startsWith(SERVER_JOB_PREFIX)) {
			if (job === `${SERVER_JOB_PREFIX}${serverId}`) continue;
		} else if (o.jobRunning(job)) continue;
		if (c.state === "running" || c.state === "restarting")
			await docker.containerAction(c.id, "stop");
		await docker.containerAction(c.id, "remove");
		swept.push(c.name);
	}
	return swept;
}

/** Whether a job is still running, by what the job service knows: it follows the `neo-job-*` units that survived a restart of neo. */
export const jobRunningOf =
	(jobs: {
		get(id: string): { state: Parameters<typeof isFinal>[0] } | null;
	}) =>
	(id: string): boolean => {
		const view = jobs.get(id);
		return view !== null && !isFinal(view.state);
	};
