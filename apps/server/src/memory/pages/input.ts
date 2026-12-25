import type { Db } from "../../db/open.js";
import { answersFor, saidByComputer } from "../installation.js";

/**
 * Whether what a computer gave about a project may still be sent: it answers yes or only facts for it, and no for no folder
 * of it, as drawing does, over every connection it had. A computer with no answer left is a no.
 */
export function mayWriteFrom(db: Db, project: string, device: string): boolean {
	const answers = answersFor(db, project, device);
	return (
		(answers.includes("yes") || answers.includes("facts")) &&
		saidByComputer(db, project, device) !== "nothing"
	);
}
