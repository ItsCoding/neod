import type { MemoryTimelineEntry } from "@neo/shared";
import { and, eq } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import { memoryAnswer, memoryProject } from "../../db/schema.js";
import { mayWriteFrom } from "../pages/input.js";

// What of a session, a commit or a pull request may still go to a model: the answer its computer gives now decides, not the
// one it gave when it sent. Facts have their own check (`mayGo`); notes are the owner's.

/**
 * The entry as it may be given to a model: itself where all of it goes, a copy without its words where the computer now
 * says "Only facts", null where nothing of it goes. What no computer gave (GitHub's pull requests) always goes.
 */
export type Sendable = <T extends MemoryTimelineEntry>(entry: T) => T | null;

/** A blocked project answers No for every computer; one neod no longer knows counts as blocked. */
export const isBlocked = (db: Db, project: string): boolean =>
	db
		.select({ blocked: memoryProject.blocked })
		.from(memoryProject)
		.where(eq(memoryProject.id, project))
		.get()?.blocked !== false;

export function createSendable(db: Db): Sendable {
	const onlyFacts = (project: string, device: string) =>
		db
			.select({ answer: memoryAnswer.answer })
			.from(memoryAnswer)
			.where(
				and(
					eq(memoryAnswer.projectId, project),
					eq(memoryAnswer.deviceId, device),
					eq(memoryAnswer.answer, "facts"),
				),
			)
			.get() !== undefined;

	return (entry) => {
		if (entry.kind === "note" || entry.kind === "fact" || !entry.device)
			return entry;
		const { project, device } = entry;
		if (isBlocked(db, project) || !mayWriteFrom(db, project, device))
			return null;
		// which folder an entry came from is not kept: one that says "Only facts" counts for all of the computer's
		if (!onlyFacts(project, device)) return entry;
		if (entry.kind === "session") return { ...entry, title: "" };
		if (entry.kind === "commit")
			return { ...entry, subject: null, branch: null };
		return { ...entry, title: null, url: null };
	};
}
