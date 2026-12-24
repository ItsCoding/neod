// I-1 (review 1): the paths a rollback must never touch because a container may have them bind-mounted right now. The
// deployed revision's snapshot lines are not enough: its snapshot may be missing, and a newer revision whose deploy failed
// after Start may be what runs. So the set is the union of
// - the live-data lines of every involved revision's snapshot (the target, the deployed one, every newer one),
// - the bind sources of those revisions' compose texts and of the compose file in the folder now,
// - the bind sources of the model that runs (`frozen.json`, and `frozen.next.json` of a deploy in flight), and
// - the panel mounts of the stack.
// Over-protecting only leaves files alone; under-protecting deletes live data.
import { readFileSync } from "node:fs";
import { readCapped } from "../backups/takeout/result-file.js";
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

/** What a resolved model file binds; null for one that is not there or cannot be read, which says nothing about its binds. */
export const readModelBinds = (path: string): string[] | null => {
	const text = readText(path);
	if (text === null) return null;
	try {
		return bindSourcesOf(JSON.parse(text));
	} catch {
		return null;
	}
};

/** What a resolved model file binds; none for one that is not there or cannot be read. */
export const modelBinds = (path: string): string[] =>
	readModelBinds(path) ?? [];

export interface ProtectInput {
	files: StackFiles;
	store: StackStore;
	db: Db;
	row: StackRow;
	layout: StackLayout;
	/** The revision the rollback goes back to. */
	targetRev: number;
}

/** The revisions that may be running when a rollback goes to `targetRev`: it, the deployed one and every newer one. */
const involvedIn = (store: StackStore, row: StackRow, targetRev: number) => {
	const lowest = Math.min(targetRev, row.deployedRev ?? targetRev);
	return store.revisions(row.id, 1000).filter((r) => r.rev >= lowest);
};

/**
 * What this server knows of the paths a rollback of a stack on another box leaves alone: what the compose files of the
 * involved revisions bind, and the copies whose lines the box adds (it has them, and the files that are there now).
 */
export function protectedForBox(o: {
	store: StackStore;
	row: StackRow;
	/** The paths the stack has on its box. */
	layout: StackLayout;
	targetRev: number;
}): { keep: string[]; protect: string[] } {
	const involved = involvedIn(o.store, o.row, o.targetRev);
	return {
		keep: bindExclusions(
			o.layout.projectDir,
			involved.flatMap((r) =>
				composeTextBindSources(r.composeText, o.layout.composeDir),
			),
		),
		protect: involved.flatMap((r) => (r.filesCommit ? [r.filesCommit] : [])),
	};
}

/**
 * On the box: the paths a restore there leaves alone. `keep` and `protect` come from the server; the compose file in the
 * folder now and the models that run (or are about to) are read here. Call it before the compose file is replaced.
 */
export async function protectedOnBox(o: {
	files: StackFiles;
	id: string;
	layout: StackLayout;
	keep: string[];
	protect: string[];
}): Promise<string[]> {
	const lines = new Set<string>(o.keep);
	for (const commit of o.protect) {
		try {
			for (const path of await o.files.excluded(o.id, commit)) lines.add(path);
		} catch {
			// a copy that is not there gives no lines; the compose texts still speak
		}
	}
	const current = await readCapped(o.layout.composeFile);
	for (const path of bindExclusions(o.layout.projectDir, [
		...(current === null
			? []
			: composeTextBindSources(current, o.layout.composeDir)),
		...modelBinds(o.layout.frozen),
		...modelBinds(o.layout.frozenNext),
	]))
		lines.add(path);
	return [...lines].sort();
}

/** The paths (relative to the project folder, `.` for all of it) a rollback to `targetRev` leaves alone. */
export async function protectedPaths(input: ProtectInput): Promise<string[]> {
	const { files, store, db, row, layout } = input;
	const involved = involvedIn(store, row, input.targetRev);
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
	// a plain file only: the app may write in its folder
	const current = await readCapped(layout.composeFile);
	if (current !== null)
		sources.push(...composeTextBindSources(current, layout.composeDir));
	sources.push(...modelBinds(layout.frozen), ...modelBinds(layout.frozenNext));
	sources.push(...panelMountsOf(db, row.id).map((m) => m.source));
	for (const path of bindExclusions(layout.projectDir, sources))
		lines.add(path);
	return [...lines].sort();
}
