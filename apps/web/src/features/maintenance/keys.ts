import type { QueryKey } from "@tanstack/react-query";
import { attentionKey } from "@/features/home/AttentionCard";

export const overviewKey = ["maintenance", "overview"] as const;
export const statusKey = ["maintenance", "status"] as const;
/** The Dock's badge of Maintenance. */
export const badgeKey = ["maintenance", "badge"] as const;
/** Every target's recent runs (`runsKey(kind, ref)` is below it). */
export const runsPrefixKey = ["maintenance", "runs"] as const;
export const runsKey = (kind: string, ref: string) =>
	["maintenance", "runs", kind, ref] as const;

/**
 * What an update that ended can change on the screen: Maintenance's overview (rows, state), its status line, the Dock badge,
 * the runs lists and the attention list (the Overview's status line, the menu bar). Pass it as `invalidate` of any job that
 * pulls or updates something (`useWatchJob`), so the verdict follows without a reload.
 */
export const maintenanceRefreshKeys: readonly QueryKey[] = [
	overviewKey,
	statusKey,
	badgeKey,
	runsPrefixKey,
	attentionKey,
];

/** The job kinds whose end can change what Maintenance offers. */
export const UPDATE_JOB_KINDS: ReadonlySet<string> = new Set([
	"image.pull",
	"image.update",
	"stack.deploy",
	"autoupdate.run",
	"maintenance.vm.upgrade",
]);
