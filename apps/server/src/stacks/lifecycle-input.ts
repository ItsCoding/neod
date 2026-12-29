import type { ServiceName, StackApplyInput } from "@neo/shared";
import type { StackRow } from "./store.js";

/** What `applyStack` takes for an action on a stack that was deployed before: it runs from the files of that deploy. */
export const lifecycleInput = (
	row: Pick<StackRow, "id" | "name" | "source">,
	o: {
		jobId: string;
		action: Exclude<StackApplyInput["action"], "deploy" | "remove">;
		/** Learned by the redactor of the log, written nowhere. */
		secret: Record<string, string>;
		service?: ServiceName | null;
		/** Every container is made anew, and then started or left off (its layers are gone). */
		recreate?: StackApplyInput["recreate"];
	},
): StackApplyInput => ({
	v: 1,
	jobId: o.jobId,
	stackId: row.id,
	name: row.name,
	action: o.action,
	revision: null,
	sourceKind: row.source.kind,
	commit: null,
	env: { plain: {}, secret: o.secret },
	frozen: { services: {} },
	frozenEnv: "",
	override: "",
	hooks: { pre: "", post: "" },
	recreateNetworks: false,
	registryAuth: [],
	snapshot: null,
	proxyIps: {},
	remove: null,
	service: o.service ?? null,
	...(o.recreate ? { recreate: o.recreate } : {}),
});
