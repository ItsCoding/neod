import { createHash } from "node:crypto";
import type { MemoryAnswer } from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { memoryAnswer, memoryDevice, memoryProject } from "../db/schema.js";
import type { Given } from "./search.js";

// A computer that is connected again is a new one to neod. It keeps a random id of its installation, of which neod has the
// hash with each of its connections. Connections of one hash are one computer for one purpose, holding back: its newest No,
// "Only facts" or block for a project holds for what any of them sent there. Nothing else goes from one to another: no
// access, no grant, no fact counts as another's own, and a removed access stays removed.

/** What neod keeps of an installation's id. */
export const installationHash = (id: string) =>
	createHash("sha256").update(id).digest("hex");

/** This connection is of the installation of `hash`; those it was linked with come along, so that no link is lost. */
export function link(db: Db, device: string, hash: string): void {
	db.transaction(() => {
		const had = db
			.select({ installation: memoryDevice.installation })
			.from(memoryDevice)
			.where(eq(memoryDevice.id, device))
			.get();
		if (!had || had.installation === hash) return;
		db.update(memoryDevice)
			.set({ installation: hash })
			.where(
				had.installation === null
					? eq(memoryDevice.id, device)
					: eq(memoryDevice.installation, had.installation),
			)
			.run();
	});
}

const STRICT = { yes: 0, facts: 1, no: 2 } as const;

/**
 * The answer that counts for what a connection sends now: its own `own`, held back by what its computer said since over any
 * connection. A later Yes there gives it back; nothing there gives more than `own`.
 */
export function answerInForce(
	db: Db,
	project: string,
	device: string,
	own: MemoryAnswer | null,
): MemoryAnswer | null {
	if (own !== "yes" && own !== "facts") return own;
	const said = saidByComputer(db, project, device);
	if (said === "nothing") return "no";
	return said === "facts" ? "facts" : own;
}

/**
 * What the computer that `device` is a connection of holds back of what `device` sent into `project`, by all its
 * connections: its block, else its newest yes, "Only facts" or no there. A folder of one connection is the folder of the
 * same id of another, whichever project neod put it in. Never more than "all": the connection's own answers count besides.
 */
export function saidByComputer(db: Db, project: string, device: string): Given {
	const installation = db
		.select({ installation: memoryDevice.installation })
		.from(memoryDevice)
		.where(eq(memoryDevice.id, device))
		.get()?.installation;
	if (!installation) return "all";
	const entries = db
		.select({
			project: memoryAnswer.projectId,
			folder: memoryAnswer.localId,
			answer: memoryAnswer.answer,
			at: memoryAnswer.decidedAt,
			blocked: memoryProject.blocked,
		})
		.from(memoryAnswer)
		.innerJoin(memoryDevice, eq(memoryDevice.id, memoryAnswer.deviceId))
		.innerJoin(memoryProject, eq(memoryProject.id, memoryAnswer.projectId))
		.where(eq(memoryDevice.installation, installation))
		.all();
	const folders = new Set(
		entries.filter((e) => e.project === project).map((e) => e.folder),
	);
	const there = entries.filter(
		(e) => e.project === project || folders.has(e.folder),
	);
	if (there.some((e) => e.blocked)) return "nothing";
	const [newest] = there
		.flatMap(({ answer, at }) =>
			answer === "yes" || answer === "facts" || answer === "no"
				? [{ answer, at: at ?? 0 }]
				: [],
		)
		.sort((a, b) => b.at - a.at || STRICT[b.answer] - STRICT[a.answer]);
	if (newest?.answer === "no") return "nothing";
	return newest?.answer === "facts" ? "facts" : "all";
}
