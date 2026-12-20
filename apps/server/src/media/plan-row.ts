import { lstat, readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { assertNoLink } from "./binds.js";
import { inOwnFolder } from "./folders.js";
import type { MediaRow } from "./store.js";
import { type DirEntry, type MovePlan, planMove } from "./tidy-plan.js";

/** The entries of a folder on the host, as the move planner wants them (links are not followed). */
export async function listing(dir: string): Promise<DirEntry[]> {
	const out: DirEntry[] = [];
	for (const name of await readdir(dir)) {
		const st = await lstat(join(dir, name));
		out.push({
			name,
			isSymlink: st.isSymbolicLink(),
			isDir: st.isDirectory(),
		});
	}
	return out;
}

export type RowPlan =
	| { ok: true; plan: MovePlan; dirHost: string; movieName: string }
	| { ok: false; reason: string };

const message = (e: unknown): string =>
	e instanceof Error ? e.message : String(e);

/**
 * Plans "Move into own folder" for one stored movie from what is on the host now: refused when the path passes through a link, the
 * movie is gone or already in its own folder, or the planner refuses it. Nothing is changed.
 */
export async function planRow(row: MediaRow): Promise<RowPlan> {
	const abs = join(row.bindHost, row.relPath);
	const dirHost = dirname(abs);
	const movieName = basename(abs);
	try {
		await assertNoLink(row.bindHost, row.relPath);
	} catch (e) {
		return { ok: false, reason: message(e) };
	}
	let entries: DirEntry[];
	try {
		entries = await listing(dirHost);
	} catch (e) {
		return { ok: false, reason: `the folder cannot be read (${message(e)})` };
	}
	if (!entries.some((e) => e.name === movieName))
		return { ok: false, reason: "the movie is gone" };
	if (
		inOwnFolder(
			movieName,
			basename(dirHost),
			entries.map((e) => e.name),
		)
	)
		return { ok: false, reason: "it is already in its own folder" };
	const plan = planMove(movieName, entries);
	return plan.ok
		? { ok: true, plan, dirHost, movieName }
		: { ok: false, reason: plan.reason };
}
