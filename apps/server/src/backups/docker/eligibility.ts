import type { StackBackupConfig } from "@neo/shared";

/** A Docker volume of a stack as the backup rule needs it: its name, and whether it lives on a NAS share. */
export interface LiveStackVolume {
	name: string;
	nfs: boolean;
}

/**
 * The one rule for what a stack's backup takes (4.4), used by the backup service and by the conversion's check
 * (`neo-unlock conversion-exempt`, review 11 I2). It starts from the stack's live volumes, not from the stored settings:
 *   - a volume on a NAS share is never backed up (it is already there);
 *   - a volume the stored settings do not name is backed up (a volume added by a compose edit is on until switched off);
 *   - settings that cannot be read (`stored` null) mean all the defaults: everything on.
 */
export function stackBackupVolumes(
	stored: StackBackupConfig | null,
	live: readonly LiveStackVolume[],
): StackBackupConfig["volumes"] {
	return live.map((v) => ({
		name: v.name,
		enabled: v.nfs
			? false
			: (stored?.volumes.find((x) => x.name === v.name)?.enabled ?? true),
		nfs: v.nfs,
	}));
}

/** Whether the project folder is backed up: on unless the stored settings switch it off (the folder must also exist at the time). */
export function stackBackupProjectDir(
	stored: StackBackupConfig | null,
): boolean {
	return stored?.projectDir ?? true;
}

/**
 * True when a backup of the stack would take nothing, whatever its project folder holds: the project folder is switched off and no volume
 * is backed up by the rule above. The backup refuses such a stack ("There is nothing to back up"), so it never has a backup record; the
 * conversion does not count it. A stack whose project folder is switched on but missing is NOT counted here: its folder may come back, and
 * the conversion errs on the side of asking for a backup.
 */
export function nothingToBackUp(
	stored: StackBackupConfig | null,
	live: readonly LiveStackVolume[],
): boolean {
	return (
		!stackBackupProjectDir(stored) &&
		stackBackupVolumes(stored, live).every((v) => !v.enabled)
	);
}
