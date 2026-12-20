import type { ActivityDriver } from "../ports.js";
import { type CgroupReaderOptions, readScopes } from "./cgroups.js";
import { readSystemFacts, type SysFactsOptions } from "./sysfacts.js";

export type RealActivityOptions = CgroupReaderOptions &
	Pick<SysFactsOptions, "exec" | "systemctl" | "statfs">;

/** The real ActivityDriver: cgroup v2 and `/proc` under `root` (default "/"). */
export function createRealActivity(
	options: RealActivityOptions = {},
): ActivityDriver {
	return {
		scopes: () => readScopes(options),
		facts: () => readSystemFacts(options),
	};
}
