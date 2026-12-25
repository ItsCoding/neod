import { readdir, stat, statfs } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
	importSourceOf,
	MEMORY_LATEST_MAX,
	MEMORY_LIST_MAX,
	type MemoryAnswer,
	type MemoryComputer,
	type MemoryConversation,
	type MemoryHeldBack,
	type MemoryOverview,
	type MemoryPlatform,
	type MemoryProjectComputer,
	type MemoryProjectComputers,
	type MemoryProjectDetail,
	type MemoryProjectSummary,
	type MemorySessionPage,
	type MemorySessionSummary,
	type MemoryStorage,
	type MemoryViewRow,
	NeoError,
} from "@neo/shared";
import { and, asc, desc, eq, gt, lt, or, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import {
	memoryAnswer,
	memoryDevice,
	memoryGrant,
	memoryProject,
	memorySession,
} from "../db/schema.js";
import type { MemoryExport } from "./export.js";
import { allHeldBack } from "./installation.js";
import type { Keep } from "./keep.js";
import type { MemoryLocations } from "./location.js";
import { leftBehind, type RawStore } from "./raw-store.js";

// What the Memory app reads. Counts and lists come from the database alone; only a conversation opens a session's file.

/** Rows of one page of a conversation, and how many characters end a page early. */
const PAGE_ROWS = 200;
const PAGE_CHARS = 1_500_000;

export interface MemoryViews {
	overview(): MemoryOverview;
	projects(): MemoryProjectSummary[];
	project(id: string): MemoryProjectDetail;
	sessions(project: string, cursor?: string): MemorySessionPage;
	computers(): MemoryComputer[];
	conversation(session: string, from: number): Promise<MemoryConversation>;
	/** The row a moment of the session opens at: the first from then on, else the last. */
	place(session: string, at: number): Promise<number | null>;
	storage(): Promise<MemoryStorage>;
}

const NO_INDEX: Pick<MemoryStorage, "index" | "rebuildPercent"> = {
	rebuildPercent: null,
	index: {
		model: { state: "missing", doneBytes: 0, totalBytes: 0 },
		rowsLeft: 0,
		meaningLeft: 0,
		meaningTotal: 0,
		secondsLeft: null,
		paused: "unavailable",
		setAside: 0,
	},
};

export function createViews(deps: {
	db: Db;
	raw: Pick<RawStore, "read" | "moveProgress">;
	places: Pick<MemoryLocations, "state" | "nasFolder">;
	keep: Pick<Keep, "months">;
	exporter: Pick<MemoryExport, "percent">;
	/** The raw folder on neod's disk and the index's. */
	dirs: { raw: string; index: string };
	/** The folders a computer could not look through (`Projects.tooLarge`). */
	tooLarge?: () => { projectId: string; deviceId: string }[];
	/** The folders of which a computer holds something back (`Projects.waits`). */
	waits?: () => { projectId: string; deviceId: string }[];
	/** What the indexer says; absent where this server has no search index. */
	index?: () => Pick<MemoryStorage, "index" | "rebuildPercent">;
}): MemoryViews {
	const { db, raw, places } = deps;

	/** What is stored, per project and computer. */
	const stored = () =>
		db
			.select({
				projectId: memorySession.projectId,
				deviceId: memorySession.deviceId,
				sessions: sql<number>`count(*)`,
				bytes: sql<number>`sum(${memorySession.bytes})`,
				startedAt: sql<number>`min(${memorySession.startedAt})`,
				lastAt: sql<number>`max(${memorySession.lastAt})`,
			})
			.from(memorySession)
			.where(gt(memorySession.rows, 0))
			.groupBy(memorySession.projectId, memorySession.deviceId)
			.all();
	type Stored = ReturnType<typeof stored>;
	const sum = (list: Stored) => ({
		sessions: list.reduce((n, s) => n + s.sessions, 0),
		bytes: list.reduce((n, s) => n + s.bytes, 0),
	});

	type Entry = typeof memoryAnswer.$inferSelect;
	/** A computer with several folders in a project: what lets it send shows. */
	const ORDER: (MemoryAnswer | null)[] = ["yes", "facts", "later", "no", null];
	function part(
		device: string,
		entries: Entry[],
		have: Stored,
		blocked: boolean,
		held: MemoryHeldBack | undefined,
	): MemoryProjectComputer {
		const own = entries
			.filter((e) => e.deviceId === device)
			.sort((a, b) => ORDER.indexOf(a.answer) - ORDER.indexOf(b.answer));
		const first = own[0];
		return {
			device,
			answer: blocked ? "no" : (first?.answer ?? null),
			older: first?.older ?? null,
			folder: own.find((e) => e.folder !== null)?.folder ?? null,
			...sum(have.filter((s) => s.deviceId === device)),
			keepPending: own.some((e) => e.keepPending),
			...(held && { heldBack: held }),
		};
	}

	function summaries(only?: string): MemoryProjectSummary[] {
		const projects = db
			.select()
			.from(memoryProject)
			.orderBy(asc(memoryProject.createdAt), asc(memoryProject.id))
			.all();
		const entries = db.select().from(memoryAnswer).all();
		const have = stored();
		const held = new Map(
			allHeldBack(db).map(({ device, project, answer, at }) => [
				`${project} ${device}`,
				{ answer, at },
			]),
		);
		return projects
			.filter((p) => only === undefined || p.id === only)
			.map((p) => {
				const mine = entries.filter((e) => e.projectId === p.id);
				const sessions = have.filter((s) => s.projectId === p.id);
				const devices = [
					...new Set([...mine, ...sessions].map((x) => x.deviceId)),
				].sort();
				return {
					id: p.id,
					name: p.name,
					repository: p.repositoryKey,
					blocked: p.blocked,
					sameRepositoryAs:
						p.repositoryKey === null
							? null
							: (projects.find(
									(o) => o.id !== p.id && o.repositoryKey === p.repositoryKey,
								)?.id ?? null),
					computers: devices
						.slice(0, MEMORY_LIST_MAX)
						.map((d) =>
							part(d, mine, sessions, p.blocked, held.get(`${p.id} ${d}`)),
						),
					...sum(sessions),
					lastAt:
						sessions.length === 0
							? null
							: Math.max(...sessions.map((s) => s.lastAt)),
				};
			});
	}

	const waits = (c: MemoryProjectComputer) => c.answer === null;
	/** Waiting for an answer first, then the last delivery. */
	const projects = () =>
		summaries()
			.sort(
				(a, b) =>
					Number(b.computers.some(waits)) - Number(a.computers.some(waits)) ||
					(b.lastAt ?? 0) - (a.lastAt ?? 0) ||
					a.name.localeCompare(b.name),
			)
			.slice(0, MEMORY_LIST_MAX);

	const summaryOfSession = (
		s: typeof memorySession.$inferSelect,
	): MemorySessionSummary => ({
		id: s.id,
		title: s.title,
		device: s.deviceId,
		startedAt: s.startedAt,
		lastAt: s.lastAt,
		rows: s.rows,
		bytes: s.bytes,
	});

	/** Newest first; the cursor is the last one of the page before. */
	function sessionPage(project: string, cursor?: string): MemorySessionPage {
		let after: SQL | undefined;
		if (cursor !== undefined) {
			const [, at, id] =
				/^(\d{1,16}):([A-Za-z0-9_-]{1,100})$/.exec(cursor) ?? [];
			if (!at || !id) throw new NeoError("INVALID", "Not a page of sessions");
			after = or(
				lt(memorySession.lastAt, Number(at)),
				and(eq(memorySession.lastAt, Number(at)), lt(memorySession.id, id)),
			);
		}
		const found = db
			.select()
			.from(memorySession)
			.where(
				and(
					eq(memorySession.projectId, project),
					gt(memorySession.rows, 0),
					after,
				),
			)
			.orderBy(desc(memorySession.lastAt), desc(memorySession.id))
			.limit(MEMORY_LATEST_MAX + 1)
			.all();
		const page = found.slice(0, MEMORY_LATEST_MAX);
		const last = page.at(-1);
		return {
			sessions: page.map(summaryOfSession),
			next:
				found.length > page.length && last ? `${last.lastAt}:${last.id}` : null,
		};
	}

	const known = (project: string) => {
		const [found] = summaries(project);
		if (!found) throw new NeoError("NOT_FOUND", "No such project");
		return found;
	};

	/** The file system of a folder, or of the nearest one above that is made. */
	async function freeBytes(path: string): Promise<number | null> {
		for (let at = path; ; at = dirname(at))
			try {
				const { bsize, bavail } = await statfs(at);
				return bsize * bavail;
			} catch (error) {
				const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
				if (!missing || dirname(at) === at) return null;
			}
	}
	async function bytesBelow(dir: string): Promise<number> {
		const names = await readdir(dir, { recursive: true }).catch(() => []);
		let total = 0;
		for (const name of names) {
			const info = await stat(join(dir, name)).catch(() => null);
			if (info?.isFile()) total += info.size;
		}
		return total;
	}

	return {
		overview() {
			const list = summaries();
			const have = stored();
			const about = (
				is: (c: MemoryProjectComputer) => boolean,
			): MemoryProjectComputers[] =>
				list
					.flatMap((p) => {
						const devices = p.computers.filter(is).map((c) => c.device);
						return devices.length === 0
							? []
							: [{ project: p.id, name: p.name, devices }];
					})
					.slice(0, MEMORY_LIST_MAX);
			return {
				...sum(have),
				projects: new Set(have.map((s) => s.projectId)).size,
				computers: db
					.select()
					.from(memoryDevice)
					.all()
					.filter((d) => d.revokedAt === null).length,
				oldestAt:
					have.length === 0 ? null : Math.min(...have.map((s) => s.startedAt)),
				waiting: about(waits),
				keepOrDelete: about((c) => c.keepPending),
			};
		},
		projects,
		project(id) {
			return { ...known(id), latest: sessionPage(id).sessions };
		},
		sessions(project, cursor) {
			known(project);
			return sessionPage(project, cursor);
		},
		computers() {
			const have = stored();
			const entries = db
				.select()
				.from(memoryAnswer)
				.innerJoin(memoryProject, eq(memoryProject.id, memoryAnswer.projectId))
				.all();
			const grants = db.select().from(memoryGrant).all();
			const held = allHeldBack(db);
			return (
				db
					.select()
					.from(memoryDevice)
					.orderBy(asc(memoryDevice.createdAt), asc(memoryDevice.id))
					.all()
					// what stands for a service of imported web chats is no computer
					.filter((d) => !importSourceOf(d.id))
					.map((d) => ({
						id: d.id,
						name: d.name,
						platform: d.platform as MemoryPlatform,
						createdAt: d.createdAt,
						lastSeenAt: d.lastSeenAt,
						waiting: d.waiting,
						sends: [
							...new Set(
								entries
									.filter(
										(e) =>
											e.memory_answer.deviceId === d.id &&
											e.memory_answer.answer === "yes" &&
											!e.memory_project.blocked &&
											d.revokedAt === null,
									)
									.map((e) => e.memory_project.id),
							),
						].slice(0, MEMORY_LIST_MAX),
						granted: grants
							.filter((g) => g.deviceId === d.id)
							.map((g) => g.projectId)
							.slice(0, MEMORY_LIST_MAX),
						removedAt: d.revokedAt,
						...sum(have.filter((s) => s.deviceId === d.id)),
						...(held.some((h) => h.device === d.id) && {
							heldBack: held
								.filter((h) => h.device === d.id)
								.slice(0, MEMORY_LIST_MAX)
								.map(({ project, answer, at }) => ({ project, answer, at })),
						}),
					}))
					// a removed computer is listed while something it sent is stored
					.filter((c) => c.removedAt === null || c.sessions > 0)
					.slice(0, MEMORY_LIST_MAX)
			);
		},
		async conversation(session, from) {
			const found = db
				.select()
				.from(memorySession)
				.where(and(eq(memorySession.id, session), gt(memorySession.rows, 0)))
				.get();
			if (!found) throw new NeoError("NOT_FOUND", "No such conversation");
			const rows: MemoryViewRow[] = [];
			let chars = 0;
			for (const row of await raw.read(found, from, PAGE_ROWS)) {
				chars += row.text.length + (row.output?.length ?? 0);
				if (rows.length > 0 && chars > PAGE_CHARS) break;
				rows.push({ ...row, number: from + rows.length });
			}
			const next = from + rows.length;
			return {
				session: found.id,
				title: found.title,
				project: found.projectId,
				device: found.deviceId,
				startedAt: found.startedAt,
				lastAt: found.lastAt,
				rows,
				next: rows.length > 0 && next <= found.rows ? next : null,
			};
		},
		async place(session, at) {
			const found = db
				.select()
				.from(memorySession)
				.where(and(eq(memorySession.id, session), gt(memorySession.rows, 0)))
				.get();
			if (!found) return null;
			const rows = await raw.read(found, 1, found.rows);
			const index = rows.findIndex((row) => row.at >= at);
			return index < 0 ? rows.length || null : index + 1;
		},

		async storage() {
			const have = stored();
			const { at, moving } = places.state();
			const progress = raw.moveProgress();
			const total = sum(have);
			const left = leftBehind(db);
			const named = (folders: { projectId: string; deviceId: string }[]) =>
				folders.flatMap(({ projectId, deviceId }) => {
					const project = db
						.select({ name: memoryProject.name })
						.from(memoryProject)
						.where(eq(memoryProject.id, projectId))
						.get();
					const computer = db
						.select({ name: memoryDevice.name, gone: memoryDevice.revokedAt })
						.from(memoryDevice)
						.where(eq(memoryDevice.id, deviceId))
						.get();
					return project && computer && computer.gone === null
						? [{ project: project.name, computer: computer.name }]
						: [];
				});
			const tooLarge = named(deps.tooLarge?.() ?? []);
			const waits = named(deps.waits?.() ?? []);
			return {
				...total,
				...(left ? { left } : {}),
				...(tooLarge.length > 0 ? { tooLarge } : {}),
				...(waits.length > 0 ? { waits } : {}),
				projects: new Set(have.map((s) => s.projectId)).size,
				indexBytes: await bytesBelow(deps.dirs.index),
				freeBytes: await freeBytes(deps.dirs.raw),
				nasFolder: places.nasFolder(),
				settings: { keepMonths: deps.keep.months(), location: at.location },
				move: progress
					? { ...progress, running: true }
					: moving
						? {
								to: moving.location,
								doneBytes: 0,
								totalBytes: total.bytes,
								running: false,
							}
						: null,
				...(deps.index?.() ?? NO_INDEX),
				exportPercent: deps.exporter.percent(),
			};
		},
	};
}
