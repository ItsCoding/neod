import { rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
	readTextOrNull,
	sha256Hex,
	writeComposeFile,
	writeFileAtomic,
} from "./compose-file.js";
import type { StackFiles } from "./files-snapshot.js";
import type { StackLayout } from "./layout.js";

// A rollback changes the stack's folder before anybody knows whether the old revision may or can run. Until its containers
// are made, the change is only borrowed: what was there is noted first, and put back when the deploy waits for the owner,
// fails or is cut off. The note is a file in the state folder, so a restart finds it.

const Note = z.object({
	v: z.literal(1),
	rev: z.number().int(),
	/** The commit saved ahead of the restore, and the commit that was restored. */
	files: z.object({ before: z.string(), after: z.string() }).optional(),
	/** `written` is the hash of the compose text the rollback wrote; `before` what was in the file. */
	compose: z
		.object({ written: z.string(), before: z.string().nullable() })
		.optional(),
});
type Note = z.infer<typeof Note>;

const pathOf = (layout: StackLayout) => join(layout.neoDir, "rollback.json");

function read(layout: StackLayout): Note | null {
	const text = readTextOrNull(pathOf(layout));
	if (text === null) return null;
	try {
		return Note.parse(JSON.parse(text));
	} catch {
		return null;
	}
}

/** Adds to the note; written before the change it is about. */
export function noteRollback(
	layout: StackLayout,
	change: Omit<Note, "v">,
): void {
	const note: Note = { ...read(layout), ...change, v: 1 };
	writeFileAtomic(pathOf(layout), JSON.stringify(note), {
		mode: 0o600,
		durable: true,
	});
}

/** Whether there is anything to put back (asked first where a job must not wait for nothing). */
export const rollbackNoted = (layout: StackLayout): boolean =>
	readTextOrNull(pathOf(layout)) !== null;

/** The rollback's containers exist: its files stay. */
export function keepRollback(layout: StackLayout): void {
	rmSync(pathOf(layout), { force: true });
}

/**
 * Puts the folder back as the note says; nothing without one. A file that was changed since the rollback wrote it is left
 * as it is. A failure is logged, never thrown: the note stays for the next try and the deploy or action goes on.
 */
export async function undoRollback(o: {
	files: StackFiles;
	id: string;
	layout: StackLayout;
	log(line: string, failed: boolean): void;
}): Promise<void> {
	const note = read(o.layout);
	if (!note) return;
	try {
		if (note.files)
			await o.files.undo({
				id: o.id,
				dir: o.layout.projectDir,
				...note.files,
			});
		const now = readTextOrNull(o.layout.composeFile);
		if (
			note.compose &&
			now !== null &&
			sha256Hex(now) === note.compose.written
		) {
			if (note.compose.before === null)
				rmSync(o.layout.composeFile, { force: true });
			else writeComposeFile(o.layout.composeFile, note.compose.before);
		}
		keepRollback(o.layout);
		o.log("The files in the stack's folder are put back as they were", false);
	} catch (error) {
		o.log(
			`The files in the stack's folder could not be put back as they were before the rollback to r${note.rev}: ${error instanceof Error ? error.message : String(error)}`,
			true,
		);
	}
}
