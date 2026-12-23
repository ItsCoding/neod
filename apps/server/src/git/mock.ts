import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import type { GitPrepare, GitRestore } from "../stacks/job-deps.js";
import { type StackRoots, stackLayout } from "../stacks/layout.js";
import { type GitSource, NOTHING_DEPLOYED_LINE } from "./source.js";

/**
 * The mock host's git (development and the end-to-end specs): with `NEO_MOCK_GIT_COMPOSE` set, every repository holds one
 * commit whose compose file is that text. No git runs and nothing is fetched. A real host never sees it.
 */
const COMMIT = "1a2b3c4d5e".repeat(4);

export const mockGitCompose = (
	env: Record<string, string | undefined>,
): string | null =>
	env.NEO_HOST === "mock" ? env.NEO_MOCK_GIT_COMPOSE || null : null;

export function mockGitPrepare(roots: StackRoots, compose: string): GitPrepare {
	return async (row, ctx) => {
		const layout = stackLayout(roots, row);
		mkdirSync(layout.projectDir, { recursive: true });
		writeFileSync(layout.composeFile, compose);
		ctx.log(`git: checked out ${COMMIT.slice(0, 12)}`);
		return { commit: COMMIT };
	};
}

export function mockGitRestore(roots: StackRoots): GitRestore {
	return async (row, ctx, commit) => {
		if (commit !== null) return;
		rmSync(stackLayout(roots, row).composeFile, { force: true });
		ctx.log(NOTHING_DEPLOYED_LINE);
	};
}

export const mockGitSource = (): GitSource =>
	({
		head: async () => COMMIT,
		testAccess: async () => ({
			ok: true,
			head: COMMIT.slice(0, 7),
			error: null,
		}),
	}) as unknown as GitSource;
