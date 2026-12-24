import { MemoryLocation, NeoError } from "@neo/shared";
import { z } from "zod";
import { defineJob } from "../jobs/service.js";
import { MemoryLater } from "./errors.js";
import type { RawStore } from "./raw-store.js";

// Moving the stored conversations to the NAS or back, as a job of the server process (it needs the database and the keys).
// Cancelling it or stopping neod ends the copying; the owner's Stop then calls the move off (`stopMove`), a restart goes on.

const WHERE = { nas: "the NAS", disk: "neod's disk" } as const;

export function createMoveJob(raw: Pick<RawStore, "moveTo">) {
	return defineJob({
		kind: "memory.move",
		params: z.strictObject({ to: MemoryLocation }),
		steps: () => ["Move the conversations"],
		target: ({ to }) => WHERE[to],
		inProcess: true,
		async run(ctx) {
			const { to } = ctx.params;
			ctx.step(0, "running");
			try {
				const left = await raw.moveTo(
					to,
					({ doneBytes, totalBytes }) =>
						ctx.progress(
							Math.floor((doneBytes * 100) / (totalBytes || 1)),
							`Moving to ${WHERE[to]}`,
						),
					ctx.signal,
				);
				// numbers only: no name of a file
				if (left.files > 0)
					ctx.log(
						`${left.files} ${left.files === 1 ? "file" : "files"} (${left.bytes} bytes) unknown to neod stayed on the old place`,
					);
				ctx.step(0, "done");
				return left;
			} catch (error) {
				if (!(error instanceof MemoryLater)) throw error;
				throw new NeoError(
					"UNAVAILABLE",
					`${to === "nas" ? "The NAS" : "A disk"} did not take everything; nothing is lost, start the move again`,
				);
			}
		},
	});
}
