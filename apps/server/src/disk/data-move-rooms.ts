import { dataDiskPath, type JobView } from "@neo/shared";
import { isFinal } from "../jobs/store.js";
import type { Promised } from "../machines/rooms.js";
import type { DataMoveNote } from "../stacks/data/move.js";

/** The step of `stack.data-move` that fills the disk; after it everything is written. */
const COPY_STEP = /^Copy the data/;

/**
 * What the moves of apps' data still have to write, and where. Their notes say it: a move writes its own down right after it looked
 * whether there is room, before the app is stopped. One whose job is over writes nothing any more.
 */
export function promisedByDataMoves(
	notes: readonly DataMoveNote[],
	job: (id: string) => Pick<JobView, "state" | "progress" | "steps"> | null,
	dockerRoot = "/var/lib/docker",
): Promised[] {
	return notes.flatMap((note) => {
		const at = job(note.jobId);
		if (note.phase !== "copy" || !at || isFinal(at.state)) return [];
		const total = note.items.reduce((sum, i) => sum + i.bytes, 0);
		const copy = at.steps.find((s) => COPY_STEP.test(s.label));
		const written =
			copy?.state === "done"
				? total
				: copy?.state === "running"
					? (total * Math.min(Math.max(at.progress ?? 0, 0), 100)) / 100
					: 0;
		return [
			{
				dir: note.to === "system" ? dockerRoot : dataDiskPath(note.to),
				bytes: total - written,
			},
		];
	});
}
