import { available as changesAvailable } from "./steps/ChangesStep";

export type RestoreStepId = "backup" | "what" | "where" | "changes" | "confirm";

export type RestoreStepDef = { id: RestoreStepId; label: string };

/**
 * The steps of the restore sheet, in order. B4 adds "Changes" (what changed since this backup) between Where and Confirm by
 * turning its `available` on; it may also add a step for files.
 */
export const RESTORE_STEPS: readonly RestoreStepDef[] = [
	{ id: "backup", label: "Backup" },
	{ id: "what", label: "What" },
	{ id: "where", label: "Where" },
	...(changesAvailable ? [{ id: "changes" as const, label: "Changes" }] : []),
	{ id: "confirm", label: "Confirm" },
];

/** The step the sheet opens on: Where when files were picked in Browse (the backup and the what are known), else the first. */
export function firstStep(initial: {
	paths?: string[] | undefined;
}): RestoreStepId {
	return initial.paths && initial.paths.length > 0 ? "where" : "backup";
}
