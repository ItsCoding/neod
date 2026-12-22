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

// The disks a restore over a machine is about to give up. A restore writes them down in `old-disks.json` of its own folder BEFORE it
// switches the machine to the restored disks, so that a panel restart or a killed job does not lose them: when the job is over without
// having removed them, the server finds the file (`BackupService.recoverOldDisks`) and remembers what no machine holds any more.
// Plain bookkeeping (names, no secret).

export const OldDisksNote = z.strictObject({
	box: BoxId,
	machine: z.string().min(1).max(100),
	uuid: z.string().min(1).max(64),
	disks: z
		.array(
			z.strictObject({
				pool: z.string().min(1).max(100),
				volume: z.string().min(1).max(250),
			}),
		)
		.max(64),
});
export type OldDisksNote = z.infer<typeof OldDisksNote>;

const FILE = "old-disks.json";

export function writeOldDisksNote(dir: string, note: OldDisksNote): void {
	const tmp = join(dir, `${FILE}.tmp`);
	writeFileSync(tmp, JSON.stringify(OldDisksNote.parse(note)), {
		mode: 0o600,
	});
	chmodSync(tmp, 0o600);
	// one rename: a reader (or a crash) sees no file or the whole one
	renameSync(tmp, join(dir, FILE));
}

/** The note of a job folder (null for a missing or unreadable one). */
export function readOldDisksNote(dir: string): OldDisksNote | null {
	try {
		const parsed = OldDisksNote.safeParse(
			JSON.parse(readFileSync(join(dir, FILE), "utf8")),
		);
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

/** Removes the note (it has been looked at). */
export function dropOldDisksNote(dir: string): void {
	rmSync(join(dir, FILE), { force: true });
	rmSync(join(dir, `${FILE}.tmp`), { force: true });
}
