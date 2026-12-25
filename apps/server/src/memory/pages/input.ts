import { and, eq } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import { memoryAnswer } from "../../db/schema.js";
import { saidByComputer } from "../installation.js";

/**
 * Whether what a computer gave about a project may still be sent: it answers yes or only facts for it, and no for no folder
 * of it, as drawing does, and has not said No since over another connection. A computer with no answer left is a no.
 */
export function mayWriteFrom(db: Db, project: string, device: string): boolean {
	const answers = db
		.select({ answer: memoryAnswer.answer })
		.from(memoryAnswer)
		.where(
			and(
				eq(memoryAnswer.projectId, project),
				eq(memoryAnswer.deviceId, device),
			),
		)
		.all()
		.map((row) => row.answer);
	return (
		!answers.includes("no") &&
		(answers.includes("yes") || answers.includes("facts")) &&
		saidByComputer(db, project, device) !== "nothing"
	);
}
