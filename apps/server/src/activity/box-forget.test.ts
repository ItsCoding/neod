import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import type { Timers } from "../metrics/service.js";
import { BoxForgetter, FORGET_SLICE_MAX } from "./box-forget.js";

// What is saved about a box that was removed goes in small slices: the box decided how much there is, and this server has
// one thread.

const GONE = "box-0000000a";
const KEPT = "box-0000000b";
const HOUR = 3_600_000;

const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const undo of cleanup.splice(0).reverse()) undo();
});

/** `samples` rows of a box in the largest table, and some in each of the others. */
function fill(db: Db, box: string, samples: number): void {
	const client = db.$client;
	client.transaction(() => {
		const sample = client.prepare(
			"insert into activity_box_sample (box, ts, tier, kind, key) values (?, ?, 'm1', 'host', 'host')",
		);
		for (let i = 0; i < samples; i += 1) sample.run(box, i);
		for (let i = 0; i < 30; i += 1) {
			client
				.prepare(
					"insert into activity_box_metric (box, series, tier, at, value) values (?, 's', 'm1', ?, 1)",
				)
				.run(box, i);
			client
				.prepare(
					"insert into process_box_recorded (box, minute, seconds) values (?, ?, 60)",
				)
				.run(box, i);
			client
				.prepare(
					"insert into process_box_minute (box, minute, app_kind, app, program, read_bytes, write_bytes) values (?, ?, 'host', 'a', 'p', 1, 1)",
				)
				.run(box, i);
		}
	})();
}

const rows = (db: Db, box: string) =>
	[
		"activity_box_sample",
		"activity_box_metric",
		"process_box_recorded",
		"process_box_minute",
	].reduce(
		(sum, table) =>
			sum +
			(db.$client
				.prepare(`select count(*) from ${table} where box = ?`)
				.pluck()
				.get(box) as number),
		0,
	);

function manualTimers() {
	let next = 1;
	const pending: { id: number; ms: number; callback: () => void }[] = [];
	const timers: Timers = {
		setTimeout(callback, ms) {
			const id = next++;
			pending.push({ id, ms, callback });
			return id;
		},
		clearTimeout(handle) {
			const index = pending.findIndex((p) => p.id === handle);
			if (index >= 0) pending.splice(index, 1);
		},
	};
	/** Fires what waits for less than an hour, one wait at a time; gives how long that wait was. */
	const step = () => {
		const index = pending.findIndex((p) => p.ms < HOUR);
		if (index < 0) return null;
		const [due] = pending.splice(index, 1);
		due?.callback();
		return due?.ms ?? null;
	};
	const hour = () => {
		for (const due of pending.splice(0)) due.callback();
	};
	return { timers, pending, step, hour };
}

function setup(db = openDb(":memory:")) {
	runMigrations(db);
	const state = { listed: [KEPT], changed: () => {} };
	const errors: unknown[] = [];
	const gone: string[] = [];
	const manual = manualTimers();
	const forgetter = new BoxForgetter({
		db,
		boxes: {
			list: () => ["local", ...state.listed].map((id) => ({ id })),
			onChange: (changed: () => void) => {
				state.changed = changed;
				return () => {
					state.changed = () => {};
				};
			},
		},
		onError: (error) => errors.push(error),
		onGone: (box) => gone.push(box),
		timers: manual.timers,
		monotonic: () => 0,
	});
	cleanup.push(() => forgetter.stop());
	const drain = () => {
		for (let i = 0; i < 1000 && manual.step() !== null; i += 1) {}
	};
	return { db, state, errors, gone, forgetter, ...manual, drain };
}

describe("the history of a removed box", () => {
	test("goes slice by slice with a pause between, and only that box's", () => {
		const h = setup();
		fill(h.db, GONE, 5000);
		fill(h.db, KEPT, 10);
		const all = rows(h.db, GONE);
		h.forgetter.run();
		let before = rows(h.db, GONE);
		expect(all - before).toBeGreaterThan(0);
		expect(all - before).toBeLessThanOrEqual(FORGET_SLICE_MAX);
		expect(h.forgetter.holds(GONE)).toBe(true);
		let slices = 1;
		for (let wait = h.step(); wait !== null; wait = h.step()) {
			expect(wait).toBeGreaterThan(0);
			const now = rows(h.db, GONE);
			expect(before - now).toBeLessThanOrEqual(FORGET_SLICE_MAX);
			before = now;
			slices += 1;
		}
		expect(slices).toBeGreaterThan(2);
		expect(before).toBe(0);
		expect(h.forgetter.holds(GONE)).toBe(false);
		expect(h.gone).toEqual([GONE]);
		expect(rows(h.db, KEPT)).toBe(100);
		expect(h.errors).toEqual([]);
	});

	test("is found in any of its tables, also after a restart", () => {
		const h = setup();
		h.db.$client.exec(
			`insert into process_box_minute (box, minute, app_kind, app, program, read_bytes, write_bytes) values ('${GONE}', 1, 'host', 'a', 'p', 1, 1)`,
		);
		h.forgetter.run();
		expect(rows(h.db, GONE)).toBe(0);
	});

	/** A database of which another connection holds the write lock. */
	function busy() {
		const dir = mkdtempSync(join(tmpdir(), "neo-forget-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const h = setup(openDb(join(dir, "neo.db")));
		cleanup.push(() => h.db.$client.close());
		fill(h.db, GONE, 10);
		const other = new Database(join(dir, "neo.db"));
		cleanup.push(() => other.close());
		other.exec("begin immediate");
		return { ...h, free: () => other.exec("rollback") };
	}

	/** The waits that pass until nothing is waited for but the hour. */
	const waits = (h: { step(): number | null }) => {
		const all: number[] = [];
		for (let wait = h.step(); wait !== null && all.length < 50; wait = h.step())
			all.push(wait);
		return all;
	};

	test("waits for no busy database, and takes what is left with the next run", () => {
		const h = busy();
		const began = performance.now();
		h.forgetter.run();
		// the connection's own patience is 5 s
		expect(performance.now() - began).toBeLessThan(2000);
		expect(rows(h.db, GONE)).toBe(100);
		expect(h.forgetter.holds(GONE)).toBe(true);
		h.free();
		h.forgetter.run();
		expect(rows(h.db, GONE)).toBe(0);
		expect(h.db.$client.pragma("busy_timeout", { simple: true })).toBe(5000);
		expect(h.errors).toEqual([]);
	});

	test("tries a busy database again after seconds, later each time, and then no more", () => {
		const h = busy();
		h.forgetter.run();
		const pauses = waits(h);
		expect(pauses[0]).toBeGreaterThanOrEqual(1000);
		expect(pauses[0]).toBeLessThanOrEqual(10_000);
		expect(pauses.length).toBeGreaterThan(2);
		expect(pauses.length).toBeLessThanOrEqual(10);
		for (const [i, pause] of pauses.slice(1).entries())
			expect(pause).toBeGreaterThan(pauses[i] as number);
		expect(rows(h.db, GONE)).toBe(100);
		// the next run starts over
		h.forgetter.run();
		expect(waits(h)).toEqual(pauses);
		expect(h.errors).toEqual([]);
	});

	test("removes by itself once the database is free again", () => {
		const h = busy();
		h.forgetter.run();
		h.step();
		h.free();
		h.drain();
		expect(rows(h.db, GONE)).toBe(0);
		expect(h.forgetter.holds(GONE)).toBe(false);
		expect(h.gone).toEqual([GONE]);
	});

	test("starts the pauses over after a slice that worked", () => {
		const h = setup();
		fill(h.db, GONE, 5000);
		const fail = () =>
			h.db.$client.exec(
				"create trigger boom before delete on activity_box_sample begin select raise(abort, 'boom'); end",
			);
		const works = () => h.db.$client.exec("drop trigger boom");
		fail();
		h.forgetter.run();
		const first = h.step();
		expect(h.step()).toBeGreaterThan(first as number);
		works();
		h.step();
		fail();
		// the short pause of a slice that worked, then the failure
		expect(h.step()).toBeLessThan(1000);
		expect(h.step()).toBe(first);
	});

	test("stops trying again when it is stopped", () => {
		const h = busy();
		h.forgetter.run();
		h.forgetter.stop();
		expect(h.pending).toEqual([]);
	});

	test("stays where removing fails, is told, and goes with a later run", () => {
		const h = setup();
		fill(h.db, GONE, 10);
		h.db.$client.exec(
			"create trigger boom before delete on activity_box_metric begin select raise(abort, 'boom'); end",
		);
		h.forgetter.run();
		expect(h.errors).toHaveLength(1);
		h.drain();
		// every try that failed is told, and there is an end to the tries
		expect(h.errors.length).toBeLessThanOrEqual(11);
		expect(h.forgetter.holds(GONE)).toBe(true);
		expect(rows(h.db, GONE)).toBeGreaterThan(0);
		h.db.$client.exec("drop trigger boom");
		h.forgetter.run();
		h.drain();
		expect(rows(h.db, GONE)).toBe(0);
		expect(h.forgetter.holds(GONE)).toBe(false);
	});

	// A box that was added again under the id of one that is still being removed never sees the old rows.
	test("goes to its end also when its id is listed again meanwhile", () => {
		const h = setup();
		fill(h.db, GONE, 5000);
		h.forgetter.run();
		h.state.listed = [KEPT, GONE];
		h.forgetter.run();
		h.drain();
		expect(rows(h.db, GONE)).toBe(0);
	});

	// Neither the look for removed boxes nor a slice reads a history through: each goes into an index that begins with
	// the box, and reads no more of it than it removes.
	test("is found and removed by the index, whatever its length", () => {
		const h = setup();
		fill(h.db, GONE, 10);
		const statements: string[] = [];
		const prepare = h.db.$client.prepare.bind(h.db.$client);
		h.db.$client.prepare = ((source: string) => {
			statements.push(source);
			return prepare(source);
		}) as typeof h.db.$client.prepare;
		h.forgetter.run();
		h.db.$client.prepare = prepare as typeof h.db.$client.prepare;
		const plans = statements
			.filter((s) => /^(select|delete)/i.test(s))
			.map((s) =>
				(
					prepare(`explain query plan ${s}`).all(
						...Array((s.match(/\?/g) ?? []).length).fill(1),
					) as { detail: string }[]
				)
					.map((row) => row.detail)
					.join("; "),
			);
		expect(plans.length).toBeGreaterThanOrEqual(8);
		for (const plan of plans) {
			expect(plan).not.toMatch(/SCAN|TEMP B-TREE/);
			expect(plan).toMatch(/\(box[=>]\?/);
		}
	});

	// With Activity off nothing else looks: at the start, when a box comes or goes, and every hour.
	test("followed on its own, is not looked for when a box's link changes", () => {
		const h = setup();
		h.state.listed = [KEPT, GONE];
		h.forgetter.follow();
		let looked = 0;
		const prepare = h.db.$client.prepare.bind(h.db.$client);
		h.db.$client.prepare = ((source: string) => {
			looked += 1;
			return prepare(source);
		}) as typeof h.db.$client.prepare;
		h.state.changed();
		h.state.changed();
		expect(looked).toBe(0);
		h.db.$client.prepare = prepare as typeof h.db.$client.prepare;
		fill(h.db, GONE, 10);
		h.state.listed = [KEPT];
		h.state.changed();
		h.drain();
		expect(rows(h.db, GONE)).toBe(0);
	});

	test("followed on its own, goes at the start and what is left within the hour", () => {
		const h = setup();
		fill(h.db, GONE, 10);
		h.db.$client.exec(
			"create trigger boom before delete on activity_box_sample begin select raise(abort, 'boom'); end",
		);
		h.forgetter.follow();
		expect(rows(h.db, GONE)).toBeGreaterThan(0);
		h.db.$client.exec("drop trigger boom");
		h.hour();
		h.drain();
		expect(rows(h.db, GONE)).toBe(0);
		h.forgetter.stop();
		expect(h.pending).toEqual([]);
	});
});
