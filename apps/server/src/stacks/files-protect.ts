// I-1 (review 1): the paths a rollback must never touch because a container may have them bind-mounted right now. The
// deployed revision's snapshot lines are not enough: its snapshot may be missing, and a newer revision whose deploy failed
// after Start may be what runs. So the set is the union of
// - the live-data lines of every involved revision's snapshot (the target, the deployed one, every newer one),
// - the bind sources of those revisions' compose texts and of the compose file in the folder now,
// - the bind sources of the model that runs (`frozen.json`, and `frozen.next.json` of a deploy in flight), and
// - the panel mounts of the stack.
// Over-protecting only leaves files alone; under-protecting deletes live data.
import { readFileSync } from "node:fs";
import type { Db } from "../db/open.js";
import {
	bindExclusions,
	bindSourcesOf,
	composeTextBindSources,
} from "./files-set.js";
import type { StackFiles } from "./files-snapshot.js";
import type { StackLayout } from "./layout.js";
import { panelMountsOf } from "./mounts.js";
import type { StackRow, StackStore } from "./store.js";

const readText = (path: string): string | null => {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return null;
	}
};

const modelBinds = (path: string): string[] => {
	const text = readText(path);
	if (text === null) return [];
	try {
		return bindSourcesOf(JSON.parse(text));
	} catch {
		return [];
	}
};

export interface ProtectInput {
	files: StackFiles;
	store: StackStore;
	db: Db;
	row: StackRow;
	layout: StackLayout;
	/** The revision the rollback goes back to. */
	targetRev: number;
}

/** The paths (relative to the project folder, `.` for all of it) a rollback to `targetRev` leaves alone. */
export async function protectedPaths(input: ProtectInput): Promise<string[]> {
	const { files, store, db, row, layout } = input;
	const lowest = Math.min(input.targetRev, row.deployedRev ?? input.targetRev);
	const involved = store.revisions(row.id, 1000).filter((r) => r.rev >= lowest);
	const lines = new Set<string>();
	const sources: string[] = [];
	for (const revision of involved) {
		if (revision.filesCommit) {
			try {
				for (const path of await files.excluded(row.id, revision.filesCommit))
					lines.add(path);
			} catch {
				// a snapshot that cannot be read gives no lines; the compose text below still speaks
			}
		}
		sources.push(
			...composeTextBindSources(revision.composeText, layout.composeDir),
		);
	}
	const current = readText(layout.composeFile);
	if (current !== null)
		sources.push(...composeTextBindSources(current, layout.composeDir));
	sources.push(...modelBinds(layout.frozen), ...modelBinds(layout.frozenNext));
	sources.push(...panelMountsOf(db, row.id).map((m) => m.source));
	for (const path of bindExclusions(layout.projectDir, sources))
		lines.add(path);
	return [...lines].sort();
}
