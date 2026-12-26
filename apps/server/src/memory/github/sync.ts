import type { MemoryGithubProblem, MemoryGithubStatus } from "@neo/shared";
import { and, eq, gte, isNotNull } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import {
	memoryCommit,
	memoryGithubRepo,
	memoryPr,
	memoryPrSeen,
	memorySession,
} from "../../db/schema.js";
import type { Activity } from "../activity/store.js";
import { createGithubClient, type GithubPull } from "./client.js";
import { createGithubKeys, type GithubSecrets } from "./keys.js";
import {
	type GithubRepo,
	type GithubToken,
	githubRepos,
	stackName,
	tokensFor,
} from "./repos.js";

// Asks GitHub about the pull requests of the repositories of memory projects, while the owner has it switched on. Kept of
// each: what the key's account opened and what a computer saw. Never handed to a computer.

const HALF_HOUR = 30 * 60_000;
const DAY = 24 * 60 * 60_000;
/** How far back a repository is asked the first time. */
const FIRST_MS = 30 * DAY;
/** How long after its last session or commit a repository counts as busy. */
const BUSY_MS = 14 * DAY;
const CHECK_NOW_MS = 60_000;
/** GitHub's clock and this server's need not agree. */
const SLACK_MS = 5 * 60_000;
const PAGES = 3;

export interface Github {
	status(): MemoryGithubStatus;
	setOn(on: boolean): void;
	setKey(owner: string, key: string): void;
	removeKey(owner: string): void;
	/** Asks about all of them now; at most once a minute. */
	checkNow(): Promise<void>;
	/** Asks about those that are due. */
	tick(): Promise<void>;
}

export function createGithub(deps: {
	db: Db;
	secrets: GithubSecrets;
	activity: Activity;
	/** Absent: nothing is ever asked (the mock host). */
	fetch?: typeof fetch;
	/** Whether the owner collects pull requests (Timeline's switch); while not, nothing is asked. */
	collected?(): boolean;
	clock: () => number;
	log?: (message: string, detail?: Record<string, unknown>) => void;
}): Github {
	const { db, secrets, activity, clock, log } = deps;
	const keys = createGithubKeys(db, secrets, clock);
	const client = deps.fetch && createGithubClient(deps.fetch, clock);
	let running: Promise<void> | undefined;
	let checkedNow = Number.NEGATIVE_INFINITY;

	const rowOf = (project: string) =>
		db
			.select()
			.from(memoryGithubRepo)
			.where(eq(memoryGithubRepo.projectId, project))
			.get();

	const save = (
		project: string,
		set: Partial<typeof memoryGithubRepo.$inferInsert>,
	) =>
		db
			.insert(memoryGithubRepo)
			.values({ projectId: project, ...set })
			.onConflictDoUpdate({ target: memoryGithubRepo.projectId, set })
			.run();

	/** Something happened there lately, or a pull request is open. */
	const busy = (project: string) => {
		const since = clock() - BUSY_MS;
		return Boolean(
			db
				.select({ at: memorySession.lastAt })
				.from(memorySession)
				.where(
					and(
						eq(memorySession.projectId, project),
						gte(memorySession.lastAt, since),
					),
				)
				.get() ??
				db
					.select({ at: memoryCommit.at })
					.from(memoryCommit)
					.where(
						and(
							eq(memoryCommit.projectId, project),
							gte(memoryCommit.at, since),
						),
					)
					.get() ??
				db
					.select({ at: memoryPr.number })
					.from(memoryPr)
					.where(
						and(eq(memoryPr.projectId, project), eq(memoryPr.state, "open")),
					)
					.get(),
		);
	};

	const due = (project: string) => {
		const row = rowOf(project);
		if (!row?.triedAt) return true;
		const every = row.problem || busy(project) ? HALF_HOUR : DAY;
		return clock() - row.triedAt >= every;
	};

	/** A computer told of a pull request since the list was last read: the list is read anew, changed or not. */
	const seenSince = (project: string, at: number) =>
		db
			.select({ number: memoryPrSeen.number })
			.from(memoryPrSeen)
			.where(
				and(
					eq(memoryPrSeen.projectId, project),
					gte(memoryPrSeen.receivedAt, at),
				),
			)
			.get() !== undefined;

	const wanted = (project: string) =>
		keys.state().on && githubRepos(db).some((r) => r.project === project);

	function keep(project: string, login: string, pulls: GithubPull[]) {
		const row = rowOf(project);
		const floor = row?.floor ?? 0;
		const since = Math.max(
			floor,
			row?.checkedAt ? row.checkedAt - SLACK_MS : clock() - FIRST_MS,
		);
		const known = new Set(
			db
				.select({ number: memoryPr.number })
				.from(memoryPr)
				.where(eq(memoryPr.projectId, project))
				.all()
				.map((pr) => pr.number),
		);
		for (const pull of pulls) {
			const own =
				pull.login?.toLowerCase() === login.toLowerCase() &&
				pull.updatedAt >= since &&
				pull.openedAt > floor;
			if (!own && !known.has(pull.number)) continue;
			activity.github.put(project, {
				number: pull.number,
				url: pull.url,
				title: pull.title,
				state: pull.mergedAt ? "merged" : pull.closedAt ? "closed" : "open",
				openedAt: pull.openedAt,
				mergedAt: pull.mergedAt,
				closedAt: pull.closedAt,
			});
		}
	}

	/** One repository with one token: kept, or why not. */
	async function ask(
		repo: GithubRepo,
		{ via, token }: GithubToken,
	): Promise<MemoryGithubProblem | null> {
		if (!client) return "unreachable";
		const id = keys.mac(token);
		const state = keys.state();
		if (state.refused[id] !== undefined) return "refused";
		if ((state.limited[id] ?? 0) > clock()) return "limited";
		const startedAt = clock();
		const failed = (
			answer:
				| { kind: "refused" }
				| { kind: "no-access" }
				| { kind: "unreachable" }
				| { kind: "limited"; until: number },
		): MemoryGithubProblem => {
			keys.change((next) => {
				if (answer.kind === "refused") next.refused[id] = clock();
				if (answer.kind === "limited") next.limited[id] = answer.until;
			});
			return answer.kind;
		};
		let login = state.logins[id];
		if (login === undefined) {
			const found = await client.user(token);
			if (found.kind === "same") return "unreachable";
			if (found.kind !== "ok") return failed(found);
			login = found.body;
			keys.change((next) => {
				next.logins[id] = found.body;
			});
		}
		const row = rowOf(repo.project);
		const etag =
			row?.via === via &&
			row.etag &&
			row.checkedAt &&
			!seenSince(repo.project, row.checkedAt)
				? row.etag
				: undefined;
		const pulls: GithubPull[] = [];
		let newEtag: string | null = null;
		const back = row?.checkedAt
			? row.checkedAt - SLACK_MS
			: startedAt - FIRST_MS;
		for (let page = 1; page <= PAGES; page++) {
			const answer = await client.pulls(
				token,
				repo.repository,
				page,
				page === 1 ? etag : undefined,
			);
			if (answer.kind === "same") {
				newEtag = etag ?? null;
				break;
			}
			if (answer.kind !== "ok") return failed(answer);
			if (page === 1) newEtag = answer.etag;
			pulls.push(...answer.body);
			const last = answer.body.at(-1);
			if (!answer.more || !last || last.updatedAt < back) break;
		}
		// the project may have gone or been closed while GitHub was asked
		if (!wanted(repo.project)) return null;
		keep(repo.project, login, pulls);
		save(repo.project, {
			via,
			etag: newEtag,
			checkedAt: startedAt,
			triedAt: startedAt,
			problem: null,
		});
		return null;
	}

	async function check(repo: GithubRepo) {
		let problem: MemoryGithubProblem = "no-key";
		for (const token of tokensFor(db, secrets, keys, repo)) {
			const found = await ask(repo, token);
			if (found === null) return;
			problem = found;
		}
		if (wanted(repo.project))
			save(repo.project, { problem, via: null, triedAt: clock() });
	}

	async function round(all: boolean) {
		if (!client || deps.collected?.() === false) return;
		for (const repo of githubRepos(db)) {
			if (!keys.state().on) return;
			if (all || due(repo.project)) await check(repo);
		}
	}

	/** One round at a time; a second asker waits for the one that runs. */
	const run = (all: boolean) => {
		running ??= round(all)
			.catch((error) => {
				log?.("memory: GitHub could not be asked", {
					code: (error as Error).name,
				});
			})
			.finally(() => {
				running = undefined;
			});
		return running;
	};

	/** Asked again at the next round, whatever was wrong. */
	const retryAll = () =>
		db
			.update(memoryGithubRepo)
			.set({ triedAt: null })
			.where(isNotNull(memoryGithubRepo.problem))
			.run();

	return {
		status() {
			const rows = new Map(
				db
					.select()
					.from(memoryGithubRepo)
					.all()
					.map((row) => [row.projectId, row]),
			);
			return {
				on: keys.state().on,
				keys: keys.list(),
				repos: githubRepos(db).map(({ project, repository }) => {
					const row = rows.get(project);
					const id = row?.via?.startsWith("stack:") ? row.via.slice(6) : null;
					const name = id === null ? undefined : stackName(db, id);
					return {
						repository,
						via: id !== null ? "stack" : row?.via === "key" ? "key" : null,
						...(name !== undefined && { stack: name }),
						...(row?.checkedAt && { checkedAt: row.checkedAt }),
						...(row?.problem && {
							problem: row.problem as MemoryGithubProblem,
						}),
					};
				}),
			};
		},
		setOn(on) {
			keys.change((next) => {
				next.on = on;
			});
		},
		setKey(owner, key) {
			keys.set(owner, key);
			retryAll();
		},
		removeKey(owner) {
			keys.remove(owner);
			db.update(memoryGithubRepo)
				.set({ via: null, etag: null, triedAt: null })
				.where(eq(memoryGithubRepo.via, "key"))
				.run();
		},
		async checkNow() {
			if (clock() - checkedNow < CHECK_NOW_MS) return;
			checkedNow = clock();
			await run(true);
		},
		tick: () => run(false),
	};
}
