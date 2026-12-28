import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

// How far the last run of sorting in got and what it spent, beside the list of decisions, in the folder no backup holds. A
// database that a restore or an older copy brought back is behind it: its run waits for a click and counts what was spent.

const Mark = z.strictObject({
	run: z.string(),
	/** Counted up with every change of the run. */
	seq: z.number().int(),
	cost: z.number().int().nonnegative(),
	/** The most the batch that is out can cost, not yet in `cost`. */
	out: z.number().int().nonnegative(),
});
export type SortMark = z.infer<typeof Mark>;

export interface SortRecord {
	/** Undefined: there is none, or it cannot be read. */
	read(): SortMark | undefined;
	write(mark: SortMark): void;
}

export function createSortRecord(dir: string): SortRecord {
	const path = join(dir, "sort.json");
	return {
		read() {
			try {
				return Mark.parse(JSON.parse(readFileSync(path, "utf8")));
			} catch {
				return undefined;
			}
		},
		write(mark) {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			const part = `${path}.part`;
			writeFileSync(part, JSON.stringify(mark), { mode: 0o600 });
			renameSync(part, path);
		},
	};
}
