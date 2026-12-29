import type { HostDrivers } from "@neo/host";
import {
	DRIVE_CHANGED_MESSAGE,
	type Drive,
	type DriveEjectInput,
	DriveEjectResult,
	type DriveFormatInput,
	DriveFormatResult,
	type DriveMountInput,
	DriveMountResult,
	type DrivePartitionInput,
	DrivePartitionResult,
	type DriveUnmountInput,
	DriveUnmountResult,
	driveLayoutDigest,
	erasePhrase,
	NeoError,
} from "@neo/shared";
import { listDrives } from "./drives.js";

// The drive operations of Disk > Drives (milestone D2) as the server runs them. The server decides little: the helper re-reads the
// drives as root, compares the drive's id and judges the drive again before it touches anything (apps/server/src/helper/drive-ops.ts).
// What the server adds is the owner's side of a destructive call: the phrase typed by hand must be the one of the drive named
// (checked against a fresh list), and the answer of the helper is checked once more before the page sees it.

type Helper = HostDrivers["helper"];

/** `/dev/sdb` as `sdb`: what the owner types to confirm. */
export const deviceNameOf = (path: string): string =>
	path.replace(/^\/dev\//, "");

/**
 * Checks the phrase the owner typed (`erasePhrase`: the device name, with `erase ` before it when the drive is not blank)
 * against the drive of the id in a fresh list. Anything else (a typo, or a drive that took another name since the page
 * looked) is refused before anything is asked of the helper.
 */
export async function checkTypedName(
	helper: Helper,
	driveId: string,
	typed: string,
	expect: string,
	/** What has to be typed for this drive. */
	phraseOf: (drive: Drive) => string = erasePhrase,
): Promise<void> {
	const list = await listDrives(helper);
	const drive = list.drives.find((d) => d.id === driveId);
	if (!drive)
		throw new NeoError(
			"NOT_FOUND",
			"That drive is not there any more. Look at the list again.",
		);
	// A medium that is not the one the owner looked at is refused here, before a confirmation is spent (the helper checks again).
	if (driveLayoutDigest(drive) !== expect)
		throw new NeoError("CONFLICT", DRIVE_CHANGED_MESSAGE);
	const phrase = phraseOf(drive);
	if (typed !== phrase)
		throw new NeoError("INVALID", `Type ${phrase} to confirm.`);
}

const readable = <T>(
	schema: {
		safeParse: (v: unknown) => { success: true; data: T } | { success: false };
	},
	answer: unknown,
): T => {
	const parsed = schema.safeParse(answer);
	if (!parsed.success)
		throw new NeoError("UNAVAILABLE", "The helper gave no readable answer");
	return parsed.data;
};

export const driveActions = (helper: Helper) => ({
	async mount(input: DriveMountInput) {
		return readable(
			DriveMountResult,
			await helper.call("drive.mount", {
				partition: input.partition,
				driveId: input.driveId,
				expect: input.expect,
			}),
		);
	},
	async unmount(input: DriveUnmountInput) {
		return readable(
			DriveUnmountResult,
			await helper.call("drive.unmount", {
				partition: input.partition,
				driveId: input.driveId,
				expect: input.expect,
			}),
		);
	},
	async eject(input: DriveEjectInput) {
		return readable(
			DriveEjectResult,
			await helper.call("drive.eject", {
				driveId: input.driveId,
				expect: input.expect,
			}),
		);
	},
	async format(input: DriveFormatInput) {
		return readable(
			DriveFormatResult,
			await helper.call("drive.format", {
				target: input.target,
				driveId: input.driveId,
				expect: input.expect,
				fs: input.fs,
				label: input.label,
			}),
		);
	},
	async partition(input: DrivePartitionInput) {
		return readable(
			DrivePartitionResult,
			await helper.call("drive.partition", {
				driveId: input.driveId,
				expect: input.expect,
				table: input.table,
				parts: input.parts,
			}),
		);
	},
});
