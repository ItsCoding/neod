import {
	closeSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import { MemoryId } from "@neo/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/open.js";
import { memoryProject, memorySession } from "../db/schema.js";
import { MemoryLater } from "./errors.js";
import type { RawStore } from "./raw-store.js";

// What was deleted, by id, in a folder no backup holds. A restore of an older backup brings the rows, files and keys back;
// `applyDeletions` at the start takes them away again. Ids are never reused, so a record never ends.

/** `project`: the whole project. `session`: one stored session (the project, its answers and key stay). */
export const Deletion = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("project"), id: MemoryId }),
	z.object({ kind: z.literal("session"), project: MemoryId, id: MemoryId }),
]);
export type Deletion = z.infer<typeof Deletion>;

const FILE = "deletions.jsonl";

/** Writes the record to disk before returning: call it first, then delete. */
export function recordDeletion(dir: string, deletion: Deletion): void {
	const record = JSON.stringify(Deletion.parse(deletion));
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const file = openSync(join(dir, FILE), "a", 0o600);
	try {
		// a newline before too: a line a crash cut off must not swallow this one
		writeSync(file, `\n${record}\n`);
		fsyncSync(file);
	} finally {
		closeSync(file);
	}
}

export function readDeletions(dir: string): Deletion[] {
	let text: string;
	try {
		text = readFileSync(join(dir, FILE), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const deletions: Deletion[] = [];
	for (const line of text.split("\n")) {
		if (line === "") continue;
		try {
			deletions.push(Deletion.parse(JSON.parse(line)));
		} catch {
			// a torn line
		}
	}
	return deletions;
}

/**
 * Deletes again everything recorded. The rows go before this returns its promise, so no request sees them; then the files
 * and keys. A share that is away keeps its files until a later start.
 */
export function applyDeletions(deps: {
	db: Db;
	raw: Pick<RawStore, "purge">;
	dir: string;
}): Promise<void> {
	const deletions = readDeletions(deps.dir);
	const projects: string[] = [];
	const sessions: { id: string; projectId: string }[] = [];
	if (deletions.length === 0) return Promise.resolve();
	deps.db.transaction(() => {
		for (const deletion of deletions) {
			if (deletion.kind === "project") {
				projects.push(deletion.id);
				deps.db
					.delete(memoryProject)
					.where(eq(memoryProject.id, deletion.id))
					.run();
			} else {
				sessions.push({ id: deletion.id, projectId: deletion.project });
				deps.db
					.delete(memorySession)
					.where(eq(memorySession.id, deletion.id))
					.run();
			}
		}
	});
	return deps.raw.purge(projects, sessions).catch((error) => {
		// the records stay, so the next start tries the files again
		if (!(error instanceof MemoryLater)) throw error;
	});
}
