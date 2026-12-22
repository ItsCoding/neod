import {
	chmodSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { BoxId } from "@neo/shared";
import { z } from "zod";

// The UEFI and TPM state a restore has in flight. A restore writes `firmware-pending.json` in its own folder BEFORE it stages the state
// on the box, and drops it when the state is settled (kept copy removed) or put back. A panel that was killed, or a box that was away
// during the undo, leaves it: the server finds it (`BackupService.recoverFirmware`) and decides by what the box says, never by the
// note: the machine on the restored disks and the state committed means "settle", the machine on its old disks means "put the old
// state back". Plain bookkeeping (names, no secret, no firmware bytes).

export const FirmwarePending = z.strictObject({
	box: BoxId,
	machine: z.string().min(1).max(100),
	uuid: z.string().min(1).max(64),
	/** An overwrite keeps the old state beside the new one until `settle`; a new machine has none to keep. */
	overwrite: z.boolean(),
	/** The disks the restore made (volume names): the machine is "on the restored disks" when its definition names one. */
	volumes: z.array(z.string().min(1).max(250)).max(64),
});
export type FirmwarePending = z.infer<typeof FirmwarePending>;

const FILE = "firmware-pending.json";

export function writeFirmwarePending(dir: string, note: FirmwarePending): void {
	const tmp = join(dir, `${FILE}.tmp`);
	writeFileSync(tmp, JSON.stringify(FirmwarePending.parse(note)), {
		mode: 0o600,
	});
	chmodSync(tmp, 0o600);
	// one rename: a reader (or a crash) sees no file or the whole one
	renameSync(tmp, join(dir, FILE));
}

/** The note of a job folder (null for a missing or unreadable one). */
export function readFirmwarePending(dir: string): FirmwarePending | null {
	try {
		const parsed = FirmwarePending.safeParse(
			JSON.parse(readFileSync(join(dir, FILE), "utf8")),
		);
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

/** Removes the note (the state is settled or put back). */
export function dropFirmwarePending(dir: string): void {
	rmSync(join(dir, FILE), { force: true });
	rmSync(join(dir, `${FILE}.tmp`), { force: true });
}
