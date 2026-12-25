import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { note, noteFile } from "../db/schema.js";
import { fakeNas } from "../stacks/nas-test-support.js";
import {
	AttachmentFailure,
	type Attachments,
	createAttachments,
} from "./attachments.js";
import { type NotesRoot, resolveNotesRoot } from "./storage.js";

const PNG = Buffer.concat([
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
	Buffer.alloc(64, 7),
]);
const NOTE = "abcde1234567";

let dir = "";
let root = "";
let now = 1_000_000;
let nextId = 0;
let rootState: NotesRoot;
let free: number | null = null;
let db: ReturnType<typeof openDb>;
let att: Attachments;

const stream = (...chunks: Buffer[]) => Readable.from(chunks);
/** The page an attachment belongs to: an upload is refused at the end for a note that does not exist. */
const addPage = (id: string, trashedAt: number | null = null) =>
	db
		.insert(note)
		.values({
			id,
			parentId: null,
			kind: "page",
			title: id,
			sort: 0,
			createdAt: 1,
			updatedAt: 1,
			trashedAt,
		})
		.onConflictDoNothing()
		.run();
const put = (
	buf: Buffer,
	opts: {
		name?: string;
		size?: number;
		noteId?: string;
		signal?: AbortSignal;
	} = {},
) => {
	if (/^[a-z0-9]{12}$/.test(opts.noteId ?? NOTE)) addPage(opts.noteId ?? NOTE);
	return att.store({
		noteId: opts.noteId ?? NOTE,
		name: opts.name ?? "pic.png",
		size: opts.size ?? buf.length,
		stream: stream(buf),
		signal: opts.signal,
	});
};
const failure = async (p: Promise<unknown>): Promise<AttachmentFailure> => {
	try {
		await p;
	} catch (error) {
		expect(error).toBeInstanceOf(AttachmentFailure);
		return error as AttachmentFailure;
	}
	throw new Error("expected a failure");
};
const filesOnDisk = () =>
	existsSync(join(root, "files")) ? readdirSync(join(root, "files")) : [];
const tmpOnDisk = () =>
	existsSync(join(root, ".tmp")) ? readdirSync(join(root, ".tmp")) : [];

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-notes-att-"));
	root = join(dir, "notes");
	now = 1_000_000;
	nextId = 0;
	free = null;
	rootState = { kind: "local", root };
	db = openDb(":memory:");
	runMigrations(db);
	addPage(NOTE);
	att = createAttachments({
		db,
		clock: () => now,
		root: async () => rootState,
		newId: () => `f${String(++nextId).padStart(11, "0")}`,
		freeBytes: async () => free,
		limits: { maxFileBytes: 1024, maxFilesPerMinute: 3, reserveBytes: 100 },
		// long enough that a busy machine never drops an upload a test holds open
		idleMs: 20_000,
	});
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

describe("store", () => {
	test("keeps a PNG under a server-chosen name and answers with the sniffed type", async () => {
		const info = await put(PNG, { name: "../../My Photo.png" });
		expect(info).toEqual({
			fileId: "f00000000001",
			name: "My Photo.png",
			size: PNG.length,
			mime: "image/png",
			url: "/api/notes/files/f00000000001",
		});
		const [stored] = filesOnDisk();
		expect(stored).toMatch(/^[0-9a-f]{32}\.png$/);
		expect(readFileSync(join(root, "files", stored as string))).toEqual(PNG);
		expect(statSync(join(root, "files", stored as string)).mode & 0o777).toBe(
			0o600,
		);
		expect(tmpOnDisk()).toEqual([]);
		const row = db.select().from(noteFile).get();
		expect(row).toMatchObject({
			id: "f00000000001",
			noteId: NOTE,
			name: "My Photo.png",
			mime: "image/png",
			size: PNG.length,
			storedName: stored,
			createdAt: now,
		});
		expect(row?.sha256).toMatch(/^[0-9a-f]{64}$/);
		expect(att.filesBytes()).toBe(PNG.length);
	});

	test("a hostile name never reaches the disk path", async () => {
		for (const name of [
			"../../../etc/passwd",
			"..\\..\\x.png",
			"a\u0000.png",
			"/etc/cron.d/x",
			"‮gnp.exe",
		]) {
			await put(PNG, { name });
			now += 61_000; // keep clear of the per-minute limit
		}
		const names = filesOnDisk();
		expect(names).toHaveLength(5);
		for (const n of names) expect(n).toMatch(/^[0-9a-f]{32}\.png$/);
		expect(existsSync(join(dir, "etc"))).toBe(false);
	});

	test("the type comes from the bytes, not from the name", async () => {
		const exe = Buffer.concat([Buffer.from("MZ"), Buffer.alloc(40, 0)]);
		expect((await failure(put(exe, { name: "innocent.png" }))).status).toBe(
			415,
		);
		const text = Buffer.from("just text, called a png");
		const info = await put(text, { name: "fake.png" });
		expect(info.mime).toBe("text/plain");
		expect(filesOnDisk()[0]).toMatch(/\.txt$/);
	});

	test("SVG and HTML are kept but stored as .txt and typed as download-only", async () => {
		const svg = Buffer.from(
			'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
		);
		const info = await put(svg, { name: "x.svg" });
		expect(info.mime).toBe("image/svg+xml");
		expect(filesOnDisk()[0]).toMatch(/\.txt$/);
		const opened = await att.open(info.fileId);
		expect(opened.inline).toBe(false);
		expect(opened.downloadName).toBe("x.svg");
		opened.stream.destroy();
	});

	test("refuses a declared size over the limit before reading anything", async () => {
		const f = await failure(put(PNG, { size: 2048 }));
		expect(f.status).toBe(413);
		expect(filesOnDisk()).toEqual([]);
		expect(tmpOnDisk()).toEqual([]);
	});

	test("aborts and deletes a body that is longer than it declared", async () => {
		const big = Buffer.concat([PNG, Buffer.alloc(900, 1)]);
		const f = await failure(put(big, { size: PNG.length }));
		expect(f.status).toBe(400);
		expect(filesOnDisk()).toEqual([]);
		expect(tmpOnDisk()).toEqual([]);
		expect(db.select().from(noteFile).all()).toEqual([]);
	});

	test("a declared size that lies about the limit is stopped while streaming", async () => {
		const big = Buffer.concat([PNG, Buffer.alloc(2000, 1)]);
		// declares 1000 (allowed) but sends 2064 bytes in two chunks
		const f = await failure(
			att.store({
				noteId: NOTE,
				name: "a.png",
				size: 1000,
				stream: stream(big.subarray(0, 900), big.subarray(900)),
			}),
		);
		expect([400, 413]).toContain(f.status);
		expect(filesOnDisk()).toEqual([]);
		expect(tmpOnDisk()).toEqual([]);
	});

	test("a body shorter than declared is refused and cleaned", async () => {
		const f = await failure(put(PNG, { size: PNG.length + 10 }));
		expect(f.status).toBe(400);
		expect(filesOnDisk()).toEqual([]);
		expect(tmpOnDisk()).toEqual([]);
	});

	test("refuses an empty file", async () => {
		expect((await failure(put(Buffer.alloc(0)))).status).toBe(400);
	});

	test("an aborted request leaves nothing behind", async () => {
		const abort = new AbortController();
		const body = new Readable({ read() {} });
		const pending = att.store({
			noteId: NOTE,
			name: "a.png",
			size: 500,
			stream: body,
			signal: abort.signal,
		});
		body.push(PNG);
		await new Promise((r) => setTimeout(r, 20));
		abort.abort();
		await failure(pending);
		expect(filesOnDisk()).toEqual([]);
		expect(tmpOnDisk()).toEqual([]);
	});

	test("a stalled upload is dropped after the idle time", async () => {
		const impatient = createAttachments({
			db,
			clock: () => now,
			root: async () => rootState,
			idleMs: 200,
		});
		const body = new Readable({ read() {} });
		const pending = impatient.store({
			noteId: NOTE,
			name: "a.png",
			size: 500,
			stream: body,
		});
		body.push(PNG);
		const f = await failure(pending);
		expect(f.status).toBe(408);
		expect(tmpOnDisk()).toEqual([]);
	});

	test("at most N files per minute, counted on the clock", async () => {
		for (let i = 0; i < 3; i++) await put(PNG);
		const f = await failure(put(PNG));
		expect(f.status).toBe(429);
		expect(filesOnDisk()).toHaveLength(3);
		now += 61_000;
		await put(PNG);
		expect(filesOnDisk()).toHaveLength(4);
	});

	test("only a few uploads run at the same time", async () => {
		const many = createAttachments({
			db,
			clock: () => now,
			root: async () => rootState,
			limits: { maxConcurrent: 2, maxFilesPerMinute: 99 },
			idleMs: 150,
		});
		const hang = () => {
			const body = new Readable({ read() {} });
			body.push(PNG);
			return many.store({
				noteId: NOTE,
				name: "a.png",
				size: 500,
				stream: body,
			});
		};
		const first = [hang(), hang()];
		await new Promise((r) => setTimeout(r, 20));
		const third = await failure(
			many.store({
				noteId: NOTE,
				name: "a.png",
				size: PNG.length,
				stream: stream(PNG),
			}),
		);
		expect(third.status).toBe(429);
		await Promise.allSettled(first); // the stalled ones are dropped by the idle timer
		await many.store({
			noteId: NOTE,
			name: "a.png",
			size: PNG.length,
			stream: stream(PNG),
		});
	});

	test("a share that is down is a 503 and nothing is written locally", async () => {
		const nas = fakeNas(
			[{ name: "nas", state: "unmounted" }],
			join(dir, "mnt"),
		);
		mkdirSync(join(dir, "mnt", "nas"), { recursive: true });
		db.$client
			.prepare(
				"insert into setting (key, value, updated_at) values ('notes.storage', '{\"share\":\"nas\"}', 1)",
			)
			.run();
		const local = join(dir, "local-notes");
		const down = createAttachments({
			db,
			clock: () => now,
			root: () => resolveNotesRoot({ db, nas, localDir: local }),
		});
		const f = await failure(
			down.store({
				noteId: NOTE,
				name: "a.png",
				size: PNG.length,
				stream: stream(PNG),
			}),
		);
		expect(f.status).toBe(503);
		expect(f.message).toMatch(/nas/);
		expect(existsSync(local)).toBe(false);
		expect(existsSync(join(dir, "mnt", "nas", "neo-notes"))).toBe(false);
	});

	test("unconfigured storage is a 503", async () => {
		rootState = {
			kind: "unconfigured",
			warning: "Notes storage is not set up",
		};
		expect((await failure(put(PNG))).status).toBe(503);
	});

	test("not enough free space is a 507", async () => {
		free = PNG.length + 50; // reserve is 100
		expect((await failure(put(PNG))).status).toBe(507);
		free = PNG.length + 100;
		await put(PNG);
	});

	test("a failing database insert removes the stored file", async () => {
		const dup = createAttachments({
			db,
			clock: () => now,
			root: async () => rootState,
			newId: () => "samesamesame",
		});
		await dup.store({
			noteId: NOTE,
			name: "a.png",
			size: PNG.length,
			stream: stream(PNG),
		});
		const before = filesOnDisk();
		await expect(
			dup.store({
				noteId: NOTE,
				name: "b.png",
				size: PNG.length,
				stream: stream(PNG),
			}),
		).rejects.toThrow();
		expect(filesOnDisk()).toEqual(before);
		expect(tmpOnDisk()).toEqual([]);
	});

	test("refuses a note id that is not an id", async () => {
		expect((await failure(put(PNG, { noteId: "../x" }))).status).toBe(400);
	});
});

describe("open", () => {
	test("streams the stored bytes with the type and size from the database", async () => {
		const info = await put(PNG);
		const opened = await att.open(info.fileId);
		expect(opened).toMatchObject({
			mime: "image/png",
			size: PNG.length,
			inline: true,
			name: "pic.png",
		});
		const chunks: Buffer[] = [];
		for await (const c of opened.stream) chunks.push(c as Buffer);
		expect(Buffer.concat(chunks)).toEqual(PNG);
	});

	test("a PDF is a download", async () => {
		const pdf = Buffer.from("%PDF-1.7\n1 0 obj\n");
		const info = await put(pdf, { name: "Report" });
		const opened = await att.open(info.fileId);
		expect(opened.inline).toBe(false);
		expect(opened.downloadName).toBe("Report.pdf");
		opened.stream.destroy();
	});

	test("an inline type that is not an allow-listed image is never inline", async () => {
		const info = await put(PNG);
		db.$client.prepare("update note_file set mime = 'text/html'").run();
		const opened = await att.open(info.fileId);
		expect(opened.inline).toBe(false);
		opened.stream.destroy();
	});

	test.each(["", "nope", "../etc/passwd", "ABCDEFGHIJKL", "f00000000099"])(
		"%j is a 404",
		async (id) => {
			expect((await failure(att.open(id))).status).toBe(404);
		},
	);

	test("a file that vanished from the storage is a 404, a down storage a 503", async () => {
		const info = await put(PNG);
		unlinkSync(join(root, "files", filesOnDisk()[0] as string));
		expect((await failure(att.open(info.fileId))).status).toBe(404);
		rootState = {
			kind: "down",
			share: "nas",
			warning: "The NAS share nas is not mounted",
		};
		expect((await failure(att.open(info.fileId))).status).toBe(503);
	});

	test("a file that changed size or became a link is refused", async () => {
		const info = await put(PNG);
		const stored = join(root, "files", filesOnDisk()[0] as string);
		writeFileSync(stored, "short");
		expect((await failure(att.open(info.fileId))).status).toBe(404);
		unlinkSync(stored);
		writeFileSync(join(dir, "secret"), PNG);
		symlinkSync(join(dir, "secret"), stored);
		expect((await failure(att.open(info.fileId))).status).toBe(404);
	});

	test("a stored name that tries to leave the folder is refused", async () => {
		const info = await put(PNG);
		db.$client
			.prepare("update note_file set stored_name = '../secret.png'")
			.run();
		writeFileSync(join(root, "secret.png"), PNG);
		expect((await failure(att.open(info.fileId))).status).toBe(404);
	});
});

describe("lookup and purge", () => {
	test("lookup gives the backup writer the stored name and display name", async () => {
		const info = await put(PNG);
		expect(att.lookup(info.fileId)).toEqual({
			name: "pic.png",
			storedName: filesOnDisk()[0],
			mime: "image/png",
		});
		expect(att.lookup("nope")).toBeNull();
	});

	test("purgeNote deletes the files and rows of one note only", async () => {
		await put(PNG);
		await put(PNG, { noteId: "zzzzzzzzzzzz" });
		expect(await att.purgeNote(NOTE)).toBe(1);
		expect(filesOnDisk()).toHaveLength(1);
		expect(db.select().from(noteFile).all()).toHaveLength(1);
		rootState = { kind: "down", warning: "down" };
		await expect(att.purgeNote("zzzzzzzzzzzz")).rejects.toBeInstanceOf(
			AttachmentFailure,
		);
		expect(db.select().from(noteFile).all()).toHaveLength(1);
	});
});

/** An upload whose body the test feeds by hand, so the world can change while it is under way. */
function slowUpload(noteId = NOTE) {
	const body = new PassThrough();
	const result = att
		.store({
			noteId,
			name: "slow.png",
			size: PNG.length,
			stream: body,
		})
		.then(
			(value) => ({ value }),
			(error: unknown) => ({ error }),
		);
	const half = Math.floor(PNG.length / 2);
	return {
		start: async () => {
			body.write(PNG.subarray(0, half));
			// let the first chunk reach the file
			await new Promise((r) => setTimeout(r, 30));
		},
		finish: async () => {
			body.end(PNG.subarray(half));
			return result;
		},
	};
}

describe("an upload that is under way while the world changes", () => {
	const orphanless = () => {
		expect(db.select().from(noteFile).all()).toHaveLength(0);
		expect(filesOnDisk()).toEqual([]);
		expect(tmpOnDisk()).toEqual([]);
	};

	test("the note is trashed meanwhile: 409, no row, no file", async () => {
		const up = slowUpload();
		await up.start();
		db.update(note).set({ trashedAt: 5 }).where(eq(note.id, NOTE)).run();
		const out = await up.finish();
		expect((out as { error: AttachmentFailure }).error).toMatchObject({
			status: 409,
		});
		orphanless();
	});

	test("the note is deleted meanwhile: 409, no row, no file, and nothing for the sweep to find", async () => {
		const up = slowUpload();
		await up.start();
		db.delete(note).where(eq(note.id, NOTE)).run();
		const out = await up.finish();
		expect((out as { error: AttachmentFailure }).error).toMatchObject({
			status: 409,
		});
		orphanless();
		expect(await att.sweep()).toEqual({ rows: 0, files: 0 });
	});

	test("the storage changes meanwhile: 409, and the file is removed from the place it was written to", async () => {
		const up = slowUpload();
		await up.start();
		rootState = { kind: "local", root: join(dir, "elsewhere") };
		const out = await up.finish();
		expect((out as { error: AttachmentFailure }).error).toMatchObject({
			status: 409,
		});
		expect(db.select().from(noteFile).all()).toHaveLength(0);
		expect(filesOnDisk()).toEqual([]);
		expect(tmpOnDisk()).toEqual([]);
	});

	test("a share that is given up for another one counts as a change", async () => {
		mkdirSync(root, { recursive: true, mode: 0o700 });
		rootState = { kind: "nas", root, share: "one" };
		const up = slowUpload();
		await up.start();
		rootState = { kind: "nas", root, share: "two" };
		const out = await up.finish();
		expect((out as { error: AttachmentFailure }).error).toMatchObject({
			status: 409,
		});
		expect(db.select().from(noteFile).all()).toHaveLength(0);
	});

	test("nothing changes: the upload commits", async () => {
		const up = slowUpload();
		await up.start();
		const out = await up.finish();
		expect((out as { value: { fileId: string } }).value.fileId).toBeTruthy();
		expect(db.select().from(noteFile).all()).toHaveLength(1);
	});

	test("the uploads that are running are counted per note and in all, also after a failure", async () => {
		addPage("otherpage123");
		expect(att.activeUploads()).toBe(0);
		const a = slowUpload();
		const b = slowUpload("otherpage123");
		await a.start();
		await b.start();
		expect(att.activeUploads()).toBe(2);
		expect(att.activeUploads(NOTE)).toBe(1);
		expect(att.activeUploads("otherpage123")).toBe(1);
		expect(att.activeUploads("nothingatall")).toBe(0);
		db.delete(note).where(eq(note.id, NOTE)).run();
		await a.finish();
		expect(att.activeUploads(NOTE)).toBe(0);
		expect(att.activeUploads()).toBe(1);
		await b.finish();
		expect(att.activeUploads()).toBe(0);
	});
});

describe("the sweep", () => {
	const old = (path: string) => utimesSync(path, 0, 0);

	test("rows and files of notes that are gone are removed, others stay", async () => {
		await put(PNG);
		await put(PNG, { noteId: "gonenote1234" });
		expect(filesOnDisk()).toHaveLength(2);
		// the row exists but its note does not (an upload that raced a delete before the commit check, an older bug)
		db.delete(note).where(eq(note.id, "gonenote1234")).run();
		expect(att.filesBytes()).toBe(PNG.length);
		expect(await att.sweep()).toEqual({ rows: 1, files: 1 });
		expect(
			db
				.select()
				.from(noteFile)
				.all()
				.map((r) => r.noteId),
		).toEqual([NOTE]);
		expect(filesOnDisk()).toHaveLength(1);
	});

	test("a row of a note that is gone is neither served nor counted", async () => {
		const info = await put(PNG, { noteId: "gonenote1234" });
		db.delete(note).where(eq(note.id, "gonenote1234")).run();
		expect(att.filesBytes()).toBe(0);
		expect((await failure(att.open(info.fileId))).status).toBe(404);
	});

	test("a file of a trashed note is still served and counted (until deleted for good)", async () => {
		const info = await put(PNG);
		db.update(note).set({ trashedAt: 5 }).where(eq(note.id, NOTE)).run();
		expect(att.filesBytes()).toBe(PNG.length);
		const opened = await att.open(info.fileId);
		opened.stream.destroy();
	});

	/** What was set aside, by its path below `.orphaned/<timestamp>/`. */
	const aside = () => {
		const at = join(root, ".orphaned");
		if (!existsSync(at)) return {} as Record<string, Buffer>;
		return Object.fromEntries(
			readdirSync(at).flatMap((stamp) =>
				readdirSync(join(at, stamp, "files")).map(
					(name) =>
						[
							`files/${name}`,
							readFileSync(join(at, stamp, "files", name)),
						] as const,
				),
			),
		);
	};

	test("a database that was reinstalled or restored knows no file of the share: they are set aside, never deleted", async () => {
		await put(PNG);
		const stored = filesOnDisk()[0] as string;
		old(join(root, "files", stored));
		// the database is lost (or an older copy is put back): no row, and no page either
		db.delete(noteFile).run();
		db.delete(note).run();
		now = 10_000_000;
		expect(await att.sweep()).toEqual({ rows: 0, files: 1 });
		expect(filesOnDisk()).toEqual([]);
		expect(aside()).toEqual({ [`files/${stored}`]: PNG });
	});

	test("a set-aside file never lands on one that is there", async () => {
		const name = `${"a".repeat(32)}.png`;
		await put(PNG);
		writeFileSync(join(root, "files", name), PNG);
		old(join(root, "files", name));
		now = 10_000_000;
		const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
		mkdirSync(join(root, ".orphaned", stamp, "files"), { recursive: true });
		writeFileSync(join(root, ".orphaned", stamp, "files", name), "earlier");
		expect(await att.sweep()).toEqual({ rows: 0, files: 0 });
		expect(filesOnDisk()).toContain(name);
		expect(aside()[`files/${name}`]).toEqual(Buffer.from("earlier"));
	});

	test("a leftover behind thousands of known files is still found", async () => {
		await put(PNG);
		const filesDir = join(root, "files");
		const row = db
			.select()
			.from(noteFile)
			.get() as typeof noteFile.$inferSelect;
		db.transaction((tx) => {
			for (let i = 0; i < 2100; i++) {
				const storedName = `${String(i).padStart(32, "0")}.png`;
				tx.insert(noteFile)
					.values({ ...row, id: `k${String(i).padStart(11, "0")}`, storedName })
					.run();
				writeFileSync(join(filesDir, storedName), "x");
			}
		});
		const leftover = `${"f".repeat(32)}.png`;
		writeFileSync(join(filesDir, leftover), PNG);
		old(join(filesDir, leftover));
		now = 10_000_000;
		expect(await att.sweep()).toEqual({ rows: 0, files: 1 });
		expect(aside()).toEqual({ [`files/${leftover}`]: PNG });
	});

	test("files that no row names are set aside when they are old; young ones, odd names and rows' files stay", async () => {
		await put(PNG);
		const kept = filesOnDisk()[0] as string;
		const filesDir = join(root, "files");
		const orphanOld = `${"a".repeat(32)}.png`;
		const orphanYoung = `${"b".repeat(32)}.png`;
		writeFileSync(join(filesDir, orphanOld), PNG);
		writeFileSync(join(filesDir, orphanYoung), PNG);
		writeFileSync(join(filesDir, "notes-by-hand.txt"), "mine");
		old(join(filesDir, orphanOld));
		old(join(filesDir, "notes-by-hand.txt"));
		old(join(filesDir, kept));
		utimesSync(join(filesDir, orphanYoung), now / 1000, now / 1000);
		const result = await att.sweep();
		expect(result).toEqual({ rows: 0, files: 1 });
		expect(filesOnDisk().sort()).toEqual(
			[kept, orphanYoung, "notes-by-hand.txt"].sort(),
		);
		expect(aside()).toEqual({ [`files/${orphanOld}`]: PNG });
	});

	test("leftover temporary uploads go when they are old, the backup's temporary files are not touched", async () => {
		await put(PNG);
		const tmpDir = join(root, ".tmp");
		const up = `up-${"c".repeat(24)}`;
		writeFileSync(join(tmpDir, up), "x");
		writeFileSync(join(tmpDir, "bk-1234"), "x");
		old(join(tmpDir, up));
		old(join(tmpDir, "bk-1234"));
		now = 10_000_000;
		await att.sweep();
		expect(tmpOnDisk()).toEqual(["bk-1234"]);
	});

	test("a storage that is not usable throws and keeps the rows for the next pass", async () => {
		await put(PNG, { noteId: "gonenote1234" });
		db.delete(note).where(eq(note.id, "gonenote1234")).run();
		rootState = { kind: "down", warning: "down" };
		await expect(att.sweep()).rejects.toBeInstanceOf(AttachmentFailure);
		expect(db.select().from(noteFile).all()).toHaveLength(1);
		rootState = { kind: "local", root };
		expect(await att.sweep()).toMatchObject({ rows: 1 });
	});

	test.each(["the sweep", "deleting the page for good"])(
		"%s keeps the rows when the mount goes away under it: a file not found is not a file deleted",
		async (what) => {
			await put(PNG, { noteId: "gonenote1234" });
			if (what === "the sweep")
				db.delete(note).where(eq(note.id, "gonenote1234")).run();
			// there when it was asked first; then the mount is gone and only the empty folder under it is left
			const mounted: NotesRoot = { kind: "nas", root, share: "nas" };
			let asked = 0;
			const stored = join(root, "files", filesOnDisk()[0] as string);
			const other = createAttachments({
				db,
				clock: () => now,
				root: async () => {
					if (++asked === 1) {
						renameSync(stored, join(dir, "away"));
						return mounted;
					}
					return { kind: "down", warning: "down" };
				},
			});
			const work =
				what === "the sweep" ? other.sweep() : other.purgeNote("gonenote1234");
			expect(await failure(work)).toMatchObject({
				status: 409,
				// the storage's own words: it did not change, it is away
				message: "down",
			});
			expect(db.select().from(noteFile).all()).toHaveLength(1);
		},
	);

	test("on a share, age is the share's own clock: a neod clock far ahead does not make fresh files look old", async () => {
		mkdirSync(root, { recursive: true });
		rootState = { kind: "nas", root, share: "nas" };
		await put(PNG);
		const filesDir = join(root, "files");
		const fresh = `${"d".repeat(32)}.png`;
		const stale = `${"e".repeat(32)}.png`;
		writeFileSync(join(filesDir, fresh), PNG);
		writeFileSync(join(filesDir, stale), PNG);
		old(join(filesDir, stale));
		// neo's clock says it is hours later than the share thinks
		now = Date.now() + 5 * 3_600_000;
		const result = await att.sweep();
		expect(result).toEqual({ rows: 0, files: 1 });
		expect(filesOnDisk()).toContain(fresh);
		expect(filesOnDisk()).not.toContain(stale);
		// the probe that read the clock is gone again
		expect(tmpOnDisk().filter((n) => n.startsWith("clock-"))).toEqual([]);
	});

	test("files that no row names are left alone while an upload is running", async () => {
		await put(PNG);
		const orphanOld = `${"a".repeat(32)}.png`;
		const stray = `up-${"c".repeat(24)}`;
		writeFileSync(join(root, "files", orphanOld), PNG);
		writeFileSync(join(root, ".tmp", stray), "x");
		old(join(root, "files", orphanOld));
		old(join(root, ".tmp", stray));
		const up = slowUpload();
		await up.start();
		expect(att.activeUploads()).toBe(1);
		now = 10_000_000;
		expect(await att.sweep()).toEqual({ rows: 0, files: 0 });
		expect(filesOnDisk()).toContain(orphanOld);
		expect(tmpOnDisk()).toContain(stray);
		await up.finish();
		// nothing runs any more: the next pass removes them
		expect(await att.sweep()).toEqual({ rows: 0, files: 2 });
	});

	test("rows are counted for the storage change check even when their note is gone, until the sweep removes them", async () => {
		await put(PNG, { noteId: "gonenote1234" });
		db.delete(note).where(eq(note.id, "gonenote1234")).run();
		expect(att.filesBytes()).toBe(0);
		expect(att.rowCount()).toBe(1);
		await att.sweep();
		expect(att.rowCount()).toBe(0);
	});
});
