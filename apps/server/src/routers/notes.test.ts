import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { createHost } from "@neo/host";
import type { FeatureId } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { signIn } from "../../test/signin.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import type { Context } from "../context.js";
import { createCsrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit, note, noteFile, setting } from "../db/schema.js";
import { parseBackup } from "../notes/backup-format.js";
import { createNotesBindControl } from "../notes/bind.js";
import {
	createNotesEvents,
	type NotesChange,
	type NotesService,
} from "../notes/events.js";
import {
	createNoteContentSource,
	createNoteTreeReader,
} from "../notes/readers.js";
import { createNotesFilesService } from "../notes/status.js";
import { readNotesStorageSettings } from "../notes/storage.js";
import { createNotesStore } from "../notes/store.js";
import { fakeBind, mountinfoLine } from "../notes/test-support.js";
import { followNotes } from "../notes/wiring.js";
import { fakeNas } from "../stacks/nas-test-support.js";
import { appRouter } from "./index.js";

const T0 = 1_800_000_000_000;
const PASSWORD = "correct horse battery";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0).reverse()) fn();
});

interface StorageOptions {
	/** A fake NAS with these shares; the mount folders exist under `mountRoot`. */
	shares?: Array<{
		name: string;
		purposes?: Array<"docker" | "backups" | "iso">;
	}>;
}

async function setup(
	features: FeatureId[] = ["home", "notes"],
	storage?: StorageOptions,
) {
	let boundPath = "";
	let failHelper: (error: Error | null) => void = () => {};
	let calledHelper: Array<[string, unknown]> = [];
	const clock = { now: T0 };
	const db = openDb(":memory:");
	runMigrations(db);
	const auth = createAuth(db, { now: () => clock.now });
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const login = await signIn(auth, PASSWORD, "127.0.0.1", "test", false);
	if (!("session" in login)) throw new Error("expected a session");
	const { session } = login;
	const csrf = createCsrf(db, T0);
	const store = createNotesStore(db, { clock: () => clock.now });
	const events = createNotesEvents();
	const seen: NotesChange[] = [];
	events.subscribe((change) => seen.push(change));
	const notes: NotesService = { store, events };
	const dir = mkdtempSync(join(tmpdir(), "neo-notes-router-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	const mountRoot = join(dir, "mnt");
	const localDir = join(dir, "local");
	if (storage) {
		const nas = fakeNas(storage.shares ?? [], mountRoot);
		for (const share of storage.shares ?? [])
			mkdirSync(join(mountRoot, share.name), { recursive: true });
		// The root helper, reduced to what the app sees of it: after `notes.bind.start` the bound folder exists and the mount
		// table shows it; after `notes.bind.stop` it does not.
		const bindPath = join(dir, "notesnas");
		const bind = fakeBind(bindPath, "");
		const helperCalls: Array<[string, unknown]> = [];
		const helper = {
			async call(op: string, args: unknown) {
				helperCalls.push([op, args]);
				if (helperFailure) throw helperFailure;
				if (op === "notes.bind.start") {
					mkdirSync(bindPath, { recursive: true, mode: 0o700 });
					bind.set(mountinfoLine(bindPath));
				} else if (op === "notes.bind.stop") bind.set("");
				return { ok: true };
			},
		};
		let helperFailure: Error | null = null;
		boundPath = bindPath;
		const files = createNotesFilesService({
			db,
			nas,
			bind,
			localDir,
			clock: () => clock.now,
			tree: createNoteTreeReader(store),
			content: createNoteContentSource(store),
		});
		notes.files = files;
		notes.nas = nas;
		notes.bind = createNotesBindControl({
			db,
			helper: helper as never,
			clock: () => clock.now,
		});
		failHelper = (error) => {
			helperFailure = error;
		};
		calledHelper = helperCalls;
		followNotes(events, files.backup);
		cleanup.push(() => files.backup.stop());
	}
	const base = {
		deps: {
			db,
			auth,
			host: createHost({ NEO_HOST: "mock" }),
			clock: () => clock.now,
			config: { origins: [], features, version: "1", cookieSecure: "false" },
		},
		csrf,
		services: { notes },
		session,
		ip: "127.0.0.1",
		network: "lan",
		csrfHeader: csrf.token(session.id) as string | undefined,
	};
	const make = (patch: Record<string, unknown> = {}) =>
		appRouter.createCaller({ ...base, ...patch } as unknown as Context);
	cleanup.push(() => void db.$client.close());
	return {
		db,
		dir,
		mountRoot,
		localDir,
		boundPath,
		failHelper: (error: Error | null) => failHelper(error),
		helperCalls: () => calledHelper,
		notes,
		clock,
		make,
		caller: make(),
		anonymous: make({ session: null }),
		noCsrf: make({ csrfHeader: undefined }),
		wrongCsrf: make({ csrfHeader: "nope" }),
		session,
		store,
		seen,
		rows: () =>
			db
				.select()
				.from(audit)
				.all()
				.filter((r) => r.action.startsWith("notes.")),
	};
}

const page = { parentId: null, kind: "page" as const, title: "Page" };

describe("notes router", () => {
	test("round trip: create, rename, move, tag, search, trash, restore, delete forever", async () => {
		const t = await setup();
		const folder = await t.caller.notes.create({
			parentId: null,
			kind: "folder",
			title: "Work",
		});
		const a = await t.caller.notes.create({
			parentId: folder.id,
			kind: "page",
			title: "Plan",
		});
		expect(a.parentId).toBe(folder.id);
		expect(
			(await t.caller.notes.rename({ id: a.id, title: "Plan B" })).title,
		).toBe("Plan B");
		const moved = await t.caller.notes.move({
			id: a.id,
			parentId: null,
			index: 0,
		});
		expect(moved.parentId).toBeNull();
		const tagged = await t.caller.notes.setTags({
			id: a.id,
			tags: [" Roadmap", "roadmap", "Q4"],
		});
		expect(tagged.tags).toEqual(["q4", "roadmap"]);
		expect(
			(await t.caller.notes.search({ query: "plan" })).map((n) => n.id),
		).toEqual([a.id]);
		expect(
			(await t.caller.notes.search({ query: "", tag: "Q4" })).map((n) => n.id),
		).toEqual([a.id]);
		expect((await t.caller.notes.tree()).map((n) => n.id).sort()).toEqual(
			[folder.id, a.id].sort(),
		);

		await t.caller.notes.trash({ id: folder.id });
		await t.caller.notes.trash({ id: a.id });
		expect((await t.caller.notes.search({ query: "plan" })).length).toBe(0);
		expect(
			(await t.caller.notes.tree()).every((n) => n.trashedAt !== null),
		).toBe(true);
		await t.caller.notes.restore({ id: a.id });
		expect((await t.caller.notes.search({ query: "plan" })).length).toBe(1);
		await t.caller.notes.trash({ id: a.id });
		await t.caller.notes.deleteForever({ id: a.id });
		expect((await t.caller.notes.tree()).map((n) => n.id)).toEqual([folder.id]);
	});

	test("setWidth sets one page, tells no listener and is audited without text", async () => {
		const t = await setup();
		const n = await t.caller.notes.create(page);
		const told = t.seen.length;
		t.clock.now += 1000;
		const wide = await t.caller.notes.setWidth({ id: n.id, fullWidth: true });
		expect(wide).toMatchObject({ fullWidth: true, updatedAt: n.updatedAt });
		expect((await t.caller.notes.tree())[0]?.fullWidth).toBe(true);
		// no event: the JSON backup and the open editors have nothing to do
		expect(t.seen).toHaveLength(told);
		expect(t.rows().at(-1)).toMatchObject({
			action: "notes.width",
			target: n.id,
		});
		await expect(
			t.noCsrf.notes.setWidth({ id: n.id, fullWidth: false }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	test("status without a storage service answers an unconfigured one", async () => {
		const t = await setup();
		expect(await t.caller.notes.status()).toEqual({
			place: expect.any(String),
			storage: {
				kind: "unconfigured",
				share: null,
				warning: null,
				freeBytes: null,
			},
			backup: { lastOk: null, lastError: null, pending: 0 },
			filesBytes: 0,
		});
	});

	test("every procedure needs a session", async () => {
		const t = await setup();
		const n = await t.caller.notes.create(page);
		const calls: Array<() => Promise<unknown>> = [
			() => t.anonymous.notes.tree(),
			() => t.anonymous.notes.create(page),
			() => t.anonymous.notes.rename({ id: n.id, title: "x" }),
			() => t.anonymous.notes.move({ id: n.id, parentId: null, index: 0 }),
			() => t.anonymous.notes.trash({ id: n.id }),
			() => t.anonymous.notes.restore({ id: n.id }),
			() => t.anonymous.notes.deleteForever({ id: n.id }),
			() => t.anonymous.notes.setTags({ id: n.id, tags: [] }),
			() => t.anonymous.notes.setWidth({ id: n.id, fullWidth: true }),
			() => t.anonymous.notes.search({ query: "x" }),
			() => t.anonymous.notes.status(),
			() => t.anonymous.notes.shares(),
			() => t.anonymous.notes.chooseShare({ share: null }),
		];
		for (const call of calls) {
			await expect(call()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		}
		expect(await t.caller.notes.tree()).toHaveLength(1);
	});

	test("every mutation needs the CSRF token, queries do not", async () => {
		const t = await setup();
		const n = await t.caller.notes.create(page);
		for (const caller of [t.noCsrf, t.wrongCsrf]) {
			const mutations: Array<() => Promise<unknown>> = [
				() => caller.notes.create(page),
				() => caller.notes.rename({ id: n.id, title: "x" }),
				() => caller.notes.move({ id: n.id, parentId: null, index: 0 }),
				() => caller.notes.trash({ id: n.id }),
				() => caller.notes.restore({ id: n.id }),
				() => caller.notes.deleteForever({ id: n.id }),
				() => caller.notes.setTags({ id: n.id, tags: [] }),
			];
			for (const call of mutations) {
				await expect(call()).rejects.toMatchObject({ code: "FORBIDDEN" });
			}
			expect(await caller.notes.tree()).toHaveLength(1);
		}
	});

	test("bad input is refused before anything changes", async () => {
		const t = await setup();
		const n = await t.caller.notes.create(page);
		await expect(
			t.caller.notes.create({ parentId: null, kind: "page", title: "" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			t.caller.notes.create({ parentId: "../x", kind: "page", title: "x" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			t.caller.notes.create({
				parentId: null,
				kind: "note" as never,
				title: "x",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			t.caller.notes.rename({ id: n.id, title: "a".repeat(201) }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			t.caller.notes.move({ id: n.id, parentId: null, index: -1 }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			t.caller.notes.setTags({
				id: n.id,
				tags: Array.from({ length: 21 }, (_, i) => `t${i}`),
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			t.caller.notes.setTags({ id: n.id, tags: ["a/b"] }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			t.caller.notes.search({ query: "a".repeat(201) }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(t.rows().map((r) => r.action)).toEqual(["notes.create"]);
		expect((await t.caller.notes.tree())[0]?.title).toBe("Page");
	});

	test("store refusals become the matching error codes", async () => {
		const t = await setup();
		const folder = await t.caller.notes.create({
			parentId: null,
			kind: "folder",
			title: "F",
		});
		const child = await t.caller.notes.create({
			parentId: folder.id,
			kind: "folder",
			title: "C",
		});
		await expect(
			t.caller.notes.move({ id: folder.id, parentId: child.id, index: 0 }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			t.caller.notes.rename({ id: "zzzzzzzzzzzz", title: "x" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			t.caller.notes.deleteForever({ id: folder.id }),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	test("mutations are audited by action and id, never with a title or text", async () => {
		const t = await setup();
		const n = await t.caller.notes.create({
			parentId: null,
			kind: "page",
			title: "TOP SECRET TITLE",
		});
		await t.caller.notes.rename({ id: n.id, title: "ANOTHER SECRET" });
		await t.caller.notes.setTags({ id: n.id, tags: ["secret tag"] });
		await t.caller.notes.move({ id: n.id, parentId: null, index: 0 });
		await t.caller.notes.trash({ id: n.id });
		await t.caller.notes.restore({ id: n.id });
		await t.caller.notes.trash({ id: n.id });
		await t.caller.notes.deleteForever({ id: n.id });
		expect(t.rows().map((r) => [r.action, r.target])).toEqual([
			["notes.create", n.id],
			["notes.rename", n.id],
			["notes.tags", n.id],
			["notes.move", n.id],
			["notes.trash", n.id],
			["notes.restore", n.id],
			["notes.trash", n.id],
			["notes.delete", n.id],
		]);
		expect(t.rows().every((r) => r.actor === t.session.ownerId)).toBe(true);
		expect(JSON.stringify(t.rows())).not.toMatch(/SECRET|secret/);
	});

	test("changes are announced for the sync socket and the backup", async () => {
		const t = await setup();
		const folder = await t.caller.notes.create({
			parentId: null,
			kind: "folder",
			title: "F",
		});
		const p = await t.caller.notes.create({
			parentId: folder.id,
			kind: "page",
			title: "P",
		});
		t.seen.length = 0;
		await t.caller.notes.rename({ id: folder.id, title: "F2" });
		// a folder's name is part of the path of everything below it
		expect(t.seen).toEqual([
			{ kind: "tree", ids: expect.arrayContaining([folder.id, p.id]) },
		]);
		t.seen.length = 0;
		await t.caller.notes.trash({ id: folder.id });
		expect(t.seen).toEqual([
			{ kind: "trashed", ids: expect.arrayContaining([folder.id, p.id]) },
		]);
		t.seen.length = 0;
		await t.caller.notes.restore({ id: folder.id });
		expect(t.seen[0]).toMatchObject({ kind: "restored" });
		await t.caller.notes.trash({ id: folder.id });
		t.seen.length = 0;
		await t.caller.notes.deleteForever({ id: folder.id });
		expect(t.seen).toEqual([
			{ kind: "deleted", ids: expect.arrayContaining([folder.id, p.id]) },
		]);
	});

	test("with the notes feature off every procedure answers NOT_FOUND", async () => {
		const t = await setup(["home"]);
		const calls: Array<() => Promise<unknown>> = [
			() => t.caller.notes.tree(),
			() => t.caller.notes.create(page),
			() => t.caller.notes.search({ query: "x" }),
			() => t.caller.notes.status(),
			() => t.caller.notes.shares(),
			() => t.caller.notes.chooseShare({ share: null }),
			() => t.caller.notes.trash({ id: "aaaaaaaaaaaa" }),
		];
		for (const call of calls) {
			await expect(call()).rejects.toMatchObject({ code: "NOT_FOUND" });
		}
		expect(t.rows()).toEqual([]);
	});
});

const PNG = Buffer.concat([
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
	Buffer.alloc(32, 7),
]);

type Setup = Awaited<ReturnType<typeof setup>>;

/** Stores a small PNG as an attachment of the note. */
const attach = (t: Setup, noteId: string) =>
	t.notes.files?.attachments.store({
		noteId,
		name: "a.png",
		size: PNG.length,
		stream: Readable.from([PNG]),
	}) as Promise<{ fileId: string }>;

describe("notes router: storage, status and deleting for good", () => {
	test("status reports the local directory with its warning until a share is chosen", async () => {
		const t = await setup(["home", "notes"], { shares: [{ name: "nas1" }] });
		const status = await t.caller.notes.status();
		expect(status.storage).toMatchObject({ kind: "local", share: null });
		expect(status.storage.warning).toMatch(/this machine/);
		expect(status.backup).toEqual({
			lastOk: null,
			lastError: null,
			pending: 0,
		});
		expect(status.filesBytes).toBe(0);
	});

	test("the candidate shares are the writable Docker ones", async () => {
		const t = await setup(["home", "notes"], {
			shares: [
				{ name: "nas1" },
				{ name: "isos", purposes: ["iso"] },
				{ name: "both", purposes: ["docker", "backups"] },
			],
		});
		const got = await t.caller.notes.shares();
		expect(got.chosen).toBeNull();
		expect(got.shares.map((x) => x.name).sort()).toEqual(["both", "nas1"]);
		expect(got.shares.every((x) => x.mounted)).toBe(true);
	});

	test("choosing a share is kept, shows in the status, audits and schedules a fresh copy", async () => {
		const t = await setup(["home", "notes"], { shares: [{ name: "nas1" }] });
		const p = await t.caller.notes.create(page);
		const status = await t.caller.notes.chooseShare({ share: "nas1" });
		expect(status.storage).toMatchObject({ kind: "nas", share: "nas1" });
		expect((await t.caller.notes.shares()).chosen).toBe("nas1");
		expect(
			t.db
				.select()
				.from(setting)
				.all()
				.some((r) => r.key === "notes.storage"),
		).toBe(true);
		expect(t.rows().map((r) => [r.action, r.target])).toContainEqual([
			"notes.storage",
			"nas1",
		]);
		// the whole tree is looked at again for the new place
		expect(status.backup.pending).toBeGreaterThan(0);
		await t.notes.files?.backup.flushAll();
		const written = join(t.boundPath, "Page.json");
		expect(existsSync(written)).toBe(true);
		expect(parseBackup(readFileSync(written, "utf8"))).toMatchObject({
			ok: true,
			file: { title: "Page" },
		});
		expect(p.id).toBeTruthy();
		// back to this machine
		const back = await t.caller.notes.chooseShare({ share: null });
		expect(back.storage.kind).toBe("local");
	});

	test("an unknown share, a read-only-purpose share and a bad name are refused and change nothing", async () => {
		const t = await setup(["home", "notes"], {
			shares: [{ name: "isos", purposes: ["iso"] }],
		});
		await expect(
			t.caller.notes.chooseShare({ share: "ghost" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			t.caller.notes.chooseShare({ share: "isos" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			t.caller.notes.chooseShare({ share: "../etc" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect((await t.caller.notes.shares()).chosen).toBeNull();
	});

	test("choosing a share needs the CSRF token, no fresh login; reading the list needs neither", async () => {
		const t = await setup(["home", "notes"], { shares: [{ name: "nas1" }] });
		await expect(
			t.noCsrf.notes.chooseShare({ share: "nas1" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect((await t.caller.notes.shares()).chosen).toBeNull();
		expect(await t.caller.notes.status()).toBeTruthy();
		t.clock.now += 13 * 60 * 60 * 1000; // past the old 12 h window
		await t.caller.notes.chooseShare({ share: "nas1" });
		expect((await t.caller.notes.shares()).chosen).toBe("nas1");
	});

	test("the storage cannot be changed while attachments sit on the current one", async () => {
		const t = await setup(["home", "notes"], { shares: [{ name: "nas1" }] });
		const p = await t.caller.notes.create(page);
		await attach(t, p.id);
		expect((await t.caller.notes.status()).filesBytes).toBe(PNG.length);
		await expect(
			t.caller.notes.chooseShare({ share: "nas1" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect((await t.caller.notes.shares()).chosen).toBeNull();
		// choosing what is already chosen is not a change
		await expect(
			t.caller.notes.chooseShare({ share: null }),
		).resolves.toBeTruthy();
	});

	test("deleting a note for good deletes its attachments and the ones of its subtree first", async () => {
		const t = await setup(["home", "notes"], { shares: [] });
		const folder = await t.caller.notes.create({
			parentId: null,
			kind: "folder",
			title: "F",
		});
		const a = await t.caller.notes.create({
			parentId: folder.id,
			kind: "page",
			title: "A",
		});
		const other = await t.caller.notes.create(page);
		await attach(t, a.id);
		await attach(t, other.id);
		const stored = () => t.db.select().from(noteFile).all();
		expect(stored()).toHaveLength(2);
		const filesDir = join(t.localDir, "files");
		const names = stored().map((r) => r.storedName);
		await t.caller.notes.trash({ id: folder.id });
		await t.caller.notes.deleteForever({ id: folder.id });
		expect(stored().map((r) => r.noteId)).toEqual([other.id]);
		const gone = names.filter((n) => !existsSync(join(filesDir, n)));
		expect(gone).toHaveLength(1);
		expect((await t.caller.notes.status()).filesBytes).toBe(PNG.length);
	});

	test("a note that is not in the trash keeps its attachments when the delete is refused", async () => {
		const t = await setup(["home", "notes"], { shares: [] });
		const p = await t.caller.notes.create(page);
		await attach(t, p.id);
		await expect(
			t.caller.notes.deleteForever({ id: p.id }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(t.db.select().from(noteFile).all()).toHaveLength(1);
		expect(t.store.get(p.id)).toBeDefined();
	});

	test("a restore while the attachments are being deleted is refused, so a restored note never loses files", async () => {
		const t = await setup(["home", "notes"], { shares: [] });
		const folder = await t.caller.notes.create({
			parentId: null,
			kind: "folder",
			title: "F",
		});
		const inside = await t.caller.notes.create({
			parentId: folder.id,
			kind: "page",
			title: "In",
		});
		const other = await t.caller.notes.create(page);
		await attach(t, inside.id);
		await t.caller.notes.trash({ id: folder.id });
		await t.caller.notes.trash({ id: other.id });
		const attachments = (t.notes.files as NonNullable<NotesService["files"]>)
			.attachments;
		const real = attachments.purgeNote;
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		attachments.purgeNote = async (id) => {
			await gate;
			return real(id);
		};
		const deleting = t.caller.notes.deleteForever({ id: folder.id });
		await new Promise((resolve) => setTimeout(resolve, 20));
		// the folder, the page in it and a second delete of the same note are all refused meanwhile
		await expect(
			t.caller.notes.restore({ id: folder.id }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			t.caller.notes.restore({ id: inside.id }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			t.caller.notes.deleteForever({ id: folder.id }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		// an unrelated note is not held up
		await t.caller.notes.restore({ id: other.id });
		release();
		await deleting;
		expect(t.store.get(folder.id)).toBeUndefined();
		expect(t.db.select().from(noteFile).all()).toHaveLength(0);
		// nothing stays marked: the unrelated note can go through the trash and be deleted again
		await t.caller.notes.trash({ id: other.id });
		await t.caller.notes.deleteForever({ id: other.id });
		expect(t.store.get(other.id)).toBeUndefined();
	});

	test("when the attachments cannot be deleted the note stays in the trash", async () => {
		const t = await setup(["home", "notes"], { shares: [{ name: "nas1" }] });
		await t.caller.notes.chooseShare({ share: "nas1" });
		const p = await t.caller.notes.create(page);
		await attach(t, p.id);
		await t.caller.notes.trash({ id: p.id });
		// the share goes away: files cannot be removed from a storage that is not there
		const nas = t.notes.nas as ReturnType<typeof fakeNas>;
		nas.set("nas1", "unmounted");
		await expect(
			t.caller.notes.deleteForever({ id: p.id }),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		expect(t.store.get(p.id)?.trashedAt).not.toBeNull();
		expect(t.db.select().from(noteFile).all()).toHaveLength(1);
		expect(t.seen.some((c) => c.kind === "deleted")).toBe(false);
		// back again: the delete goes through
		nas.set("nas1", "mounted");
		await t.caller.notes.deleteForever({ id: p.id });
		expect(t.store.get(p.id)).toBeUndefined();
		expect(t.db.select().from(noteFile).all()).toHaveLength(0);
	});
});

describe("notes router: the bind and uploads that are under way", () => {
	/** An upload into the note whose body the test feeds by hand. */
	function slowAttach(t: Setup, noteId: string) {
		const body = new PassThrough();
		const done = (
			t.notes.files as NonNullable<NotesService["files"]>
		).attachments
			.store({ noteId, name: "a.png", size: PNG.length, stream: body })
			.then(
				(value) => ({ value }),
				(error: unknown) => ({ error }),
			);
		body.write(PNG.subarray(0, 10));
		return {
			finish: async () => {
				body.end(PNG.subarray(10));
				return done;
			},
		};
	}

	test("choosing a share asks the helper to bind it, and none asks it to unbind", async () => {
		const t = await setup(["home", "notes"], { shares: [{ name: "nas1" }] });
		const status = await t.caller.notes.chooseShare({ share: "nas1" });
		expect(t.helperCalls()).toEqual([["notes.bind.start", { share: "nas1" }]]);
		expect(status.storage).toMatchObject({ kind: "nas", share: "nas1" });
		await t.caller.notes.chooseShare({ share: null });
		expect(t.helperCalls().at(-1)).toEqual(["notes.bind.stop", {}]);
		expect((await t.caller.notes.status()).storage.kind).toBe("local");
	});

	test("a share the helper cannot bind is not chosen: the old choice stands", async () => {
		const t = await setup(["home", "notes"], { shares: [{ name: "nas1" }] });
		t.failHelper(new Error("The share did not mount"));
		await expect(
			t.caller.notes.chooseShare({ share: "nas1" }),
		).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
			message: expect.stringContaining("did not mount"),
		});
		expect((await t.caller.notes.shares()).chosen).toBeNull();
		expect((await t.caller.notes.status()).storage.kind).toBe("local");
		expect(t.rows().some((r) => r.action === "notes.storage")).toBe(false);
	});

	test("going back to this machine takes the bind down BEFORE the choice is stored, so nothing is written in between", async () => {
		const t = await setup(["home", "notes"], { shares: [{ name: "nas1" }] });
		await t.caller.notes.chooseShare({ share: "nas1" });
		const bind = t.notes.bind as NonNullable<NotesService["bind"]>;
		const real = bind.stop;
		let chosenWhenStopped: string | null | undefined;
		bind.stop = async () => {
			chosenWhenStopped = readNotesStorageSettings(t.db).share;
			await real();
		};
		await t.caller.notes.chooseShare({ share: null });
		expect(chosenWhenStopped).toBe("nas1");
		expect((await t.caller.notes.shares()).chosen).toBeNull();
	});

	test("a bind that cannot be taken down leaves the old choice untouched", async () => {
		const t = await setup(["home", "notes"], { shares: [{ name: "nas1" }] });
		await t.caller.notes.chooseShare({ share: "nas1" });
		t.failHelper(new Error("busy"));
		await expect(
			t.caller.notes.chooseShare({ share: null }),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		t.failHelper(null);
		expect((await t.caller.notes.shares()).chosen).toBe("nas1");
		expect(t.rows().filter((r) => r.action === "notes.storage")).toHaveLength(
			1,
		);
	});

	test("rows of notes that are gone are swept first: they do not block a change, a live attachment does", async () => {
		const t = await setup(["home", "notes"], { shares: [{ name: "nas1" }] });
		const gone = await t.caller.notes.create(page);
		await attach(t, gone.id);
		t.db.delete(note).where(eq(note.id, gone.id)).run();
		await expect(
			t.caller.notes.chooseShare({ share: "nas1" }),
		).resolves.toBeTruthy();
		expect(t.db.select().from(noteFile).all()).toHaveLength(0);
	});

	test("choosing is refused while an upload runs, and nothing changes", async () => {
		const t = await setup(["home", "notes"], { shares: [{ name: "nas1" }] });
		const p = await t.caller.notes.create(page);
		const up = slowAttach(t, p.id);
		await new Promise((r) => setTimeout(r, 30));
		await expect(
			t.caller.notes.chooseShare({ share: "nas1" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect((await t.caller.notes.shares()).chosen).toBeNull();
		expect(t.helperCalls()).toEqual([]);
		await up.finish();
		// the same call goes through once the upload is done... but the attachment now blocks the change (files are not moved)
		await expect(
			t.caller.notes.chooseShare({ share: "nas1" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	test("deleting a note for good is refused while a file is still being uploaded into it, and then the upload cannot land", async () => {
		const t = await setup(["home", "notes"], { shares: [] });
		const p = await t.caller.notes.create(page);
		const up = slowAttach(t, p.id);
		await new Promise((r) => setTimeout(r, 30));
		await t.caller.notes.trash({ id: p.id });
		await expect(
			t.caller.notes.deleteForever({ id: p.id }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(t.store.get(p.id)).toBeDefined();
		// the upload ends: the note is in the trash, so the file is refused and nothing is left behind
		const out = await up.finish();
		expect((out as { error: { status: number } }).error.status).toBe(409);
		expect(t.db.select().from(noteFile).all()).toHaveLength(0);
		await t.caller.notes.deleteForever({ id: p.id });
		expect(t.store.get(p.id)).toBeUndefined();
		expect((await t.caller.notes.status()).filesBytes).toBe(0);
	});
});
