import type { StackBackupConfig, StackVolumePlace } from "@neo/shared";

/** A Docker volume of a stack as the backup rule needs it: its name, and whether it lives on a NAS share. */
export interface LiveStackVolume {
	name: string;
	nfs: boolean;
	/** A volume without a name of its own: where the stack's containers have it now (`unnamed.ts`). */
	mounts?: readonly StackVolumePlace[];
	/** What such a volume is called on screen. */
	label?: string;
}

/** The switch of a place that has an unnamed volume. */
export interface PlaceSwitch extends StackVolumePlace {
	enabled: boolean;
}

/**
 * The one rule for what a stack's backup takes (4.4), used by the backup service and by the conversion's check
 * (`neo-unlock conversion-exempt`, review 11 I2). It starts from the stack's live volumes, not from the stored settings:
 *   - a volume on a NAS share is never backed up (it is already there);
 *   - a volume the stored settings do not name is backed up (a volume added by a compose edit is on until switched off);
 *   - an unnamed volume goes by the switch of its place, not by its name, which a redeploy changes;
 *   - settings that cannot be read (`stored` null) mean all the defaults: everything on.
 */
export function stackBackupVolumes(
	stored: StackBackupConfig | null,
	live: readonly LiveStackVolume[],
	places: readonly PlaceSwitch[] = [],
): StackBackupConfig["volumes"] {
	const at = (m: StackVolumePlace) =>
		places.find((p) => p.service === m.service && p.path === m.path)?.enabled ??
		true;
	return live.map((v) => ({
		name: v.name,
		enabled: v.nfs
			? false
			: v.mounts
				? // a volume two services share is left out only when every place of it is switched off
					v.mounts.some(at)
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

/** Whether anything in a stored value is switched on: `enabled` at any depth, so that a value of the wrong shape counts too. */
function anyOn(value: unknown): boolean {
	return (
		typeof value === "object" &&
		value !== null &&
		Object.entries(value).some(
			([k, v]) => (k === "enabled" && (v === true || v === 1)) || anyOn(v),
		)
	);
}

/**
 * True when a backup of the stack would take nothing, whatever its project folder holds: the project folder is switched off, no volume
 * is backed up by the rule above, and no database dump or bind folder is switched on. Those two are read from `raw`, the stored JSON as it
 * is: the typed settings drop them. The backup refuses such a stack ("There is nothing to back up"), so it never has a backup record; the
 * conversion does not count it. A stack whose project folder is switched on but missing is NOT counted here: its folder may come back, and
 * the conversion errs on the side of asking for a backup.
 */
export function nothingToBackUp(
	stored: StackBackupConfig | null,
	live: readonly LiveStackVolume[],
	places: readonly PlaceSwitch[] = [],
	raw?: unknown,
): boolean {
	const extras = raw as { dumps?: unknown; bindMounts?: unknown } | null;
	return (
		!anyOn(extras?.dumps) &&
		!anyOn(extras?.bindMounts) &&
		!stackBackupProjectDir(stored) &&
		stackBackupVolumes(stored, live, places).every((v) => !v.enabled)
	);
}
