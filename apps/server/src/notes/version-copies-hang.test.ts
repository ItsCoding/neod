// The copies of page versions on a share that hangs or refuses. No real clock decides anything: the deadline is a fake timer.

import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	closeAll,
	drive,
	failure,
	held,
	never,
	resetShare,
	share,
} from "../../test/faulty-share.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { createNoteTreeReader } from "./readers.js";
import { createNotesStore } from "./store.js";
import { createVersionCopies } from "./version-copies.js";
import { canonicalContent, createNoteVersions } from "./versions.js";

vi.mock("node:fs/promises", async (original) =>
	(await import("../../test/faulty-share.js")).faulty(await original()),
);

const DEADLINE = 5000;
const cleanup: Array<() => void> = [];
beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(async () => {
	resetShare();
	await closeAll();
	vi.useRealTimers();
	for (const fn of cleanup.splice(0).reverse()) fn();
});

function setup() {
	const root = mkdtempSync(join(tmpdir(), "neo-version-hang-"));
	cleanup.push(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, "files"));
	const db = openDb(":memory:");
	runMigrations(db);
	cleanup.push(() => db.$client.close());
	const store = createNotesStore(db);
	const versions = createNoteVersions({ db, clock: Date.now });
	const noteId = store.create({
		parentId: null,
		kind: "page",
		title: "P",
	}).id;
	for (const text of ["a", "b", "c"])
		versions.save({
			noteId,
			at: Date.now(),
			device: "",
			reason: "edit",
			json: canonicalContent([{ type: "p", children: [{ text }] }]),
		});
	const copies = createVersionCopies({
		db,
		versions,
		tree: createNoteTreeReader(store),
		files: { lookup: () => null },
		deleted: { has: () => false },
		root: async () => ({ kind: "local", root }),
		backup: { status: () => ({ lastOk: null, lastError: null, pending: 0 }) },
		clock: Date.now,
		fileDeadlineMs: DEADLINE,
		answers: async () => true,
	});
	const run = () => drive(copies.runNow(), DEADLINE);
	const written = () =>
		readdirSync(join(root, ".versions", noteId)).filter((f) =>
			f.endsWith(".json.gz"),
		);
	return { root, copies, run, written };
}

describe("a share with faults", () => {
	test("a call that never answers ends the run, and no new one starts while it is out", async () => {
		const t = setup();
		let opens = 0;
		share.fault = (call) => {
			if (call.op !== "open") return undefined;
			opens += 1;
			return never();
		};
		await t.run();
		expect(opens).toBe(1);
		expect(t.copies.lastError()).toContain("did not answer");
		await t.run();
		expect(opens).toBe(1);
	});

	test("a call that comes back late is followed by a run that finishes", async () => {
		const t = setup();
		let release: (() => Promise<void>) | undefined;
		share.fault = (call) => {
			if (call.op !== "rename" || release) return undefined;
			const late = held(call);
			release = late.release;
			return late.promise;
		};
		await t.run();
		expect(t.copies.lastError()).not.toBeNull();
		share.fault = null;
		await release?.();
		await t.run();
		expect(t.written()).toHaveLength(3);
		expect(t.copies.lastError()).toBeNull();
	});

	test("a write that comes back late is closed and its temporary file removed", async () => {
		const t = setup();
		let release: (() => Promise<void>) | undefined;
		let closed = 0;
		share.fault = (call) => {
			if (call.op === "handle.close") closed += 1;
			if (call.op !== "handle.writeFile" || release) return undefined;
			const late = held(call);
			release = late.release;
			return late.promise;
		};
		await t.run();
		expect(closed).toBe(0);
		await release?.();
		await vi.waitFor(() => expect(closed).toBe(1));
		await vi.waitFor(() =>
			expect(
				readdirSync(join(t.root, ".versions")).filter((f) =>
					f.startsWith(".tmp-"),
				),
			).toEqual([]),
		);
	});

	test("a full share is said, and the next run writes what is missing", async () => {
		const t = setup();
		share.fault = (call) =>
			call.op === "handle.writeFile"
				? Promise.reject(failure("ENOSPC"))
				: undefined;
		await t.run();
		expect(t.copies.lastError()).toContain("ENOSPC");
		share.fault = null;
		await t.run();
		expect(t.written()).toHaveLength(3);
		expect(t.copies.lastError()).toBeNull();
		expect(
			readdirSync(join(t.root, ".versions")).filter((f) =>
				f.startsWith(".tmp-"),
			),
		).toEqual([]);
	});

	test("a version whose file cannot be written does not hold up the ones after it", async () => {
		const t = setup();
		let renames = 0;
		share.fault = (call) => {
			if (call.op !== "rename" || !call.to?.endsWith(".json.gz")) return;
			renames += 1;
			return renames === 1 ? Promise.reject(failure("EACCES")) : undefined;
		};
		await t.run();
		expect(t.copies.lastError()).toContain("EACCES");
		expect(t.written()).toHaveLength(2);
		share.fault = null;
		await t.run();
		expect(t.written()).toHaveLength(3);
		expect(t.copies.lastError()).toBeNull();
	});
});
