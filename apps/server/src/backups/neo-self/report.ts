import { randomUUID } from "node:crypto";
import { lstat, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
	NEO_ITEM_ID,
	NEO_SELF_RESULT_FILE,
	NeoSelfSwapResult,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import { backupRun } from "../../db/schema.js";
import { mergeNotesFrom } from "../notes.js";

// After a restore of neo in place the neo that starts is the restored one (its database is the snapshot's), so the run that began in
// the old database is not there. The root swap leaves its result in a file next to the restored copies; the first start after it
// reads the file once, writes the run (or settles the old one, when the swap was undone or refused) and removes the file.

export interface ReportDeps {
	db: Db;
	restoredRoot: string;
	clock: () => number;
	onError?: (what: string, error: unknown) => void;
}

/**
 * The result that the swap left, looked at and left in place (null when there is none or it is not one). The restore job uses it to
 * hear that the swap was refused while neo, and the job with it, is still running.
 */
export async function peekSwapResult(
	restoredRoot: string,
): Promise<NeoSelfSwapResult | null> {
	const file = join(restoredRoot, NEO_SELF_RESULT_FILE);
	const info = await lstat(file).catch(() => null);
	if (!info?.isFile() || info.size > 16 * 1024) return null;
	try {
		return NeoSelfSwapResult.parse(JSON.parse(await readFile(file, "utf8")));
	} catch {
		return null;
	}
}

/** Records the result of the last swap as the restore run of neo. Returns the result that was reported, or null when there was none. */
export async function reportSelfRestore(
	d: ReportDeps,
): Promise<NeoSelfSwapResult | null> {
	const file = join(d.restoredRoot, NEO_SELF_RESULT_FILE);
	const info = await lstat(file).catch(() => null);
	if (!info?.isFile() || info.size > 16 * 1024) return null;
	let result: NeoSelfSwapResult;
	try {
		result = NeoSelfSwapResult.parse(JSON.parse(await readFile(file, "utf8")));
	} catch (error) {
		d.onError?.("the result of the restore of neod could not be read", error);
		await rm(file, { force: true });
		return null;
	}
	// The database is the restored one now: what the owner noted or chose after that backup is in the one that was replaced.
	const copy = result.ok ? result.meta?.preRestoreCopy : null;
	if (copy)
		try {
			if (!mergeNotesFrom(d.db, copy))
				throw new Error("the copy holds no notes");
		} catch (error) {
			d.onError?.(
				"the notes of backups could not be taken over from the database that was replaced",
				error,
			);
		}
	const good = result.ok && result.healthy;
	const id = result.meta?.runId ?? randomUUID();
	const startedAt = result.meta?.startedAt ?? result.at;
	const fields = {
		finishedAt: result.at,
		result: good ? ("succeeded" as const) : ("failed" as const),
		snapshotId: result.meta?.snapshotId ?? null,
		error: good ? null : result.message,
	};
	const existing = d.db
		.select({ id: backupRun.id })
		.from(backupRun)
		.where(eq(backupRun.id, id))
		.get();
	if (existing)
		d.db.update(backupRun).set(fields).where(eq(backupRun.id, id)).run();
	else
		d.db
			.insert(backupRun)
			.values({
				id,
				itemId: NEO_ITEM_ID,
				kind: "restore",
				trigger: "manual",
				startedAt,
				bytes: null,
				addedBytes: null,
				...fields,
			})
			.run();
	await rm(file, { force: true });
	return result;
}
