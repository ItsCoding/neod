import { z } from "zod";
import type { Trivy } from "../../vulns/trivy.js";
import { defineJob } from "../service.js";

export const VulnDbUpdateParams = z.strictObject({});
export type VulnDbUpdateParams = z.infer<typeof VulnDbUpdateParams>;

export interface VulnDbUpdateDeps {
	trivy: Pick<Trivy, "updateDb" | "version">;
	/** Called after a database was downloaded (the status shown by the tab is read again). */
	onUpdated?: () => void;
}

/**
 * Downloads Trivy's vulnerability database and its Java database into neo's cache. It is the only scanner call that
 * reaches the network besides "Check new image"; the scans themselves run offline.
 */
export function createVulnDbUpdateJob(getDeps: () => VulnDbUpdateDeps) {
	return defineJob({
		kind: "vuln.db.update",
		params: VulnDbUpdateParams,
		inProcess: true,
		steps: () => ["Download the databases"],
		target: () => null,
		run: async (ctx) => {
			const deps = getDeps();
			ctx.step(0, "running");
			ctx.progress(null, "Downloading the vulnerability databases");
			ctx.log("Downloading the vulnerability database and the Java database");
			await deps.trivy.updateDb(ctx.signal);
			deps.onUpdated?.();
			const v = await deps.trivy.version();
			ctx.step(0, "done");
			ctx.log(
				v.dbDate === null
					? "Done"
					: `Done: the database is from ${new Date(v.dbDate).toISOString().slice(0, 10)}`,
			);
			return { dbDate: v.dbDate };
		},
	});
}

/** The kind as `JOB_KINDS` lists it: the server registers the same kind again with its dependencies (`vulns/service.ts`). */
export const vulnDbUpdateJob = createVulnDbUpdateJob(() => {
	throw new Error(
		"the database update runs inside neo-server, with Maintenance wired in",
	);
});
