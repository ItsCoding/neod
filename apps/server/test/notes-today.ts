// The safety net for existing pages: what `notes/today-fixture*.test.ts` and `notes/today.test.ts` share.
//
// `fixtures/notes-today.json` is what neod wrote for a few pages BEFORE page versions and the other notes upgrades: the rows
// of the notes tables of a database at migration `TODAY`, and the Slate content each page had. It is frozen. It stands for
// what people have on their disks, so it is never made again to make a test pass.
//
// It was made once, in two steps, with the code of that day:
// 1. the real editor kit, slate-yjs and the neo provider wrote the pages, and every Yjs update was recorded
//    (`apps/web/src/features/notes/editor/today-fixture-record.test.tsx`);
// 2. the real server took those updates over `/ws/notes/<id>` and stored them, and the rows were written out
//    (`apps/server/src/notes/today-fixture-make.test.ts`).

import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHost } from "@neo/host";
import { NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import WebSocket from "ws";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import { createApp } from "../src/app.js";
import { createAuth } from "../src/auth/sessions.js";
import { issueSetupToken } from "../src/auth/setup-token.js";
import type { Db } from "../src/db/open.js";
import { createNotesEvents, type NotesService } from "../src/notes/events.js";
import {
	createNotesStore,
	type NotesStoreOptions,
} from "../src/notes/store.js";
import { signIn } from "./signin.js";

export const TODAY = "0098_app_client_ports";
export const FIXTURE_PATH = fileURLToPath(
	new URL("./fixtures/notes-today.json", import.meta.url),
);
/** In an order that satisfies the foreign keys. */
export const TABLES = [
	"note",
	"note_tag",
	"note_update",
	"note_snapshot",
	"note_file",
] as const;

export type Row = Record<string, unknown>;
export interface Fixture {
	about: string;
	schema: string;
	tables: Record<(typeof TABLES)[number], Row[]>;
	/** By a name the tests use: the id of the page and the content it had. */
	pages: Record<string, { id: string; content: unknown[] }>;
}

export const readFixture = (): Fixture =>
	JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as Fixture;

/** Brings an empty database to the state of the migration `tag`, not further. */
export function migrateUpTo(db: Db, tag: string): void {
	const source = fileURLToPath(new URL("../drizzle", import.meta.url));
	const journal = JSON.parse(
		readFileSync(join(source, "meta", "_journal.json"), "utf8"),
	) as { entries: { tag: string }[] };
	const last = journal.entries.findIndex((e) => e.tag === tag);
	if (last < 0) throw new Error(`no migration ${tag}`);
	const entries = journal.entries.slice(0, last + 1);
	const dir = mkdtempSync(join(tmpdir(), "neo-migrate-"));
	try {
		mkdirSync(join(dir, "meta"));
		writeFileSync(
			join(dir, "meta", "_journal.json"),
			JSON.stringify({ ...journal, entries }),
		);
		for (const e of entries)
			copyFileSync(join(source, `${e.tag}.sql`), join(dir, `${e.tag}.sql`));
		migrate(db, { migrationsFolder: dir });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Every row of one table in a stable order, bytes as base64. */
export function dumpTable(db: Db, table: (typeof TABLES)[number]): Row[] {
	const rows = db.$client
		.prepare(`select * from ${table} order by 1, 2`)
		.all() as Row[];
	return rows.map((row) =>
		Object.fromEntries(
			Object.entries(row).map(([column, value]) => [
				column,
				Buffer.isBuffer(value) ? { base64: value.toString("base64") } : value,
			]),
		),
	);
}

/** Puts the fixture's rows into a database. Columns that later migrations add keep their defaults. */
export function insertFixture(db: Db, fixture: Fixture): void {
	// a folder may be listed after the page in it
	db.$client.pragma("foreign_keys = OFF");
	for (const table of TABLES)
		for (const row of fixture.tables[table]) {
			const columns = Object.keys(row);
			db.$client
				.prepare(
					`insert into ${table} (${columns.join(",")}) values (${columns.map(() => "?").join(",")})`,
				)
				.run(
					...columns.map((c) => {
						const value = row[c] as { base64?: string } | string | number;
						return value !== null &&
							typeof value === "object" &&
							value.base64 !== undefined
							? Buffer.from(value.base64, "base64")
							: value;
					}),
				);
		}
	db.$client.pragma("foreign_keys = ON");
	const broken = db.$client.pragma("foreign_key_check") as unknown[];
	if (broken.length > 0) throw new Error("the fixture breaks a foreign key");
}

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
export const NOW = 1_800_000_000_000;
const MESSAGE_SYNC = 0;

export interface Device {
	doc: Y.Doc;
	content: Y.XmlText;
	/** Sends one update as it is (the generator replays the editor's). */
	sendUpdate(update: Uint8Array): void;
	/** Drops the socket; the document keeps what is typed meanwhile. */
	cut(): Promise<void>;
	/** The name of every presence the server announced to this device. */
	seen: string[];
}

/** The whole app over `db` (mock host), signed in, with a way to open a page as a device does. */
export async function startApp(
	db: Db,
	storeOptions: NotesStoreOptions = {},
	/** The folder for the copies of notes when no share is chosen; none when left out. */
	notesDir?: string,
) {
	const clock = { now: NOW };
	const auth = createAuth(db, { now: () => clock.now });
	const logIn = () => signIn(auth, PASSWORD, "127.0.0.1", "test", false);
	// a database that is started again (a restart) has its owner already
	let login = await logIn().catch(() => null);
	if (login === null) {
		await auth.setupWithToken(issueSetupToken(db, NOW), PASSWORD);
		login = await logIn();
	}
	if (!("cookie" in login)) throw new Error("expected a session");
	const cookie = login.cookie.split(";")[0] as string;
	const session = auth.validate(login.cookie, "lan");
	const store = createNotesStore(db, {
		clock: () => clock.now,
		...storeOptions,
	});
	const events = createNotesEvents();
	const service: NotesService = { store, events };
	const app = await createApp({
		db,
		auth,
		host: createHost({ NEO_HOST: "mock" }),
		clock: () => clock.now,
		services: { notes: service },
		...(notesDir === undefined ? {} : { notes: { dir: notesDir } }),
		config: {
			origins: [ORIGIN],
			features: ["home", "notes"],
			version: "1",
			cookieSecure: "false",
		},
	});
	await app.listen({ port: 0, host: "127.0.0.1" });
	const { port } = app.server.address() as AddressInfo;
	const sockets: WebSocket[] = [];

	/** Opens a page; resolves once the server's sync step 2 is in. Pass the `doc` of a cut device to bring it back. */
	const open = async (
		noteId: string,
		doc: Y.Doc = new Y.Doc(),
	): Promise<Device> => {
		const content = doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText);
		const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/notes/${noteId}`, {
			headers: { origin: ORIGIN, cookie },
		});
		ws.binaryType = "nodebuffer";
		sockets.push(ws);
		const seen: string[] = [];
		const send = (write: (encoder: encoding.Encoder) => void) => {
			const encoder = encoding.createEncoder();
			encoding.writeVarUint(encoder, MESSAGE_SYNC);
			write(encoder);
			ws.send(encoding.toUint8Array(encoder));
		};
		const onUpdate = (update: Uint8Array, origin: unknown) => {
			if (origin !== ws && ws.readyState === WebSocket.OPEN)
				send((encoder) => syncProtocol.writeUpdate(encoder, update));
		};
		doc.on("update", onUpdate);
		await new Promise<void>((resolve, reject) => {
			ws.on("error", reject);
			ws.on("close", () => reject(new Error("closed before the sync")));
			ws.on("open", () =>
				send((encoder) => syncProtocol.writeSyncStep1(encoder, doc)),
			);
			ws.on("message", (data: Buffer) => {
				const decoder = decoding.createDecoder(new Uint8Array(data));
				const kind = decoding.readVarUint(decoder);
				// 1 is awareness: a list of (client, clock, state as JSON).
				if (kind === 1) {
					const states = decoding.createDecoder(
						decoding.readVarUint8Array(decoder),
					);
					for (let n = decoding.readVarUint(states); n > 0; n -= 1) {
						decoding.readVarUint(states);
						decoding.readVarUint(states);
						const state = JSON.parse(decoding.readVarString(states));
						if (state?.data) seen.push(String(state.data.name));
					}
				}
				if (kind !== MESSAGE_SYNC) return;
				const reply = encoding.createEncoder();
				encoding.writeVarUint(reply, MESSAGE_SYNC);
				const type = syncProtocol.readSyncMessage(decoder, reply, doc, ws);
				if (encoding.length(reply) > 1) ws.send(encoding.toUint8Array(reply));
				if (type === syncProtocol.messageYjsSyncStep2) resolve();
			});
		});
		return {
			doc,
			seen,
			content,
			sendUpdate: (update) =>
				send((encoder) => syncProtocol.writeUpdate(encoder, update)),
			async cut() {
				doc.off("update", onUpdate);
				const closed = new Promise((resolve) => ws.once("close", resolve));
				ws.terminate();
				await closed;
			},
		};
	};

	const close = async () => {
		for (const ws of sockets) ws.terminate();
		await app.close();
	};
	return {
		app,
		store,
		events,
		service,
		auth,
		cookie,
		session,
		clock,
		open,
		close,
	};
}
export type RunningApp = Awaited<ReturnType<typeof startApp>>;
