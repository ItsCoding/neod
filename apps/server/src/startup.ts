import type { BoxLeftovers } from "./boxes/leftovers.js";
import type { JobService } from "./jobs/service.js";

// The walks over the job folders that the server makes once when it starts: what a killed job process left of a box's key, and what jobs
// that are over left on other boxes. They are not part of any Fastify hook (a hook is a place where a request may arrive); `main.ts`
// calls this once the app listens and the jobs have settled their rows (`jobs.startup()`, an `onReady` hook that has run by then).

export interface StartupParts {
	jobs: Pick<JobService, "sweepFinishedJobSecrets">;
	leftovers: Pick<BoxLeftovers, "collectAll">;
	/** What an error of a walk is told to (the walks themselves do not throw; this is for what they might not catch). */
	onError(error: unknown): void;
}

/** Runs the start-up walks in order; one that fails does not keep the next from running. */
export function runStartup(parts: StartupParts): void {
	for (const walk of [
		() => parts.jobs.sweepFinishedJobSecrets(),
		() => parts.leftovers.collectAll(),
	]) {
		try {
			walk();
		} catch (error) {
			parts.onError(error);
		}
	}
}
