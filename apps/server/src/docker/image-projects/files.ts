import { join } from "node:path";
import { IMAGE_PROJECTS } from "@neo/shared";
import { StackFiles } from "../../stacks/files-snapshot.js";

/**
 * The snapshots of an image project's files: the stack files' machinery over another layout,
 * `<state>/.images/<project id>/files.git` (the state folder of a stack is `<state>/<stack id>`, so the two never meet).
 */
export function imageProjectFiles(
	stateRoot: string,
	clock: () => number,
): StackFiles {
	return new StackFiles({
		stateRoot,
		clock,
		repoDir: (id) => join(stateRoot, IMAGE_PROJECTS.FOLDER, id, "files.git"),
	});
}
