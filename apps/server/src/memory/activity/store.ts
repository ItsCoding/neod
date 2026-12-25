import {
	createCipheriv,
	createDecipheriv,
	randomBytes,
	randomUUID,
} from "node:crypto";
import {
	type MemoryActivityEvent,
	type MemoryDelete,
	type MemoryLimitWindow,
	type MemoryPrAction,
	NeoError,
	removeSecrets,
} from "@neo/shared";
import {
	and,
	asc,
	eq,
	gte,
	inArray,
	isNotNull,
	isNull,
	lt,
	lte,
	or,
	type SQL,
	sql,
} from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import type { Db } from "../../db/open.js";
import {
	memoryActivityLoss,
	memoryCommit,
	memoryCount,
	memoryCountBatch,
	memoryGithubRepo,
	memoryLimit,
	memoryNote,
	memoryPr,
	memoryProject,
	memoryPrSeen,
	memorySession,
	memoryUsage,
} from "../../db/schema.js";
import { ofComputers } from "../import/devices.js";
import type { FactKeys } from "../keys.js";

// What computers report about their work: tokens, limit readings, commits and pull requests, and the owner's notes. Subjects,
// branches, titles and notes are sealed with the project's activity key; nothing of them is ever logged or put in an error.

const NONCE = 12;
const TAG = 16;

/** `from` is taken, `to` is left. */
export interface ActivityRange {
	from: number;
	to: number;
	project?: string;
	device?: string;
}

export interface ActivityFrom {
	device: string;
	project: string;
	/** Claude Code's session id. */
	session: string;
	/** False for an "Only facts" folder: numbers only. */
	full: boolean;
}

export interface StoredSession {
	/** The stored conversation; null for a session known from its usage alone. */
	id: string | null;
	session: string;
	project: string;
	device: string;
	title: string;
	startedAt: number;
	lastAt: number;
	tokens: number;
}

export interface StoredCommit {
	/** When neod got it. */
	receivedAt: number;
	project: string;
	device: string;
	session: string | null;
	sha: string;
	/** A hash of the author's address. */
	author: string;
	/** The author time. */
	at: number;
	/** Which one of that author's commits of that second. */
	nth: number;
	added: number;
	removed: number;
	files: number;
	subject: string | null;
	branch: string | null;
	byClaude: boolean;
}

export interface StoredPrEvent {
	/** When neod got it. */
	receivedAt: number;
	project: string;
	number: number;
	action: MemoryPrAction;
	at: number;
	device: string | null;
	session: string | null;
	url: string | null;
	title: string | null;
	/** What GitHub said last; null where it was not asked. */
	state: MemoryPrState | null;
}

export type MemoryPrState = "open" | "merged" | "closed";

/** One pull request as GitHub told of it. */
export interface GithubPr {
	number: number;
	url: string;
	title: string;
	state: MemoryPrState;
	openedAt: number;
	mergedAt: number | null;
	closedAt: number | null;
}

export interface StoredUsage {
	/** When neod got it. */
	receivedAt: number;
	device: string;
	project: string;
	session: string;
	at: number;
	model: string;
	agent: boolean;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	/** What this request added to the estimated cost; null where no price is known. */
	cost: number | null;
}

export interface StoredCount {
	device: string;
	hour: number;
	model: string;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export interface StoredLimit {
	device: string;
	window: MemoryLimitWindow;
	at: number;
	percent: number;
	resetsAt: number | null;
	account: string;
}

export interface StoredNote {
	id: string;
	project: string | null;
	at: number;
	text: string;
}

export interface Activity {
	add(
		from: ActivityFrom,
		events: MemoryActivityEvent[],
	): { stored: number; known: number };
	sessions(range: ActivityRange): StoredSession[];
	commits(range: ActivityRange): StoredCommit[];
	prs(range: ActivityRange): StoredPrEvent[];
	usage(range: ActivityRange): StoredUsage[];
	/** The token sums of folders answered No. A project filter leaves nothing: they know none. */
	counts(range: ActivityRange): StoredCount[];
	limits(since: number): StoredLimit[];
	/** A computer says its queue was too full to keep this many reports. */
	lost(device: string, count: number): void;
	/** How many each computer could not keep, of those it told of since then. */
	losses(since: number): { device: string; count: number }[];
	/** What GitHub said; the title is sealed like a commit's subject. */
	github: {
		put(project: string, pr: GithubPr): void;
		/** Those opened, merged or closed in the range. */
		list(range: ActivityRange): (GithubPr & { project: string })[];
	};
	notes: {
		add(project: string | null, at: number, text: string): string;
		list(range: ActivityRange): StoredNote[];
		delete(id: string): void;
	};
	/** Deletes what `what` names and was there at `before`. */
	remove(what: MemoryDelete, before: number): void;
	removeCounts(before: number, device?: string): void;
	/**
	 * What `from` reported goes to `into`, sealed again with its key: two projects of one repository become one
	 * (`projects.ts`). What `into` has already stays as it is. `from`'s key goes; its row is the caller's.
	 */
	move(from: string, into: string): void;
	/** A forgotten project: its rows and its key. */
	forget(project: string): void;
	/** Everything kept, one JSON value a line, subjects, titles and notes readable. */
	exportLines(): Generator<string>;
}

const EXPORT_PAGE = 1000;
const EVER = { from: 0, to: Number.MAX_SAFE_INTEGER };

function seal(key: Buffer, aad: string, content: unknown): Buffer {
	const nonce = randomBytes(NONCE);
	const cipher = createCipheriv("aes-256-gcm", key, nonce, {
		authTagLength: TAG,
	});
	cipher.setAAD(Buffer.from(aad));
	return Buffer.concat([
		nonce,
		cipher.update(JSON.stringify(content), "utf8"),
		cipher.final(),
		cipher.getAuthTag(),
	]);
}

function unseal<T>(
	key: Buffer | null,
	aad: string,
	sealed: Buffer | null,
): T | null {
	if (!key || !sealed || sealed.length < NONCE + TAG) return null;
	try {
		const decipher = createDecipheriv(
			"aes-256-gcm",
			key,
			sealed.subarray(0, NONCE),
			{ authTagLength: TAG },
		);
		decipher.setAAD(Buffer.from(aad));
		decipher.setAuthTag(sealed.subarray(sealed.length - TAG));
		return JSON.parse(
			Buffer.concat([
				decipher.update(sealed.subarray(NONCE, sealed.length - TAG)),
				decipher.final(),
			]).toString("utf8"),
		) as T;
	} catch {
		return null;
	}
}

const clean = (text: string | undefined) =>
	text === undefined ? undefined : removeSecrets(text).text;

const commitAad = (project: string, at: number, author: string, nth: number) =>
	`commit:${project}:${at}:${author}:${nth}`;
const noteAad = (id: string) => `note:${id}`;
const prAad = (project: string, number: number) => `pr:${project}:${number}`;

export function createActivity(deps: {
	db: Db;
	keys: FactKeys;
	clock: () => number;
}): Activity {
	const { db, keys, clock } = deps;

	const within = (
		range: ActivityRange,
		at: SQLiteColumn,
		project: SQLiteColumn,
		device?: SQLiteColumn,
	) =>
		and(
			gte(at, range.from),
			lt(at, range.to),
			range.project === undefined ? undefined : eq(project, range.project),
			range.device === undefined || !device
				? undefined
				: eq(device, range.device),
		);

	function add(
		from: ActivityFrom,
		events: MemoryActivityEvent[],
	): { stored: number; known: number } {
		const now = clock();
		const { device, project, session, full } = from;
		const key =
			full && events.some((event) => event.type === "commit")
				? keys.ensure(project)
				: null;
		let stored = 0;
		let known = 0;
		const took = (changes: number) => {
			if (changes > 0) stored += 1;
			else known += 1;
		};
		db.transaction(() => {
			for (const event of events) {
				const at = Math.min(event.at, now);
				if (event.type === "usage")
					took(
						db
							.insert(memoryUsage)
							.values({
								deviceId: device,
								session,
								key: event.key,
								projectId: project,
								at,
								model: event.model,
								agent: event.agent,
								input: event.input,
								output: event.output,
								cacheRead: event.cacheRead,
								cacheWrite: event.cacheWrite,
								cost: event.cost ?? null,
								receivedAt: now,
							})
							.onConflictDoNothing()
							.run().changes,
					);
				else if (event.type === "limit")
					took(
						db
							.insert(memoryLimit)
							.values({
								deviceId: device,
								window: event.window,
								at,
								account: event.account,
								percent: event.percent,
								resetsAt: event.resetsAt ?? null,
							})
							.onConflictDoNothing()
							.run().changes,
					);
				else if (event.type === "commit") {
					const where = and(
						eq(memoryCommit.projectId, project),
						eq(memoryCommit.at, at),
						eq(memoryCommit.author, event.author),
						eq(memoryCommit.nth, event.nth),
					);
					const content = {
						subject: clean(event.subject),
						branch: clean(event.branch),
					};
					const sealed =
						key &&
						(content.subject !== undefined || content.branch !== undefined)
							? seal(
									key,
									commitAad(project, at, event.author, event.nth),
									content,
								)
							: null;
					const have = db.select().from(memoryCommit).where(where).get();
					const numbers = {
						sha: event.sha,
						added: event.added,
						removed: event.removed,
						files: event.files,
					};
					if (!have) {
						db.insert(memoryCommit)
							.values({
								projectId: project,
								author: event.author,
								nth: event.nth,
								deviceId: device,
								session,
								at,
								...numbers,
								sealed,
								byClaude: event.byClaude,
								receivedAt: now,
							})
							.run();
						took(1);
					} else {
						// Under another id it was rewritten and replaces the earlier one. A second sight of the same one may
						// know more: that Claude made it, or its subject.
						const rewritten = have.sha !== event.sha;
						const more = {
							...(rewritten ? numbers : {}),
							...(event.byClaude && !have.byClaude ? { byClaude: true } : {}),
							...(sealed && (rewritten || !have.sealed) ? { sealed } : {}),
						};
						if (Object.keys(more).length > 0)
							db.update(memoryCommit).set(more).where(where).run();
						took(rewritten ? 1 : 0);
					}
				} else {
					const url = full ? (event.url ?? null) : null;
					db.insert(memoryPr)
						.values({ projectId: project, number: event.number, url })
						.onConflictDoNothing()
						.run();
					if (url)
						db.update(memoryPr)
							.set({ url })
							.where(
								and(
									eq(memoryPr.projectId, project),
									eq(memoryPr.number, event.number),
									isNull(memoryPr.url),
								),
							)
							.run();
					took(
						db
							.insert(memoryPrSeen)
							.values({
								projectId: project,
								number: event.number,
								action: event.action,
								at,
								deviceId: device,
								session,
								receivedAt: now,
							})
							.onConflictDoNothing()
							.run().changes,
					);
				}
			}
		});
		return { stored, known };
	}

	function usage(range: ActivityRange): StoredUsage[] {
		return db
			.select()
			.from(memoryUsage)
			.where(
				within(
					range,
					memoryUsage.at,
					memoryUsage.projectId,
					memoryUsage.deviceId,
				),
			)
			.orderBy(asc(memoryUsage.at), asc(memoryUsage.key))
			.all()
			.map(({ deviceId, projectId, key, ...row }) => ({
				device: deviceId,
				project: projectId,
				...row,
			}));
	}

	function sessions(range: ActivityRange): StoredSession[] {
		const id = (device: string, project: string, session: string) =>
			JSON.stringify([device, project, session]);
		const spent = new Map<
			string,
			{ row: StoredUsage; first: number; last: number; tokens: number }
		>();
		for (const row of usage(range)) {
			const key = id(row.device, row.project, row.session);
			const tokens = row.input + row.output + row.cacheRead + row.cacheWrite;
			const have = spent.get(key);
			if (!have) spent.set(key, { row, first: row.at, last: row.at, tokens });
			else {
				have.last = row.at;
				have.tokens += tokens;
			}
		}
		const found: StoredSession[] = db
			.select()
			.from(memorySession)
			.where(
				and(
					// imported web chats are no work of the timeline
					ofComputers(),
					lt(memorySession.startedAt, range.to),
					gte(memorySession.lastAt, range.from),
					range.project === undefined
						? undefined
						: eq(memorySession.projectId, range.project),
					range.device === undefined
						? undefined
						: eq(memorySession.deviceId, range.device),
				),
			)
			.all()
			.map((s) => {
				const key = id(s.deviceId, s.projectId, s.externalId);
				const tokens = spent.get(key)?.tokens ?? 0;
				spent.delete(key);
				return {
					id: s.id,
					session: s.externalId,
					project: s.projectId,
					device: s.deviceId,
					title: s.title,
					startedAt: s.startedAt,
					lastAt: s.lastAt,
					tokens,
				};
			});
		for (const { row, first, last, tokens } of spent.values())
			found.push({
				id: null,
				session: row.session,
				project: row.project,
				device: row.device,
				title: "",
				startedAt: first,
				lastAt: last,
				tokens,
			});
		return found.sort((a, b) => a.startedAt - b.startedAt);
	}

	function commits(range: ActivityRange): StoredCommit[] {
		return db
			.select()
			.from(memoryCommit)
			.where(
				within(
					range,
					memoryCommit.at,
					memoryCommit.projectId,
					memoryCommit.deviceId,
				),
			)
			.orderBy(asc(memoryCommit.at), asc(memoryCommit.sha))
			.all()
			.map((row) => {
				const content = unseal<{ subject?: string; branch?: string }>(
					keys.get(row.projectId),
					commitAad(row.projectId, row.at, row.author, row.nth),
					row.sealed,
				);
				return {
					project: row.projectId,
					device: row.deviceId,
					session: row.session,
					sha: row.sha,
					author: row.author,
					at: row.at,
					nth: row.nth,
					added: row.added,
					removed: row.removed,
					files: row.files,
					subject: content?.subject ?? null,
					branch: content?.branch ?? null,
					byClaude: row.byClaude,
					receivedAt: row.receivedAt,
				};
			});
	}

	function prs(range: ActivityRange): StoredPrEvent[] {
		return db
			.select({ seen: memoryPrSeen, pr: memoryPr })
			.from(memoryPrSeen)
			.innerJoin(
				memoryPr,
				and(
					eq(memoryPr.projectId, memoryPrSeen.projectId),
					eq(memoryPr.number, memoryPrSeen.number),
				),
			)
			.where(
				within(
					range,
					memoryPrSeen.at,
					memoryPrSeen.projectId,
					memoryPrSeen.deviceId,
				),
			)
			.orderBy(asc(memoryPrSeen.at), asc(memoryPrSeen.number))
			.all()
			.map(({ seen, pr }) => ({
				project: seen.projectId,
				number: seen.number,
				action: seen.action as MemoryPrAction,
				at: seen.at,
				device: seen.deviceId,
				session: seen.session,
				receivedAt: seen.receivedAt,
				url: pr.url,
				title: titleOf(pr),
				state: pr.state as MemoryPrState | null,
			}));
	}

	const titleOf = (pr: {
		projectId: string;
		number: number;
		sealedTitle: Buffer | null;
	}) =>
		unseal<string>(
			keys.get(pr.projectId),
			prAad(pr.projectId, pr.number),
			pr.sealedTitle,
		);

	const github: Activity["github"] = {
		put(project, pr) {
			const told = {
				url: pr.url,
				sealedTitle: seal(
					keys.ensure(project),
					prAad(project, pr.number),
					removeSecrets(pr.title).text,
				),
				state: pr.state,
				openedAt: pr.openedAt,
				mergedAt: pr.mergedAt,
				closedAt: pr.closedAt,
				fetchedAt: clock(),
			};
			db.insert(memoryPr)
				.values({ projectId: project, number: pr.number, ...told })
				.onConflictDoUpdate({
					target: [memoryPr.projectId, memoryPr.number],
					set: told,
				})
				.run();
		},
		list(range) {
			const inRange = (at: SQLiteColumn) =>
				and(gte(at, range.from), lt(at, range.to));
			return db
				.select()
				.from(memoryPr)
				.where(
					and(
						isNotNull(memoryPr.fetchedAt),
						range.project === undefined
							? undefined
							: eq(memoryPr.projectId, range.project),
						or(
							inRange(memoryPr.openedAt),
							inRange(memoryPr.mergedAt),
							inRange(memoryPr.closedAt),
						),
					),
				)
				.all()
				.map((row) => ({
					project: row.projectId,
					number: row.number,
					url: row.url ?? "",
					title: titleOf(row) ?? "",
					state: row.state as MemoryPrState,
					openedAt: row.openedAt ?? 0,
					mergedAt: row.mergedAt,
					closedAt: row.closedAt,
				}));
		},
	};

	function counts(range: ActivityRange): StoredCount[] {
		if (range.project !== undefined) return [];
		return db
			.select()
			.from(memoryCount)
			.where(
				and(
					gte(memoryCount.hour, range.from),
					lt(memoryCount.hour, range.to),
					range.device === undefined
						? undefined
						: eq(memoryCount.deviceId, range.device),
				),
			)
			.orderBy(asc(memoryCount.hour))
			.all()
			.map(({ deviceId, ...row }) => ({ device: deviceId, ...row }));
	}

	const notes: Activity["notes"] = {
		add(project, at, text) {
			if (
				project !== null &&
				!db
					.select({ id: memoryProject.id })
					.from(memoryProject)
					.where(eq(memoryProject.id, project))
					.get()
			)
				throw new NeoError("NOT_FOUND", "No such project");
			const id = randomUUID();
			db.insert(memoryNote)
				.values({
					id,
					projectId: project,
					at,
					sealed: seal(keys.ensure(project), noteAad(id), text),
					createdAt: clock(),
				})
				.run();
			return id;
		},
		list(range) {
			return db
				.select()
				.from(memoryNote)
				.where(within(range, memoryNote.at, memoryNote.projectId))
				.orderBy(asc(memoryNote.at))
				.all()
				.flatMap((row) => {
					const text = unseal<string>(
						keys.get(row.projectId),
						noteAad(row.id),
						row.sealed,
					);
					return text === null
						? []
						: [{ id: row.id, project: row.projectId, at: row.at, text }];
				});
		},
		delete(id) {
			db.delete(memoryNote).where(eq(memoryNote.id, id)).run();
		},
	};

	function removeCounts(before: number, device?: string) {
		db.delete(memoryCount)
			.where(
				and(
					lte(memoryCount.hour, before),
					device === undefined ? undefined : eq(memoryCount.deviceId, device),
				),
			)
			.run();
		db.delete(memoryCountBatch)
			.where(
				and(
					lte(memoryCountBatch.day, before),
					device === undefined
						? undefined
						: eq(memoryCountBatch.deviceId, device),
				),
			)
			.run();
	}

	/** A pull request no computer saw any more and GitHub never told of. */
	const dropUnseenPrs = (project?: SQL) =>
		db
			.delete(memoryPr)
			.where(
				and(
					project,
					isNull(memoryPr.fetchedAt),
					sql`not exists (select 1 from ${memoryPrSeen} where ${memoryPrSeen.projectId} = ${memoryPr.projectId} and ${memoryPrSeen.number} = ${memoryPr.number})`,
				),
			)
			.run();

	function removeRows(
		before: number,
		project: string | undefined,
		devices: string[] | undefined,
	) {
		const of = (
			at: SQLiteColumn,
			projectColumn: SQLiteColumn,
			device: SQLiteColumn,
		) =>
			and(
				lte(at, before),
				project === undefined ? undefined : eq(projectColumn, project),
				devices === undefined ? undefined : inArray(device, devices),
			);
		db.delete(memoryUsage)
			.where(of(memoryUsage.at, memoryUsage.projectId, memoryUsage.deviceId))
			.run();
		db.delete(memoryCommit)
			.where(of(memoryCommit.at, memoryCommit.projectId, memoryCommit.deviceId))
			.run();
		db.delete(memoryPrSeen)
			.where(of(memoryPrSeen.at, memoryPrSeen.projectId, memoryPrSeen.deviceId))
			.run();
		dropUnseenPrs(
			project === undefined ? undefined : eq(memoryPr.projectId, project),
		);
	}

	/** Everything of one project, or (null) of all of them: pull requests told by GitHub too, and the notes. */
	function removeWhole(before: number, project: string | undefined) {
		removeRows(before, project, undefined);
		db.delete(memoryPr)
			.where(
				and(
					project === undefined ? undefined : eq(memoryPr.projectId, project),
					sql`(${memoryPr.fetchedAt} is null or ${memoryPr.fetchedAt} <= ${Number.isFinite(before) ? before : Number.MAX_SAFE_INTEGER})`,
				),
			)
			.run();
		// the row stays, so that GitHub does not bring back what was opened before this
		db.update(memoryGithubRepo)
			.set({
				floor: Math.min(before, clock()),
				etag: null,
				checkedAt: null,
				triedAt: null,
				problem: null,
			})
			.where(
				project === undefined
					? undefined
					: eq(memoryGithubRepo.projectId, project),
			)
			.run();
		db.delete(memoryNote)
			.where(
				and(
					lte(memoryNote.createdAt, before),
					project === undefined ? undefined : eq(memoryNote.projectId, project),
				),
			)
			.run();
	}

	function remove(what: MemoryDelete, before: number) {
		db.transaction(() => {
			switch (what.by) {
				case "project":
					if (what.devices) removeRows(before, what.project, what.devices);
					else removeWhole(before, what.project);
					return;
				case "device":
					removeRows(before, undefined, [what.device]);
					removeCounts(before, what.device);
					db.delete(memoryActivityLoss)
						.where(
							and(
								lte(memoryActivityLoss.at, before),
								eq(memoryActivityLoss.deviceId, what.device),
							),
						)
						.run();
					db.delete(memoryLimit)
						.where(
							and(
								lte(memoryLimit.at, before),
								eq(memoryLimit.deviceId, what.device),
							),
						)
						.run();
					return;
				case "everything":
					removeWhole(before, undefined);
					removeCounts(before);
					db.delete(memoryActivityLoss)
						.where(lte(memoryActivityLoss.at, before))
						.run();
					db.delete(memoryLimit).where(lte(memoryLimit.at, before)).run();
					return;
				// By age only conversations go: the numbers and the notes stay.
				case "age":
					return;
			}
		});
	}

	function lost(device: string, count: number) {
		db.insert(memoryActivityLoss)
			.values({ deviceId: device, at: clock(), count })
			.onConflictDoUpdate({
				target: [memoryActivityLoss.deviceId, memoryActivityLoss.at],
				set: { count: sql`${memoryActivityLoss.count} + ${count}` },
			})
			.run();
	}

	const losses = (since: number) =>
		db
			.select({
				device: memoryActivityLoss.deviceId,
				count: sql<number>`sum(${memoryActivityLoss.count})`,
			})
			.from(memoryActivityLoss)
			.where(gte(memoryActivityLoss.at, since))
			.groupBy(memoryActivityLoss.deviceId)
			.orderBy(asc(memoryActivityLoss.deviceId))
			.all();

	const limits = (since: number): StoredLimit[] =>
		db
			.select()
			.from(memoryLimit)
			.where(gte(memoryLimit.at, since))
			.orderBy(asc(memoryLimit.at))
			.all()
			.map(({ deviceId, window, ...row }) => ({
				device: deviceId,
				window: window as MemoryLimitWindow,
				...row,
			}));

	function* exportLines() {
		const line = (type: string, value: object) =>
			JSON.stringify({ type, ...value });
		for (let offset = 0; ; offset += EXPORT_PAGE) {
			const rows = db
				.select()
				.from(memoryUsage)
				.orderBy(asc(memoryUsage.at), asc(memoryUsage.key))
				.limit(EXPORT_PAGE)
				.offset(offset)
				.all();
			for (const row of rows) yield line("usage", row);
			if (rows.length < EXPORT_PAGE) break;
		}
		for (const row of limits(0)) yield line("limit", row);
		for (const row of commits(EVER)) yield line("commit", row);
		for (const row of prs(EVER)) yield line("pr", row);
		for (const row of github.list(EVER)) yield line("githubPr", row);
		for (const row of counts(EVER)) yield line("count", row);
		for (const row of notes.list(EVER)) yield line("note", row);
	}

	function move(from: string, into: string) {
		/** Sealed for `into` with `aad`; null where nothing was sealed or it cannot be opened. */
		const again = (sealed: Buffer | null, was: string, is: string) => {
			const content = unseal<unknown>(keys.get(from), was, sealed);
			return content === null ? null : seal(keys.ensure(into), is, content);
		};
		db.transaction(() => {
			db.update(memoryUsage)
				.set({ projectId: into })
				.where(eq(memoryUsage.projectId, from))
				.run();
			// two computers of one repository report the same commits and pull requests
			for (const row of db
				.select()
				.from(memoryCommit)
				.where(eq(memoryCommit.projectId, from))
				.all())
				db.insert(memoryCommit)
					.values({
						...row,
						projectId: into,
						sealed: again(
							row.sealed,
							commitAad(from, row.at, row.author, row.nth),
							commitAad(into, row.at, row.author, row.nth),
						),
					})
					.onConflictDoNothing()
					.run();
			for (const row of db
				.select()
				.from(memoryPr)
				.where(eq(memoryPr.projectId, from))
				.all())
				db.insert(memoryPr)
					.values({
						...row,
						projectId: into,
						sealedTitle: again(
							row.sealedTitle,
							prAad(from, row.number),
							prAad(into, row.number),
						),
					})
					.onConflictDoNothing()
					.run();
			for (const row of db
				.select()
				.from(memoryPrSeen)
				.where(eq(memoryPrSeen.projectId, from))
				.all())
				db.insert(memoryPrSeen)
					.values({ ...row, projectId: into })
					.onConflictDoNothing()
					.run();
			for (const row of db
				.select()
				.from(memoryGithubRepo)
				.where(eq(memoryGithubRepo.projectId, from))
				.all())
				db.insert(memoryGithubRepo)
					.values({ ...row, projectId: into })
					.onConflictDoNothing()
					.run();
			for (const row of db
				.select()
				.from(memoryNote)
				.where(eq(memoryNote.projectId, from))
				.all()) {
				const sealed = again(row.sealed, noteAad(row.id), noteAad(row.id));
				// one that cannot be opened stays behind and goes with its project
				if (sealed)
					db.update(memoryNote)
						.set({ projectId: into, sealed })
						.where(eq(memoryNote.id, row.id))
						.run();
			}
			keys.remove(from);
		});
	}

	return {
		add,
		move,
		sessions,
		exportLines,
		limits,
		lost,
		losses,
		github,
		commits,
		prs,
		usage,
		counts,
		notes,
		remove,
		removeCounts,
		forget(project) {
			remove({ by: "project", project }, Number.MAX_SAFE_INTEGER);
			keys.remove(project);
		},
	};
}
