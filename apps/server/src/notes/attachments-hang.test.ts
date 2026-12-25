import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { driver, turns, until } from "../../test/hang.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { note } from "../db/schema.js";
import { AttachmentFailure, createAttachments } from "./attachments.js";

// A hung NFS server never answers `open`. The mock below plays that server for the files folder only.
const hooks = vi.hoisted(() => ({
	open: null as null | ((path: string, ...rest: unknown[]) => Promise<unknown>),
	real: null as null | ((...args: unknown[]) => Promise<unknown>),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs/promises")>();
	hooks.real = real.open as unknown as (...args: unknown[]) => Promise<unknown>;
	return {
		...real,
		open: (path: string, ...rest: unknown[]) =>
			hooks.open
				? hooks.open(path, ...rest)
				: (real.open as (...a: unknown[]) => Promise<unknown>)(path, ...rest),
	};
});

const PNG = Buffer.concat([
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
	Buffer.alloc(64, 7),
]);
const NOTE = "abcde1234567";
// The deadlines of these tests are fake timers: they pass when `drive` or `pass` says so, not when the machine is slow.
const DEADLINE_MS = 5000;

type Tracked = {
	handle: FileHandle;
	path: string;
	closes: number;
	/** While set, the handle's close waits for it. */
	gate: Promise<void> | null;
	/** Lets a held close come back. */
	ungate: () => void;
	realClose: () => Promise<void>;
};
type Held = {
	path: string;
	/** Answers the held call with the real handle (watched), or with an error. */
	release: (opts?: { holdClose?: boolean }) => Promise<Tracked>;
	fail: (error: Error) => void;
};

let dir = "";
let db: ReturnType<typeof openDb>;
let tracked: Tracked[] = [];
let held: Held[] = [];
/** Closes that were started on a handle whose close is held back. */
let hungCloses = 0;
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);

const real = (path: string, ...rest: unknown[]) =>
	(hooks.real as (...a: unknown[]) => Promise<unknown>)(path, ...rest);
const watch = (
	handle: FileHandle,
	path: string,
	holdClose = false,
): Tracked => {
	const t: Tracked = {
		handle,
		path,
		closes: 0,
		gate: null,
		ungate: () => {},
		realClose: handle.close.bind(handle),
	};
	if (holdClose)
		t.gate = new Promise<void>((resolve) => {
			t.ungate = resolve;
		});
	handle.close = async () => {
		t.closes++;
		if (t.gate) {
			hungCloses++;
			await t.gate;
		}
		return t.realClose();
	};
	tracked.push(t);
	return t;
};
/** Holds back the `open` of the paths that match; the other opens run for real. Handles are watched. */
const holdOpens = (match: (path: string) => boolean) => {
	hooks.open = (path, ...rest) => {
		if (!match(path))
			return real(path, ...rest).then(
				(h) => watch(h as FileHandle, path).handle,
			);
		return new Promise((resolve, reject) => {
			held.push({
				path,
				fail: reject,
				release: async (opts) => {
					const handle = (await real(path, ...rest)) as FileHandle;
					const t = watch(handle, path, opts?.holdClose);
					resolve(handle);
					return t;
				},
			});
		});
	};
};
/** Runs `work` to its end; the deadline of every call that hangs passes. */
const drive = driver(() => held.length + hungCloses, DEADLINE_MS);
/** The deadline passes for the calls that wait now (they are waiting for a slot, no real call is on its way). */
const pass = async () => {
	await turns();
	await vi.advanceTimersByTimeAsync(DEADLINE_MS + 1);
};

beforeEach(() => {
	// only the deadline timers are fake; promises, setImmediate and file calls are real
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	dir = mkdtempSync(join(tmpdir(), "neo-notes-hang-"));
	db = openDb(":memory:");
	runMigrations(db);
	db.insert(note)
		.values({
			id: NOTE,
			parentId: null,
			kind: "page",
			title: NOTE,
			sort: 0,
			createdAt: 1,
			updatedAt: 1,
			trashedAt: null,
		})
		.run();
	tracked = [];
	held = [];
	hungCloses = 0;
	unhandled.length = 0;
	process.on("unhandledRejection", onUnhandled);
});
afterEach(async () => {
	process.off("unhandledRejection", onUnhandled);
	hooks.open = null;
	// whatever a test left open (on purpose, or because the code under test did not close it)
	for (const t of tracked) await t.realClose().catch(() => {});
	vi.useRealTimers();
	rmSync(dir, { recursive: true, force: true });
});

const make = (extra: Partial<Parameters<typeof createAttachments>[0]> = {}) =>
	createAttachments({
		db,
		clock: () => 1_000_000,
		root: async () => ({ kind: "local", root: join(dir, "notes") }),
		limits: { maxShareIo: 2, maxFilesPerMinute: 99 },
		fileDeadlineMs: DEADLINE_MS,
		idleMs: 3_600_000,
		...extra,
	});
const stored = async (att: ReturnType<typeof make>) =>
	att.store({
		noteId: NOTE,
		name: "a.png",
		size: PNG.length,
		stream: Readable.from([PNG]),
	});

describe("reads while the share hangs", () => {
	test("at most maxShareIo opens are ever stuck; the rest fail with 503 and the slots come back when the calls do", async () => {
		const att = make();
		const info = await stored(att);
		holdOpens((p) => p.includes("/files/"));
		// a note with many images: eight reads at once
		const results = await drive(
			Promise.allSettled(
				Array.from({ length: 8 }, () => att.open(info.fileId)),
			),
		);
		expect(held).toHaveLength(2);
		for (const r of results) {
			expect(r.status).toBe("rejected");
			expect((r as PromiseRejectedResult).reason).toBeInstanceOf(
				AttachmentFailure,
			);
			expect((r as PromiseRejectedResult).reason.status).toBe(503);
		}
		// still stuck: another read does not start a third call
		const another = expect(att.open(info.fileId)).rejects.toMatchObject({
			status: 503,
		});
		await pass();
		await another;
		expect(held).toHaveLength(2);
		// the server answers: the slots are free again once the late handles are closed
		const late = await Promise.all(held.map((h) => h.release()));
		await until(() => late.every((t) => t.closes === 1));
		hooks.open = null;
		await until(() => late.every((t) => t.handle.fd === -1));
		const opened = await att.open(info.fileId);
		opened.stream.destroy();
	});
});

// A call that answers after its deadline has already cost the caller a 503. What it hands back (a FileHandle) belongs to
// nobody then, and a handle that is only dropped is closed by the garbage collector, which Node 26 reports as an uncaught
// error. These tests hold an `open` back, let the deadline pass, answer it, and look at what became of the handle.
describe("a handle that arrives after its deadline", () => {
	test("a read: the late handle is closed", async () => {
		const att = make();
		const info = await stored(att);
		holdOpens((p) => p.includes("/files/"));
		await drive(
			expect(att.open(info.fileId)).rejects.toMatchObject({ status: 503 }),
		);
		const late = await (held[0] as Held).release();
		await until(() => late.closes === 1);
		await until(() => late.handle.fd === -1);
	});

	test("an upload: the late handle is closed and the temporary file it made is removed", async () => {
		const att = make();
		holdOpens((p) => p.includes("/.tmp/up-"));
		await drive(expect(stored(att)).rejects.toMatchObject({ status: 503 }));
		const path = (held[0] as Held).path;
		const late = await (held[0] as Held).release();
		expect(existsSync(path)).toBe(true);
		await until(() => late.closes === 1);
		await until(() => !existsSync(path));
		expect(readdirSync(join(dir, "notes", ".tmp"))).toEqual([]);
	});

	test("the probe that reads the share's clock: the late handle is closed and the probe file removed", async () => {
		const root = join(dir, "notes");
		mkdirSync(root, { recursive: true });
		const att = make({
			root: async () => ({ kind: "nas", root, share: "nas" }),
		});
		await stored(att);
		// the clock is read only when there is a file to judge: one that no row names
		writeFileSync(join(root, "files", `${"a".repeat(32)}.png`), PNG);
		holdOpens((p) => p.includes("/.tmp/clock-"));
		await drive(expect(att.sweep()).rejects.toMatchObject({ status: 503 }));
		const path = (held[0] as Held).path;
		const late = await (held[0] as Held).release();
		await until(() => late.closes === 1);
		await until(() => !existsSync(path));
	});

	test("a late open that fails is no unhandled rejection and leaves nothing to close", async () => {
		const att = make();
		const info = await stored(att);
		holdOpens((p) => p.includes("/files/"));
		await drive(
			expect(att.open(info.fileId)).rejects.toMatchObject({ status: 503 }),
		);
		(held[0] as Held).fail(
			Object.assign(new Error("input/output error"), { code: "EIO" }),
		);
		await turns();
		expect(unhandled).toEqual([]);
		// the slot came back with the failed call
		hooks.open = null;
		const opened = await att.open(info.fileId);
		opened.stream.destroy();
	});

	test("the slot stays taken until the late close has come back too", async () => {
		const att = make({ limits: { maxShareIo: 1, maxFilesPerMinute: 99 } });
		const info = await stored(att);
		holdOpens((p) => p.includes("/files/"));
		await drive(
			expect(att.open(info.fileId)).rejects.toMatchObject({ status: 503 }),
		);
		// the late handle's close hangs, like the open did
		const late = await (held[0] as Held).release({ holdClose: true });
		await until(() => late.closes === 1);
		let calls = 0;
		hooks.open = (path, ...rest) => {
			calls++;
			return real(path, ...rest);
		};
		// the one slot is still taken: no new call reaches the storage
		const refused = expect(att.open(info.fileId)).rejects.toMatchObject({
			status: 503,
		});
		await pass();
		await refused;
		expect(calls).toBe(0);
		late.ungate();
		await until(() => late.handle.fd === -1);
		// the slot is released in the reaction to the close, a turn later
		await turns();
		const opened = await att.open(info.fileId);
		opened.stream.destroy();
		expect(calls).toBe(1);
	});

	test("a close that hits its deadline does not hold the upload: one close, a 503, the temporary file gone", async () => {
		const att = make();
		hooks.open = async (path, ...rest) => {
			const h = (await real(path, ...rest)) as FileHandle;
			return path.includes("/.tmp/up-") ? watch(h, path, true).handle : h;
		};
		await drive(expect(stored(att)).rejects.toMatchObject({ status: 503 }));
		const t = tracked.find((x) => x.path.includes("/.tmp/up-")) as Tracked;
		expect(t.closes).toBe(1);
		expect(readdirSync(join(dir, "notes", ".tmp"))).toEqual([]);
		t.ungate();
	});
});
