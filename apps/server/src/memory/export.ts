import { Readable } from "node:stream";
import { setImmediate as breathe } from "node:timers/promises";
import {
	importSourceOf,
	type MemoryFact,
	type MemoryKeepMonths,
	type MemoryPage,
} from "@neo/shared";
import { asc, gt } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { writeAudit } from "../auth/audit.js";
import { type ZipItem, zipStream } from "../backups/browse/tar-zip.js";
import type { Db } from "../db/open.js";
import {
	memoryAnswer,
	memoryDevice,
	memoryGrant,
	memoryProject,
	memorySession,
} from "../db/schema.js";
import { type FilesGateDeps, gate } from "../files/gate.js";
import { Tickets } from "../files/tickets.js";
import type { Activity } from "./activity/store.js";
import { MemoryLater } from "./errors.js";
import type { Facts } from "./facts/store.js";
import type { MemoryLocations } from "./location.js";
import type { OffPage } from "./pages/store.js";
import type { RawStore } from "./raw-store.js";
import type { RunningNotes } from "./running/store.js";

// "Export everything": one zip with `memory/index.json` (computers, projects, sessions) and one file of JSON lines per
// session, one line per row. It is made while it is downloaded: nothing of it is ever written to neod's disk. It holds every
// conversation in clear text, so it needs the password (a critical call hands out a one-time ticket for the download).

/** Rows of one read of a session's file. */
const PAGE = 500;

export interface MemoryExport {
	/**
	 * Starts an export. Throws `MemoryLater` when the conversations cannot be reached now. A session that cannot be read
	 * later on breaks the stream off, so the download fails instead of lacking it.
	 */
	open(): Promise<{ name: string; body: AsyncGenerator<Buffer> }>;
	/** How far the export that runs is, or null. */
	percent(): number | null;
	/** A ticket for one download by this session, good for a minute. */
	ticket(session: string): string;
	redeem(session: string, ticket: string): boolean;
}

const time = (ms: number) => new Date(ms).toISOString();
const json = async function* (value: unknown) {
	yield Buffer.from(`${JSON.stringify(value, null, "\t")}\n`, "utf8");
};

export function createExport(deps: {
	db: Db;
	raw: Pick<RawStore, "read">;
	places: Pick<MemoryLocations, "state" | "root">;
	clock: () => number;
	keepMonths: () => MemoryKeepMonths;
	/** What computers reported, and the owner's notes: one JSON value a line. */
	activity?: Pick<Activity, "exportLines">;
	/** The facts with their history; what waits of "Only facts" sessions is no part of an export. */
	facts?: Pick<Facts, "list">;
	/** Running notes and the summaries of sessions, as a model wrote them. */
	running?: Pick<RunningNotes, "all">;
	/** Memory's written pages; absent while Notes is off. */
	pages?: {
		rows(): { id: string }[];
		read(id: string): MemoryPage | null;
		off(page: string): Pick<OffPage, "id" | "by" | "how">[];
	};
}): MemoryExport {
	const { db, raw, places, clock } = deps;
	const tickets = new Tickets<true>({ clock });
	let running: { done: number; total: number } | null = null;

	function contents() {
		const sessions = db
			.select()
			.from(memorySession)
			.where(gt(memorySession.rows, 0))
			.orderBy(
				asc(memorySession.projectId),
				asc(memorySession.startedAt),
				asc(memorySession.id),
			)
			.all();
		const answers = db.select().from(memoryAnswer).all();
		const grants = db.select().from(memoryGrant).all();
		const file = (s: (typeof sessions)[number]) =>
			`sessions/${s.projectId}/${s.id}.jsonl`;
		const index = {
			version: 1,
			exportedAt: time(clock()),
			settings: {
				keepMonths: deps.keepMonths(),
				location: places.state().at.location,
			},
			computers: db
				.select()
				.from(memoryDevice)
				.all()
				// what stands for a service of imported web chats is no computer
				.filter((d) => !importSourceOf(d.id))
				.map((d) => ({
					id: d.id,
					name: d.name,
					platform: d.platform,
					addedAt: time(d.createdAt),
					removedAt: d.revokedAt === null ? null : time(d.revokedAt),
				})),
			projects: db
				.select()
				.from(memoryProject)
				.all()
				.map((p) => ({
					id: p.id,
					name: p.name,
					repository: p.repositoryKey,
					blocked: p.blocked,
					computers: answers
						.filter((a) => a.projectId === p.id)
						.map((a) => ({
							id: a.deviceId,
							answer: a.answer,
							folder: a.folder,
						})),
					alsoVisibleTo: grants
						.filter((g) => g.projectId === p.id)
						.map((g) => g.deviceId),
				})),
			sessions: sessions.map((s) => ({
				id: s.id,
				file: file(s),
				project: s.projectId,
				computer: s.deviceId,
				title: s.title,
				startedAt: time(s.startedAt),
				lastAt: time(s.lastAt),
				rows: s.rows,
			})),
		};
		return { index, sessions, file };
	}

	/** Every fact in every state: what replaced what stands in them. */
	function everyFact(facts: Pick<Facts, "list">): MemoryFact[] {
		const all: MemoryFact[] = [];
		let cursor: string | undefined;
		do {
			const page = facts.list({
				projects: null,
				everywhere: true,
				cursor,
				limit: 200,
			});
			all.push(...page.facts);
			cursor = page.cursor;
		} while (cursor);
		return all;
	}

	async function* lines(
		session: { id: string; projectId: string; rows: number },
		progress: { done: number },
	) {
		for (let from = 1; from <= session.rows; ) {
			const rows = await raw.read(
				session,
				from,
				Math.min(PAGE, session.rows - from + 1),
			);
			// deleted while the export ran
			if (rows.length === 0) return;
			yield Buffer.from(
				rows
					.map((row, i) => `${JSON.stringify({ number: from + i, ...row })}\n`)
					.join(""),
				"utf8",
			);
			from += rows.length;
			progress.done += rows.length;
			await breathe();
		}
	}

	return {
		async open() {
			// asked before the first byte: a NAS that is away is an error the browser can show
			await places.root(places.state().at);
			const { index, sessions, file } = contents();
			const progress = {
				done: 0,
				total: sessions.reduce((sum, s) => sum + s.rows, 0),
			};
			const now = clock();
			async function* items(): AsyncGenerator<ZipItem> {
				yield { name: "memory/index.json", mtime: now, body: json(index) };
				const { activity } = deps;
				if (activity)
					yield {
						name: "memory/activity.jsonl",
						mtime: now,
						body: (async function* () {
							for (const line of activity.exportLines()) {
								yield Buffer.from(`${line}\n`, "utf8");
								await breathe();
							}
						})(),
					};
				if (deps.facts)
					yield {
						name: "memory/facts.json",
						mtime: now,
						body: json({ version: 1, facts: everyFact(deps.facts) }),
					};
				if (deps.running)
					yield {
						name: "memory/notes.json",
						mtime: now,
						body: json({
							version: 1,
							writtenBy: "a model, from earlier conversations",
							...deps.running.all(),
						}),
					};
				const written = deps.pages;
				if (written)
					yield {
						name: "memory/pages.json",
						mtime: now,
						// neod's paragraphs; what the owner wrote on a page is a note, also of one they took over
						body: json({
							version: 1,
							pages: written.rows().flatMap((row) => {
								const page = written.read(row.id);
								if (!page) return [];
								const { flags: _, removed: __, version: ___, ...kept } = page;
								const off = new Map(written.off(row.id).map((o) => [o.id, o]));
								// what the owner took off is not there; what they made theirs says so
								const paragraphs = kept.paragraphs.flatMap((paragraph) => {
									const gone = off.get(paragraph.id);
									if (gone?.by !== "you") return [paragraph];
									return gone.how === "taken"
										? [{ ...paragraph, takenOver: true }]
										: [];
								});
								return [{ ...kept, paragraphs }];
							}),
						}),
					};
				for (const session of sessions)
					yield {
						name: `memory/${file(session)}`,
						mtime: session.lastAt,
						body: lines(session, progress),
					};
			}
			async function* body() {
				running = progress;
				try {
					yield* zipStream(items());
				} finally {
					if (running === progress) running = null;
				}
			}
			return {
				name: `neo-memory-${time(now).slice(0, 10)}.zip`,
				body: body(),
			};
		},
		percent: () =>
			running &&
			Math.min(100, Math.floor((running.done * 100) / (running.total || 1))),
		ticket: (session) => tickets.issue(session, true),
		redeem: (session, ticket) => tickets.take(session, ticket) === true,
	};
}

export const MEMORY_EXPORT_PATH = "/api/memory/export";

/**
 * `GET /api/memory/export/<ticket>`: the signed-in browser downloads the export. The ticket comes from the critical call
 * `memory.storage.export`; the gate is the one of a file download (session, transport, origin).
 */
export function registerMemoryExport(
	app: FastifyInstance,
	deps: FilesGateDeps & {
		db: Db;
		clock: () => number;
		exporter: MemoryExport;
	},
): void {
	const url = `${MEMORY_EXPORT_PATH}/:ticket`;
	// a HEAD would spend the ticket for a body nobody reads
	app.head(url, async (_request, reply) =>
		reply.code(405).header("allow", "GET").send(),
	);
	app.get<{ Params: { ticket: string } }>(
		url,
		{ exposeHeadRoute: false },
		async (request, reply) => {
			const decision = gate(deps, request, { mutating: false });
			if (!decision.ok)
				return reply.code(decision.status).send({ error: decision.error });
			if (!deps.exporter.redeem(decision.session.id, request.params.ticket))
				return reply.code(404).send({
					error: "That download is not ready any more; start it again",
				});
			try {
				const { name, body } = await deps.exporter.open();
				writeAudit(deps.db, deps.clock(), {
					actor: decision.session.ownerId,
					action: "memory.export.download",
					ip: decision.ip,
				});
				return reply
					.header("content-type", "application/zip")
					.header("content-disposition", `attachment; filename="${name}"`)
					.header("cache-control", "no-store")
					.header("x-content-type-options", "nosniff")
					.send(Readable.from(body, { objectMode: false }));
			} catch (error) {
				if (!(error instanceof MemoryLater)) throw error;
				return reply
					.code(503)
					.send({ error: "The conversations cannot be reached right now" });
			}
		},
	);
}
