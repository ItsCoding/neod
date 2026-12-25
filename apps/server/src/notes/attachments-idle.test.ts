import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Readable } from "node:stream";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	closeAll,
	drive,
	failure,
	resetShare,
	share,
} from "../../test/faulty-share.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { note, noteFile } from "../db/schema.js";
import { type Attachments, createAttachments } from "./attachments.js";
import { type Sweeper, startSweeper } from "./wiring.js";

vi.mock("node:fs/promises", async (original) =>
	(await import("../../test/faulty-share.js")).faulty(await original()),
);

// The sweep runs every hour. A NAS must be able to sleep, so with nothing to do it does not touch the share.
const DEADLINE_MS = 8000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const PNG = Buffer.concat([
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
	Buffer.alloc(64, 7),
]);
const NOTE = "abcde1234567";
const STRAY = `${"a".repeat(32)}.png`;
const WRITES = ["mkdir", "rename", "rmdir", "unlink", "handle.writeFile"];

let dir = "";
let root = "";
let now = 0;
let db: ReturnType<typeof openDb>;
const sweepers: Sweeper[] = [];
/** Every call on the share: what was done, to what. */
let calls: string[] = [];
let errors: unknown[] = [];

const make = (): Attachments =>
	createAttachments({
		db,
		clock: () => now,
		root: async () => ({ kind: "nas", root, share: "nas" }),
		freeBytes: async () => null,
		fileDeadlineMs: DEADLINE_MS,
	});
const record = (broken?: (op: string) => Promise<never> | undefined) => {
	calls = [];
	share.fault = (call) => {
		if (!call.path.startsWith(root)) return undefined;
		// the clock file has a random name
		const name = relative(root, call.path).replace(/clock-.*/, "clock");
		calls.push(`${call.op} ${name}`.trim());
		return broken?.(call.op);
	};
};
const writes = () =>
	calls.filter((c) => {
		const [op = "", path = ""] = c.split(" ");
		return WRITES.includes(op) || (op === "open" && path.startsWith(".tmp/"));
	});
/**
 * Lets the sweeper's timers run for `ms` (whole minutes), and whatever they start come to an end. A minute at a time: they
 * all fall on whole minutes after the start, so no time passes under a file call that is on its way.
 */
async function pass(ms: number) {
	for (let at = 0; at < ms; at += MINUTE) {
		now += MINUTE;
		await vi.advanceTimersByTimeAsync(MINUTE);
		for (let idle = 0; idle < 4; idle = share.busy === 0 ? idle + 1 : 0)
			await new Promise((resolve) => setImmediate(resolve));
	}
}
function start(attachments = make()) {
	const sweeper = startSweeper(attachments, {
		onError: (_what, error) => errors.push(error),
	});
	sweepers.push(sweeper);
	return sweeper;
}
const addPage = (id: string) =>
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
			trashedAt: null,
		})
		.run();
const upload = (attachments: Attachments, noteId = NOTE) =>
	drive(
		attachments.store({
			noteId,
			name: "pic.png",
			size: PNG.length,
			stream: Readable.from([PNG]),
		}),
		DEADLINE_MS,
	);
const onShare = () => readdirSync(join(root, "files")).sort();
const rows = () => db.select().from(noteFile).all();
const old = (path: string) => utimesSync(path, 0, 0);

beforeEach(() => {
	vi.useFakeTimers({
		toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
	});
	dir = mkdtempSync(join(tmpdir(), "neo-notes-idle-"));
	root = join(dir, "neo-notes");
	mkdirSync(join(root, "files"), { recursive: true });
	mkdirSync(join(root, ".tmp"));
	// the share's clock is this machine's: the files made here are young
	now = Date.now();
	db = openDb(":memory:");
	runMigrations(db);
	addPage(NOTE);
	calls = [];
	errors = [];
	resetShare();
});
afterEach(async () => {
	resetShare();
	for (const s of sweepers.splice(0)) s.stop();
	await closeAll();
	vi.useRealTimers();
	rmSync(dir, { recursive: true, force: true });
});

describe("a share with nothing to sweep", () => {
	test("is read once a day and never written", async () => {
		const attachments = make();
		await upload(attachments);
		record();
		start(attachments);
		// the first look, a minute after the start
		await pass(2 * MINUTE);
		expect(calls).toEqual(["lstat", "readdir files", "readdir .tmp"]);
		// the rest of the day: the hourly passes leave the share alone
		calls = [];
		await pass(23 * HOUR);
		expect(calls).toEqual([]);
		// three more days: one look each, and no write
		await pass(3 * 24 * HOUR);
		expect(calls.filter((c) => c === "readdir files")).toHaveLength(3);
		expect(calls).toHaveLength(9);
		expect(writes()).toEqual([]);
		expect(errors).toEqual([]);
	});

	test("is not looked at again after a restart of neod the same day", async () => {
		record();
		const first = start();
		await pass(2 * MINUTE);
		first.stop();
		calls = [];
		start();
		await pass(12 * HOUR);
		expect(calls).toEqual([]);
	});
});

describe("work is still done", () => {
	test("the file of a note that is gone goes at the next hourly pass, without a clock file", async () => {
		const attachments = make();
		await upload(attachments);
		addPage("gonenote1234");
		await upload(attachments, "gonenote1234");
		start(attachments);
		await pass(2 * MINUTE);
		expect(onShare()).toHaveLength(2);
		// deleted for good, and its files did not go with it
		db.delete(note).where(eq(note.id, "gonenote1234")).run();
		record();
		await pass(HOUR);
		expect(onShare()).toHaveLength(1);
		expect(rows().map((r) => r.noteId)).toEqual([NOTE]);
		expect(calls).toEqual(["lstat", expect.stringMatching(/^unlink files\//)]);
	});

	test("a file no row names waits for the daily look, and only then is the clock file made", async () => {
		record();
		start();
		await pass(2 * MINUTE);
		writeFileSync(join(root, "files", STRAY), PNG);
		old(join(root, "files", STRAY));
		calls = [];
		await pass(23 * HOUR);
		expect(calls).toEqual([]);
		await pass(2 * HOUR);
		// set aside, not deleted
		expect(existsSync(join(root, "files", STRAY))).toBe(false);
		const [stamp] = readdirSync(join(root, ".orphaned"));
		expect(
			existsSync(join(root, ".orphaned", stamp as string, "files", STRAY)),
		).toBe(true);
		expect(calls).toContain("open .tmp/clock");
		expect(readdirSync(join(root, ".tmp"))).toEqual([]);
	});

	test("a clock that was set back does not stop the looks", async () => {
		record();
		const first = start();
		await pass(2 * MINUTE);
		first.stop();
		now -= 30 * 24 * HOUR;
		calls = [];
		start();
		await pass(2 * MINUTE);
		expect(calls).toContain("readdir files");
	});
});

describe("a share that went read-only or away is still reported", () => {
	test.each([
		["a file of a gone note", "unlink"],
		["a leftover file", "open"],
	])("read-only, with %s: the pass fails and says so", async (what, op) => {
		const attachments = make();
		if (what === "a leftover file") {
			writeFileSync(join(root, "files", STRAY), PNG);
			old(join(root, "files", STRAY));
		} else {
			addPage("gonenote1234");
			await upload(attachments, "gonenote1234");
			db.delete(note).where(eq(note.id, "gonenote1234")).run();
		}
		record((called) =>
			called === op ? Promise.reject(failure("EROFS")) : undefined,
		);
		start(attachments);
		await pass(2 * MINUTE);
		expect(errors).toMatchObject([{ status: 503 }]);
		expect(onShare()).toHaveLength(1);
		if (what !== "a leftover file") expect(rows()).toHaveLength(1);
	});

	test("read-only: an upload is refused and says why, whatever the sweep did today", async () => {
		const attachments = make();
		start(attachments);
		await pass(2 * MINUTE);
		record((op) =>
			op === "open" ? Promise.reject(failure("EROFS")) : undefined,
		);
		await expect(upload(attachments)).rejects.toMatchObject({
			status: 503,
			message: expect.stringContaining("write"),
		});
	});

	test("away: an upload is refused at once, whatever the sweep did today", async () => {
		const attachments = make();
		start(attachments);
		await pass(2 * MINUTE);
		record(() => Promise.reject(failure("EIO")));
		await expect(upload(attachments)).rejects.toMatchObject({
			status: 503,
			message: "The NAS share is not answering",
		});
	});
});
