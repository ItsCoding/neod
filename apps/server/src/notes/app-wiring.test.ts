import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost } from "@neo/host";
import { type FeatureId, NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import { slateNodesToInsertDelta } from "@slate-yjs/core";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { signIn } from "../../test/signin.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { createCsrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { parseBackup } from "./backup-format.js";
import { createNotesEvents, type NotesService } from "./events.js";
import { createNotesStore } from "./store.js";

// The Notes pieces as `createApp` wires them: the attachment routes behind the `notes` feature, the JSON backup
// following the changes and written out when the app closes.

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;
const PNG = Buffer.concat([
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
	Buffer.alloc(32, 7),
]);

let dir = "";
let notesDir = "";
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-notes-app-"));
	notesDir = join(dir, "notes");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function boot(features: FeatureId[], clock: () => number = () => T0) {
	const db = openDb(":memory:");
	runMigrations(db);
	const auth = createAuth(db, { now: () => T0 });
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const login = await signIn(auth, PASSWORD, "127.0.0.1", "test", false);
	if (!("cookie" in login)) throw new Error("expected a session");
	const cookie = login.cookie.split(";")[0] as string;
	const sessionId = auth.validate(login.cookie, "lan")?.id as string;
	const store = createNotesStore(db, { clock: () => T0 });
	const events = createNotesEvents();
	const service: NotesService = { store, events };
	const app = await createApp({
		db,
		auth,
		host: createHost({ NEO_HOST: "mock" }),
		clock,
		services: { notes: service },
		notes: { dir: notesDir },
		config: {
			origins: [ORIGIN],
			features,
			version: "1",
			cookieSecure: "false",
		},
	});
	await app.ready();
	const csrf = createCsrf(db, T0).token(sessionId);
	const upload = (noteId: string, body: Buffer = PNG) =>
		app.inject({
			method: "POST",
			url: `/api/notes/${noteId}/files`,
			headers: {
				cookie,
				origin: ORIGIN,
				"x-neo-csrf": csrf,
				"content-type": "application/octet-stream",
				"content-length": String(body.length),
				"x-file-name": "pic.png",
			},
			payload: body,
		});
	const download = (url: string) =>
		app.inject({
			method: "GET",
			url,
			headers: { cookie, "sec-fetch-site": "same-origin" },
		});
	return { db, app, store, events, upload, download, cookie, csrf };
}

describe("the notes files and the JSON backup, as the app wires them", () => {
	test("feature on: a file uploads and downloads, an edit is written out when the app closes", async () => {
		const t = await boot(["home", "notes"]);
		try {
			const page = t.store.create({
				parentId: null,
				kind: "page",
				title: "Trip",
			});
			const up = await t.upload(page.id);
			expect(up.statusCode).toBe(200);
			const info = up.json() as { fileId: string; url: string; name: string };
			expect(info.name).toBe("pic.png");
			const got = await t.download(info.url);
			expect(got.statusCode).toBe(200);
			expect(got.headers["content-type"]).toBe("image/png");
			expect(got.rawPayload.equals(PNG)).toBe(true);
			expect(existsSync(join(notesDir, "files"))).toBe(true);

			// what the sync socket does for an edit: save the update, announce the change
			const doc = new Y.Doc();
			doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText).applyDelta(
				slateNodesToInsertDelta([
					{ type: "p", children: [{ text: "Pack the bags" }] },
					{
						type: "img",
						url: info.url,
						fileId: info.fileId,
						children: [{ text: "" }],
					},
				] as never),
			);
			t.store.appendUpdate(page.id, Y.encodeStateAsUpdate(doc));
			t.events.emit({ kind: "content", ids: [page.id] });
			// the debounce (5 s) has not run; closing the app exports what is pending
			expect(existsSync(join(notesDir, "Trip.json"))).toBe(false);
		} finally {
			await t.app.close();
		}
		const copy = readFileSync(join(notesDir, "Trip.json"), "utf8");
		const parsed = parseBackup(copy);
		expect(parsed.ok && parsed.file.title).toBe("Trip");
		expect(copy).toContain("Pack the bags");
		t.db.$client.close();
	});

	test("feature on: a backup that has not got through for half an hour is on the attention list", async () => {
		// a file where the folder has to be: every run fails
		writeFileSync(notesDir, "not a folder");
		let now = T0;
		const t = await boot(["home", "notes"], () => now);
		const list = async () => {
			const res = await t.app.inject({
				method: "GET",
				url: "/trpc/attention.list",
				headers: { cookie: t.cookie },
			});
			return res.json().result.data as { id: string }[];
		};
		try {
			const page = t.store.create({
				parentId: null,
				kind: "page",
				title: "Trip",
			});
			t.events.emit({ kind: "content", ids: [page.id] });
			// the run after the debounce (5 s) fails
			await new Promise((done) => setTimeout(done, 5500));
			expect((await list()).map((i) => i.id)).not.toContain(
				"notes-backup-failed",
			);
			now += 31 * 60_000;
			expect((await list()).map((i) => i.id)).toContain("notes-backup-failed");
		} finally {
			await t.app.close();
		}
		t.db.$client.close();
	}, 20_000);

	test("feature on: a database is copied by the app's own timer", async () => {
		const t = await boot(["home", "notes"]);
		try {
			const res = await t.app.inject({
				method: "POST",
				url: "/trpc/notes.db.create",
				headers: {
					cookie: t.cookie,
					origin: ORIGIN,
					"x-neo-csrf": t.csrf,
					"content-type": "application/json",
				},
				payload: { parentId: null, title: "Jobs", template: "empty" },
			});
			const { id } = res.json().result.data as { id: string };
			const file = join(notesDir, ".databases", `${id}.json`);
			// nothing asks for a pass: the writer's timer looks every five seconds
			await vi.waitFor(() => expect(existsSync(file)).toBe(true), {
				timeout: 30_000,
				interval: 100,
			});
		} finally {
			await t.app.close();
		}
		t.db.$client.close();
	}, 40_000);

	test("feature off: no file routes, no copy, whatever the caller sends", async () => {
		const t = await boot(["home"]);
		try {
			const page = t.store.create({
				parentId: null,
				kind: "page",
				title: "Trip",
			});
			expect((await t.upload(page.id)).statusCode).toBe(404);
			expect(
				(await t.download("/api/notes/files/abcdefghij12")).statusCode,
			).toBe(404);
			t.events.emit({ kind: "content", ids: [page.id] });
		} finally {
			await t.app.close();
		}
		expect(existsSync(notesDir)).toBe(false);
		t.db.$client.close();
	});

	test("feature on: an anonymous upload is refused before the body is read", async () => {
		const t = await boot(["home", "notes"]);
		try {
			const page = t.store.create({
				parentId: null,
				kind: "page",
				title: "Trip",
			});
			const res = await t.app.inject({
				method: "POST",
				url: `/api/notes/${page.id}/files`,
				headers: {
					origin: ORIGIN,
					"content-type": "application/octet-stream",
					"content-length": String(PNG.length),
				},
				payload: PNG,
			});
			expect(res.statusCode).toBe(401);
		} finally {
			await t.app.close();
		}
		expect(existsSync(notesDir)).toBe(false);
		t.db.$client.close();
	});
});
