import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { createNotesBindControl } from "./bind.js";
import { storeNotesShare } from "./storage.js";

let db: ReturnType<typeof openDb>;
let now = 1_000_000;
beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	now = 1_000_000;
});
afterEach(() => db.$client.close());

type Call = [string, unknown];
function helper(
	run: (op: string, args: unknown) => Promise<unknown> = async () => ({
		ok: true,
	}),
) {
	const calls: Call[] = [];
	return {
		calls,
		call: async (op: string, args: unknown) => {
			calls.push([op, args]);
			return run(op, args);
		},
	};
}
const control = (h: ReturnType<typeof helper>, onError = vi.fn()) =>
	createNotesBindControl({
		db,
		helper: h as never,
		clock: () => now,
		minGapMs: 30_000,
		onError,
	});

describe("the bind follows the setting", () => {
	test("a chosen share is bound, none removes the bind", async () => {
		const h = helper();
		const c = control(h);
		storeNotesShare(db, "nas", now);
		await c.sync();
		storeNotesShare(db, null, now);
		await c.sync();
		expect(h.calls).toEqual([
			["notes.bind.start", { share: "nas" }],
			["notes.bind.stop", {}],
		]);
	});

	test("overlapping syncs for the same share make one helper call", async () => {
		let release: () => void = () => {};
		const h = helper(
			() =>
				new Promise((resolve) => {
					release = () => resolve({ ok: true });
				}),
		);
		const c = control(h);
		storeNotesShare(db, "nas", now);
		const a = c.sync();
		const b = c.sync();
		release();
		await Promise.all([a, b]);
		expect(h.calls).toHaveLength(1);
	});

	test("a choice made while a run for the old one is going is bound after it, not skipped", async () => {
		const releases: Array<() => void> = [];
		const h = helper(
			() =>
				new Promise((resolve) => {
					releases.push(() => resolve({ ok: true }));
				}),
		);
		const c = control(h);
		storeNotesShare(db, "one", now);
		const first = c.sync();
		storeNotesShare(db, "two", now);
		const second = c.sync();
		expect(h.calls).toHaveLength(1);
		releases[0]?.();
		await first;
		await vi.waitFor(() => expect(h.calls).toHaveLength(2));
		releases[1]?.();
		await second;
		expect(h.calls.map((c) => (c[1] as { share: string }).share)).toEqual([
			"one",
			"two",
		]);
	});

	test("a helper that refuses rejects the sync, and the next sync tries again", async () => {
		let fail = true;
		const h = helper(async () => {
			if (fail) throw new Error("did not mount");
			return { ok: true };
		});
		const c = control(h);
		storeNotesShare(db, "nas", now);
		await expect(c.sync()).rejects.toThrow("did not mount");
		fail = false;
		await c.sync();
		expect(h.calls).toHaveLength(2);
	});
});

describe("request", () => {
	test("does nothing without a chosen share", async () => {
		const h = helper();
		control(h).request();
		await new Promise((r) => setTimeout(r, 5));
		expect(h.calls).toEqual([]);
	});

	test("binds once, then not again within the gap, then again after it", async () => {
		const h = helper();
		const c = control(h);
		storeNotesShare(db, "nas", now);
		c.request();
		c.request();
		await vi.waitFor(() => expect(h.calls).toHaveLength(1));
		now += 29_000;
		c.request();
		await new Promise((r) => setTimeout(r, 5));
		expect(h.calls).toHaveLength(1);
		now += 2000;
		c.request();
		await vi.waitFor(() => expect(h.calls).toHaveLength(2));
	});

	test("a failure is reported, never thrown", async () => {
		const onError = vi.fn();
		const h = helper(async () => {
			throw new Error("helper not running");
		});
		const c = control(h, onError);
		storeNotesShare(db, "nas", now);
		expect(() => c.request()).not.toThrow();
		await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce());
	});
});

describe("stop", () => {
	test("takes the bind down whatever the setting says, after a start that is still running", async () => {
		let release: () => void = () => {};
		const h = helper((op) =>
			op === "notes.bind.start"
				? new Promise((resolve) => {
						release = () => resolve({ ok: true });
					})
				: Promise.resolve({ ok: true }),
		);
		const c = control(h);
		storeNotesShare(db, "nas", now);
		const starting = c.sync();
		const stopping = c.stop();
		await Promise.resolve();
		expect(h.calls).toEqual([["notes.bind.start", { share: "nas" }]]);
		release();
		await starting;
		await stopping;
		expect(h.calls.at(-1)).toEqual(["notes.bind.stop", {}]);
	});

	test("a helper that refuses rejects the stop", async () => {
		const h = helper(async () => {
			throw new Error("busy");
		});
		await expect(control(h).stop()).rejects.toThrow("busy");
	});
});
