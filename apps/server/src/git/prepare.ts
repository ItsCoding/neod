import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Db } from "../db/open.js";
import type { SecretStore } from "../secrets/store.js";
import type { GitPrepare, GitRestore } from "../stacks/job-deps.js";
import { type StackRoots, stackLayout } from "../stacks/layout.js";
import { DeployKeys } from "./deploy-key.js";
import { spawnGit } from "./git.js";
import { GitSource, type GitSourceDeps, restoreCheckout } from "./source.js";

/** The `git` of the deploy job (card 3.5's seam): clone or fetch, then check out the commit. */
export function createGitPrepare(deps: {
	db: Db;
	secrets: SecretStore;
	roots: StackRoots;
	clock: () => number;
	tmpDir?: string;
	/** Seams for tests. */
	source?: Partial<Pick<GitSourceDeps, "exec" | "scan" | "pin">>;
}): GitPrepare {
	const tmp = () => deps.tmpDir ?? tmpdir();
	const keys = new DeployKeys(deps.db, deps.secrets, deps.clock, tmp);
	const source = new GitSource({
		db: deps.db,
		secrets: deps.secrets,
		keys,
		clock: deps.clock,
		tmpDir: tmp,
		...deps.source,
	});
	return async (row, ctx, target) => {
		if (row.source.kind !== "git")
			throw new Error("this stack has no git source");
		const layout = stackLayout(deps.roots, row);
		return source.prepare(
			{
				url: row.source.url,
				branch: row.source.branch,
				auth: row.source.auth,
				allowLan: row.source.allowLan,
				owner: { kind: "stack", stackId: row.id },
				stackId: row.id,
				projectDir: layout.projectDir,
				gitDir: layout.gitDir ?? join(layout.neoDir, "git"),
				composeFile: layout.composeFile,
			},
			ctx,
			{ commit: target.commit ?? undefined, keep: target.keep ?? null },
		);
	};
}

/** The deploy job's way back (G1-6 C-5): the project folder of a stopped deploy goes back to the deployed commit. */
export function createGitRestore(deps: {
	roots: StackRoots;
	/** A seam for tests. */
	exec?: GitSourceDeps["exec"];
}): GitRestore {
	// local only: no key, no server, no database
	return async (row, ctx, commit) => {
		if (row.source.kind !== "git") return;
		const layout = stackLayout(deps.roots, row);
		if (!layout.gitDir) return;
		await restoreCheckout(
			deps.exec ?? spawnGit,
			layout.projectDir,
			layout.gitDir,
			commit,
			ctx.log,
		);
	};
}
