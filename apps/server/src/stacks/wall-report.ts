import { readFileSync } from "node:fs";
import type { WallOffReason, WallState } from "@neo/host";
import { z } from "zod";
import { writeFileAtomic } from "./compose-file.js";

// What the running neod found out about the limit on what Compose may open, for `neo docker wall-check`: neod runs in a unit of
// its own, which can refuse what a shell is allowed, so only its own answer counts. The file is in the unit's runtime folder
// (RuntimeDirectory=neo), which goes when neod stops.

export const WALL_REPORT = "/run/neo/compose-wall.json";

const REASONS = [
	"off",
	"no-tool",
	"old-tool",
	"sandbox",
	"kernel",
	"no-effect",
	"failed",
] as const satisfies readonly WallOffReason[];

const Report = z.object({
	on: z.boolean(),
	why: z.enum(REASONS).optional(),
	at: z.number(),
});

export function writeWallReport(
	path: string,
	state: WallState,
	at: number,
): void {
	writeFileAtomic(
		path,
		JSON.stringify({
			on: state.on,
			...(state.on ? {} : { why: state.why }),
			at,
		}),
		{ mode: 0o600, dirMode: 0o711 },
	);
}

/** Null when no running neod has said anything (or what is there cannot be read). */
export function readWallReport(
	path: string,
): { state: WallState; at: number } | null {
	try {
		const report = Report.parse(JSON.parse(readFileSync(path, "utf8")));
		return {
			state: report.on
				? { on: true }
				: { on: false, why: report.why ?? "failed" },
			at: report.at,
		};
	} catch {
		return null;
	}
}
