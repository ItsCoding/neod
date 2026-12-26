import { repositoryKey } from "@neo/shared";
import { and, eq, isNull, like } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import {
	memoryAnswer,
	memoryDevice,
	memoryProject,
	stack,
} from "../../db/schema.js";
import { saidByComputer } from "../installation.js";
import type { GithubKeys, GithubSecrets } from "./keys.js";

// Which repositories are asked about, and with which token. A stack's token goes only to the repository that stack is
// made from; no other secret of neod is looked at.

export interface GithubRepo {
	project: string;
	/** `owner/name`. */
	repository: string;
	owner: string;
}

export interface GithubToken {
	/** `key` or `stack:<id>`. */
	via: string;
	token: string;
}

const REPOSITORY =
	/^github\.com\/([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})$/;

/**
 * The GitHub repositories of the projects answered Yes that are not blocked. A computer's Yes does not count once it has
 * said No or "Only facts" over another connection.
 */
export function githubRepos(db: Db): GithubRepo[] {
	const said = db
		.select({
			project: memoryProject.id,
			key: memoryProject.repositoryKey,
			device: memoryDevice.id,
		})
		.from(memoryProject)
		.innerJoin(memoryAnswer, eq(memoryAnswer.projectId, memoryProject.id))
		.innerJoin(memoryDevice, eq(memoryDevice.id, memoryAnswer.deviceId))
		.where(
			and(
				eq(memoryAnswer.answer, "yes"),
				eq(memoryProject.blocked, false),
				isNull(memoryDevice.revokedAt),
				like(memoryProject.repositoryKey, "github.com/%"),
			),
		)
		.all();
	const found = new Map(
		said
			.filter((r) => saidByComputer(db, r.project, r.device) === "all")
			.map((r) => [r.project, r.key]),
	);
	return [...found]
		.flatMap(([project, key]) => {
			const [, owner, name] = REPOSITORY.exec(key ?? "") ?? [];
			return owner && name && !/^\.+$/.test(name)
				? [{ project, repository: `${owner}/${name}`, owner }]
				: [];
		})
		.sort((a, b) => a.repository.localeCompare(b.repository));
}

/** The git stacks that sign in with a token, made from this very repository. */
function stacksOf(db: Db, repository: string) {
	const wanted = `github.com/${repository}`.toLowerCase();
	return db
		.select({ id: stack.id, name: stack.name, source: stack.source })
		.from(stack)
		.where(eq(stack.sourceKind, "git"))
		.orderBy(stack.name)
		.all()
		.filter(({ source }) => {
			const { url, auth } = (source ?? {}) as { url?: unknown; auth?: unknown };
			return (
				auth === "token" &&
				typeof url === "string" &&
				repositoryKey(url)?.toLowerCase() === wanted
			);
		});
}

export const stackName = (db: Db, id: string): string | undefined =>
	db.select({ name: stack.name }).from(stack).where(eq(stack.id, id)).get()
		?.name;

/** In the order they are tried: the repository's stacks first, then the owner's own key. */
export function tokensFor(
	db: Db,
	secrets: GithubSecrets,
	keys: GithubKeys,
	repo: GithubRepo,
): GithubToken[] {
	const tokens = stacksOf(db, repo.repository).flatMap(({ id }) => {
		const token = secrets.get(`stack/${id}/git-token`)?.reveal();
		return token ? [{ via: `stack:${id}`, token }] : [];
	});
	const own = keys.get(repo.owner);
	if (own) tokens.push({ via: "key", token: own });
	return tokens;
}
