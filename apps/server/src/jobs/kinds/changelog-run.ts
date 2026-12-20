import { ChangelogGroups } from "@neo/shared";
import { z } from "zod";
import type { ChangelogRunContext } from "../../changelogs/service.js";
import { defineJob } from "../service.js";

/** The groups to read: `pending` (every group without a report for its current update set) or a list. No secret is ever a parameter. */
export const ChangelogRunParams = z.strictObject({ groups: ChangelogGroups });
export type ChangelogRunParams = z.infer<typeof ChangelogRunParams>;

export interface ChangelogRunDeps {
	/** The body of the job (`Changelogs.run`). */
	run(ctx: ChangelogRunContext): Promise<Record<string, unknown>>;
}

const STEPS = ["Find the groups", "Read and judge", "Finish"];

/**
 * Reads the release notes of the groups with waiting updates and stores one report each (spec 7). It runs inside the server: it
 * needs the Anthropic key, the terminal driver with its ssh keys and the Maintenance services (an in-process kind).
 */
export function createChangelogRunJob(getDeps: () => ChangelogRunDeps) {
	return defineJob({
		kind: "changelog.run",
		params: ChangelogRunParams,
		inProcess: true,
		steps: () => STEPS,
		target: (p) =>
			p.groups === "pending"
				? "waiting updates"
				: `${p.groups.length} group${p.groups.length === 1 ? "" : "s"}`,
		run: (ctx) =>
			getDeps().run({
				params: ctx.params,
				runId: ctx.id,
				signal: ctx.signal,
				log: ctx.log,
				step: ctx.step,
				progress: ctx.progress,
			}),
	});
}

/** The kind as `JOB_KINDS` lists it: the server registers the same kind again with its dependencies (`maintenance/wiring.ts`). */
export const changelogRunJob = createChangelogRunJob(() => {
	throw new Error(
		"the changelog run runs inside neo-server, with Maintenance wired in",
	);
});
