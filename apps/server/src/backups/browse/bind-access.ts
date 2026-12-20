import { bindProblem } from "../docker/binds.js";
import type { DockerBackupService } from "../docker/service.js";
import { bindKeyOfRoot, stackRootOf } from "./access.js";

/**
 * Why the files of a stack's bind mount may not be shown, downloaded or restored now, or null. A backup made while the folder was an
 * ordinary one stays readable, but not once the rule says the folder is neo's own place (the state volume, neo's releases, a folder
 * neo.env moved there): what it holds may be secrets. Judged by the stack's bind mount of that key as it is now; a key the stack no
 * longer binds is an old backup of a folder the rule cannot name, and stays readable.
 */
export async function bindAccessProblem(
	restic: Pick<DockerBackupService, "bindsOf" | "bindEnv">,
	stackName: string,
	path: string,
): Promise<string | null> {
	const root = stackRootOf(path);
	const key = root ? bindKeyOfRoot(root) : null;
	if (!key) return null;
	let bound: { source: string; key: string } | undefined;
	try {
		bound = (await restic.bindsOf(stackName)).find((b) => b.key === key);
	} catch {
		return null;
	}
	if (!bound) return null;
	const problem = bindProblem(bound.source, restic.bindEnv());
	return problem ? `${bound.source}: ${problem}` : null;
}
