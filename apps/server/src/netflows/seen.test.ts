import { describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { DAY_MS, NEW_WINDOW_MS, Seen, seenKey } from "./seen.js";

const T0 = 1_800_000_000_000;

function setup(learningUntil: number | null = null) {
	const db = openDb(":memory:");
	runMigrations(db);
	const state = { learningUntil };
	const seen = new Seen(db, { learningUntil: () => state.learningUntil });
	return { db, seen, state };
}

describe("seenKey", () => {
	test("a name the owner asked for is the key, lower-cased; anything else is the address", () => {
		expect(
			seenKey({ name: "API.Example.org", verifiedForOwner: true }, "1.2.3.4"),
		).toEqual({ key: "api.example.org", basis: "name" });
		expect(
			seenKey({ name: "evil.example", verifiedForOwner: false }, "1.2.3.4"),
		).toEqual({ key: "1.2.3.4", basis: "ip" });
		expect(seenKey(null, "1.2.3.4")).toEqual({ key: "1.2.3.4", basis: "ip" });
		// a name that is only the address again is no name
		expect(
			seenKey({ name: "1.2.3.4", verifiedForOwner: true }, "1.2.3.4"),
		).toEqual({ key: "1.2.3.4", basis: "ip" });
	});
});

describe("Seen.observe", () => {
	test("the first time is new, the second is not", () => {
		const { seen } = setup();
		expect(seen.observe("unit:neo", "a.example", "name", T0)).toEqual({
			isNew: true,
		});
		expect(seen.observe("unit:neo", "a.example", "name", T0 + 5)).toEqual({
			isNew: false,
		});
		// another owner has its own first time
		expect(seen.observe("container:x", "a.example", "name", T0)).toEqual({
			isNew: true,
		});
	});

	test("what is first seen while learning is never new, and later it stays known", () => {
		const { seen, state } = setup(T0 + DAY_MS);
		expect(seen.observe("unit:neo", "1.1.1.1", "ip", T0 + 1)).toEqual({
			isNew: false,
		});
		state.learningUntil = null;
		expect(seen.observe("unit:neo", "1.1.1.1", "ip", T0 + 2 * DAY_MS)).toEqual({
			isNew: false,
		});
		expect(seen.observe("unit:neo", "2.2.2.2", "ip", T0 + 2 * DAY_MS)).toEqual({
			isNew: true,
		});
		expect(seen.newKeys(T0 + 2 * DAY_MS).size).toBe(1);
	});

	test("a restart does not make an old key new again", () => {
		const { db, seen } = setup();
		seen.observe("unit:neo", "a", "ip", T0);
		const again = new Seen(db, { learningUntil: () => null });
		expect(again.observe("unit:neo", "a", "ip", T0 + 60_000)).toEqual({
			isNew: false,
		});
	});

	test("last seen moves forward at most once an hour", () => {
		const { db, seen } = setup();
		seen.observe("o:x", "k", "ip", T0);
		seen.observe("o:x", "k", "ip", T0 + 60_000);
		const last = () =>
			db.$client.prepare("select last_seen from flow_seen").pluck().get();
		expect(last()).toBe(T0);
		seen.observe("o:x", "k", "ip", T0 + 3_600_000);
		expect(last()).toBe(T0 + 3_600_000);
	});
});

describe("the bounds of flow_seen (I3)", () => {
	const small = (options: { perOwnerDay?: number; maxRows?: number }) => {
		const db = openDb(":memory:");
		runMigrations(db);
		const seen = new Seen(db, { learningUntil: () => null, ...options });
		const rows = () =>
			db.$client.prepare("select count(*) from flow_seen").pluck().get();
		return { db, seen, rows };
	};

	test("an owner that contacts thousands of addresses in a day gets a few new keys and one marker, not a row for each", () => {
		const { seen, rows, db } = small({ perOwnerDay: 50 });
		for (let i = 0; i < 5_000; i++)
			seen.observe("vm:torrent", `10.${i >> 8}.${i & 255}.1`, "ip", T0 + i);
		// the cap, plus the one marker of the day
		expect(rows()).toBe(51);
		const marker = db.$client
			.prepare("select key from flow_seen where key like 'More than%'")
			.pluck()
			.all();
		expect(marker).toEqual(["More than 50 new destinations on 2027-01-15"]);
		expect(seen.newKeys(T0 + 10_000).size).toBe(51);
		// another owner is not held back by it, and the next day starts a new count
		expect(seen.observe("unit:neo", "1.1.1.1", "ip", T0)).toEqual({
			isNew: true,
		});
		expect(seen.observe("vm:torrent", "9.9.9.9", "ip", T0 + DAY_MS)).toEqual({
			isNew: true,
		});
	});

	test("the count of the day survives a restart: the cap is read from the database", () => {
		const { db, seen } = small({ perOwnerDay: 3 });
		for (let i = 0; i < 10; i++) seen.observe("o:x", `k${i}`, "ip", T0 + i);
		const again = new Seen(db, { learningUntil: () => null, perOwnerDay: 3 });
		for (let i = 10; i < 20; i++) again.observe("o:x", `k${i}`, "ip", T0 + i);
		expect(
			db.$client.prepare("select count(*) from flow_seen").pluck().get(),
		).toBe(4);
	});

	test("learning has its own, larger bound: a burst over the daily cap is all learned, and none of it is new afterwards (R1)", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		const state: { learningUntil: number | null } = {
			learningUntil: T0 + DAY_MS,
		};
		const seen = new Seen(db, {
			learningUntil: () => state.learningUntil,
			perOwnerDay: 20,
			learningPerOwnerDay: 100,
		});
		const key = (i: number) => `10.0.${i >> 8}.${i & 255}`;
		for (let i = 0; i < 60; i++) seen.observe("vm:desk", key(i), "ip", T0 + i);
		state.learningUntil = null;
		// the same destinations again, after learning: none is new, none is badged
		for (let i = 0; i < 60; i++)
			expect(
				seen.observe("vm:desk", key(i), "ip", T0 + 2 * DAY_MS + i).isNew,
			).toBe(false);
		expect(seen.newKeys(T0 + 2 * DAY_MS + 100).size).toBe(0);
		// a key that is really new after learning, on the same UTC day as the learned ones, is still stored
		expect(seen.observe("vm:desk", "9.9.9.9", "ip", T0 + 1_000).isNew).toBe(
			true,
		);
	});

	test("learning is bounded too: a scan during learning does not flood the table (R1)", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		const seen = new Seen(db, {
			learningUntil: () => T0 + DAY_MS,
			perOwnerDay: 20,
			learningPerOwnerDay: 100,
		});
		for (let i = 0; i < 1_000; i++)
			seen.observe("vm:desk", `10.0.${i >> 8}.${i & 255}`, "ip", T0 + i);
		const rows = db.$client
			.prepare("select count(*) from flow_seen")
			.pluck()
			.get();
		expect(rows).toBe(100);
		expect(seen.newKeys(T0 + 2_000).size).toBe(0);
	});

	test("the day's learned rows do not use up the cap of new keys (R1)", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		const state: { learningUntil: number | null } = {
			learningUntil: T0 + 1_000,
		};
		const seen = new Seen(db, {
			learningUntil: () => state.learningUntil,
			perOwnerDay: 5,
			learningPerOwnerDay: 100,
		});
		for (let i = 0; i < 30; i++)
			seen.observe("o:x", `learned${i}`, "ip", T0 + i);
		state.learningUntil = null;
		let fresh = 0;
		for (let i = 0; i < 5; i++)
			if (seen.observe("o:x", `fresh${i}`, "ip", T0 + 2_000 + i).isNew) fresh++;
		expect(fresh).toBe(5);
		// a restart reads the two counts from the table
		const again = new Seen(db, {
			learningUntil: () => null,
			perOwnerDay: 5,
			learningPerOwnerDay: 100,
		});
		expect(again.observe("o:x", "fresh-6th", "ip", T0 + 3_000).isNew).toBe(
			false,
		);
	});

	test("an owner at its cap still touches the destinations it already has (R2)", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		const seen = new Seen(db, { learningUntil: () => null, perOwnerDay: 3 });
		for (let i = 0; i < 10; i++) seen.observe("o:x", `k${i}`, "ip", T0 + i);
		// a restart (or a prune) empties the memory; the owner is at its cap for the day
		const again = new Seen(db, { learningUntil: () => null, perOwnerDay: 3 });
		const later = T0 + 2 * 3_600_000;
		expect(again.observe("o:x", "k0", "ip", later)).toEqual({ isNew: false });
		const last = db.$client
			.prepare("select last_seen from flow_seen where key = 'k0'")
			.pluck()
			.get();
		expect(last).toBe(later);
	});

	test("a global row cap: prune deletes the keys last seen longest ago", () => {
		const { seen, rows, db } = small({ perOwnerDay: 1_000, maxRows: 100 });
		for (let i = 0; i < 300; i++)
			seen.observe("o:x", `k${i}`, "ip", T0 + i * 60_000);
		expect(rows()).toBe(300);
		seen.prune(T0 + 300 * 60_000);
		expect(rows()).toBe(100);
		const oldest = db.$client
			.prepare("select min(last_seen) from flow_seen")
			.pluck()
			.get();
		expect(oldest).toBe(T0 + 200 * 60_000);
		// what was cut is observed again as a new key, not mistaken for a known one
		expect(seen.observe("o:x", "k0", "ip", T0 + 301 * 60_000).isNew).toBe(true);
	});

	test("the queries of the badge use an index on first_seen", () => {
		const { db } = small({});
		const plan = db.$client
			.prepare(
				"explain query plan SELECT owner, key FROM flow_seen WHERE learned = 0 AND dismissed = 0 AND first_seen >= ?",
			)
			.all(T0)
			.map((r) => (r as { detail: string }).detail)
			.join(" ");
		expect(plan).toMatch(/USING INDEX flow_seen_first_idx/);
	});
});

describe("new keys, dismissing, alerts", () => {
	test("a dismissed key is no longer new; it leaves the list's new set but stays listed as dismissed", () => {
		const { seen } = setup();
		seen.observe("unit:neo", "a", "ip", T0);
		seen.observe("unit:neo", "b", "name", T0 + 10);
		expect(seen.newKeys(T0 + 20).size).toBe(2);
		seen.dismiss("unit:neo", "a");
		expect([...seen.newKeys(T0 + 20)]).toEqual(["unit:neo\u0000b"]);
		const list = seen.list(T0 + 20, (o) => o.toUpperCase());
		expect(list.map((d) => [d.key, d.dismissed, d.ownerLabel])).toEqual([
			["b", false, "UNIT:NEO"],
			["a", true, "UNIT:NEO"],
		]);
	});

	test("a key is new for a week; the count of today covers a day", () => {
		const { seen } = setup();
		seen.observe("o:x", "k", "ip", T0);
		expect(seen.countToday(T0 + DAY_MS - 1)).toBe(1);
		expect(seen.countToday(T0 + DAY_MS + 1)).toBe(0);
		expect(seen.newKeys(T0 + NEW_WINDOW_MS - 1, NEW_WINDOW_MS).size).toBe(1);
		expect(seen.newKeys(T0 + NEW_WINDOW_MS + 1, NEW_WINDOW_MS).size).toBe(0);
		// the badge on a row lasts a day
		expect(seen.newKeys(T0 + DAY_MS - 1).size).toBe(1);
		expect(seen.newKeys(T0 + DAY_MS + 1).size).toBe(0);
	});

	test("pendingByOwner counts only owners with the alert on, and undismissed keys", () => {
		const { seen } = setup();
		seen.observe("unit:neo", "a", "ip", T0);
		seen.observe("unit:neo", "b", "ip", T0);
		seen.observe("container:x", "c", "ip", T0);
		seen.setAlert("unit:neo", true, T0);
		expect([...seen.pendingByOwner(T0 + 1)]).toEqual([["unit:neo", 2]]);
		seen.dismiss("unit:neo", "a");
		expect([...seen.pendingByOwner(T0 + 1)]).toEqual([["unit:neo", 1]]);
		seen.dismiss("unit:neo", "b");
		expect(seen.pendingByOwner(T0 + 1).size).toBe(0);
		expect(seen.alertOwners()).toEqual(["unit:neo"]);
		seen.setAlert("unit:neo", false, T0);
		expect(seen.alertOwners()).toEqual([]);
	});

	test("keys are pruned 90 days after they were last seen", () => {
		const { db, seen } = setup();
		seen.observe("o:x", "old", "ip", T0);
		seen.observe("o:x", "recent", "ip", T0 + 80 * DAY_MS);
		expect(seen.prune(T0 + 91 * DAY_MS)).toBe(1);
		expect(
			db.$client.prepare("select key from flow_seen").pluck().all(),
		).toEqual(["recent"]);
	});

	test("clear forgets everything seen", () => {
		const { db, seen } = setup();
		seen.observe("o:x", "k", "ip", T0);
		seen.clear();
		expect(
			db.$client.prepare("select count(*) from flow_seen").pluck().get(),
		).toBe(0);
		expect(seen.observe("o:x", "k", "ip", T0 + 1)).toEqual({ isNew: true });
	});
});
