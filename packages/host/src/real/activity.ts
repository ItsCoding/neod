import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ActivityDriver } from "../ports.js";
import { type CgroupReaderOptions, readScopes } from "./cgroups.js";
import { readSystemFacts, type SysFactsOptions } from "./sysfacts.js";

export type RealActivityOptions = CgroupReaderOptions &
	Pick<SysFactsOptions, "exec" | "systemctl" | "statfs">;

/** The real ActivityDriver: cgroup v2 and `/proc` under `root` (default "/"). */
export function createRealActivity(
	options: RealActivityOptions = {},
): ActivityDriver {
	const self = join(options.root ?? "/", "proc", "self");
	return {
		scopes: () => readScopes(options),
		facts: () => readSystemFacts(options),
		// This process's own tables: the shares of the host are mounted in its mount namespace too.
		nfsTables: async () => {
			const [mountstats, mountinfo] = await Promise.all([
				readFile(join(self, "mountstats"), "utf8"),
				readFile(join(self, "mountinfo"), "utf8"),
			]);
			return { mountstats, mountinfo };
		},
	};
}
