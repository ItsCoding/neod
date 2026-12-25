import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	DbCommand,
	DbEntry,
	DbSchema,
	NotesDbTemplate,
} from "@neo/shared";
import { slateNodesToInsertDelta } from "@slate-yjs/core";
import { afterEach } from "vitest";
import type { Context } from "../src/context.js";
import { createCsrf } from "../src/csrf.js";
import { runMigrations } from "../src/db/migrate.js";
import { type Db, openDb } from "../src/db/open.js";
import { createAttachments } from "../src/notes/attachments.js";
import { createNoteDatabases } from "../src/notes/databases.js";
import type { Reminders } from "../src/notes/db-reminders.js";
import type { NotesEvents, NotesLive } from "../src/notes/events.js";
import { createNoteVersions } from "../src/notes/versions.js";
import { appRouter } from "../src/routers/index.js";
import { NOW, type RunningApp, startApp } from "./notes-today.js";

// The real app with databases through the router, for the tests of Notes databases.

export const MINUTE = 60_000;

export const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

let counter = 0;
/** A fresh id of the shape of entries, columns and options. */
export const nid = () => `t${String(++counter).padStart(11, "0")}`;
export const cid = () => `command-${++counter}`;

export const entry = (title: string, more: Partial<DbEntry> = {}): DbEntry => ({
	id: nid(),
	title,
	values: {},
	sort: `m${String(counter).padStart(6, "0")}1`,
	createdAt: 0,
	deletedAt: null,
	pageId: null,
	...more,
});

export interface SetupOptions {
	timeZone?: string;
	/** For a test of reminders: made once, and given to every server's part for databases. */
	reminders?: (db: Db, clock: () => number, events: NotesEvents) => Reminders;
}

export async function setup({
	timeZone = "UTC",
	reminders: makeReminders,
}: SetupOptions = {}) {
	const db = openDb(":memory:");
	runMigrations(db);
	const app = await startApp(db);
	cleanup.push(async () => {
		await app.close();
		db.$client.close();
	});
	const clock = () => app.clock.now;
	const versions = createNoteVersions({ db, clock });
	const live = (app.app as unknown as { notesLive: NotesLive }).notesLive;
	const csrf = createCsrf(db, NOW);
	const session = app.session as NonNullable<RunningApp["session"]>;

	const dir = mkdtempSync(join(tmpdir(), "neo-databases-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	const storage = { up: true };
	const reminders = makeReminders?.(db, clock, app.service.events);
	const attachments = createAttachments({
		db,
		clock,
		root: async () =>
			storage.up
				? { kind: "local", root: dir }
				: { kind: "down", message: "the share is away" },
	});

	/** A server's part for databases, as a new start of neod makes it. */
	const start = (more: Partial<Context> = {}) => {
		const databases = createNoteDatabases({
			db,
			clock,
			store: app.store,
			events: app.service.events,
			versions,
			files: attachments,
			timeZone,
			...(reminders ? { reminders } : {}),
		});
		cleanup.push(() => databases.stop());
		const context = {
			deps: {
				db,
				auth: app.auth,
				clock,
				config: { origins: [], features: ["home", "notes"], version: "1" },
			},
			csrf,
			services: {
				notes: {
					...app.service,
					live,
					databases,
					reminders,
					files: { attachments },
				},
			},
			session,
			ip: "127.0.0.1",
			network: "lan",
			csrfHeader: csrf.token(session.id),
			...more,
		} as unknown as Context;
		const router = appRouter.createCaller(context);
		return {
			databases,
			context,
			router,
			notes: router.notes,
			dbs: router.notes.db,
		};
	};
	const server = start();

	const make = async (
		template: NotesDbTemplate = "empty",
		parentId: string | null = null,
	) => {
		const node = await server.dbs.create({ parentId, title: "Jobs", template });
		return node.id;
	};
	const schemaOf = async (id: string) =>
		(await server.dbs.get({ id })).schema as DbSchema;
	const apply = (id: string, ...commands: DbCommand[]) =>
		server.dbs.change({ id, commandId: cid(), commands });
	const add = async (id: string, title: string, more?: Partial<DbEntry>) => {
		const e = entry(title, more);
		await apply(id, { op: "entry.add", entry: e });
		return e.id;
	};
	const column = async (id: string, type: string, name = type) => {
		const def = {
			id: nid(),
			name,
			type,
			...(type === "choice" || type === "choices" ? { options: [] } : {}),
		};
		await apply(id, { op: "column.add", column: def });
		return def.id;
	};
	const list = (id: string, more: Record<string, unknown> = {}) =>
		server.dbs.entries({ id, timeZone: "UTC", ...more });
	const read = (id: string, entryId: string) =>
		server.dbs.entry({ id, entryId });
	const node = async (id: string) =>
		(await server.notes.tree()).find((n) => n.id === id);
	const count = (table: string, where = "1") =>
		db.$client
			.prepare(`select count(*) from ${table} where ${where}`)
			.pluck()
			.get() as number;
	const type = (pageId: string, text: string) =>
		live.edit(pageId, { name: "A", color: "#000000" }, (content) => {
			content.applyDelta([
				...(content.length ? [{ retain: content.length }] : []),
				...slateNodesToInsertDelta([
					{ type: "p", children: [{ text }] },
				] as never),
			] as never);
		});
	const found = async (query: string) =>
		(await server.notes.search({ query })).map((n) => n.id);
	const audits = () =>
		db.$client
			.prepare(
				"select action from audit where action like 'notes.db.%' order by rowid",
			)
			.pluck()
			.all() as string[];
	return {
		db,
		live,
		app,
		reminders,
		versions,
		start,
		found,
		audits,
		attachments,
		/** Where the files of pages lie. */
		dir,
		storage,
		csrf,
		session,
		...server,
		make,
		schemaOf,
		apply,
		add,
		column,
		list,
		read,
		node,
		count,
		type,
	};
}
