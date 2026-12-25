import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MemoryActivityEvent } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { type Db, openDb } from "../../db/open.js";
import { SecretStore } from "../../secrets/store.js";
import { createActivityKeys } from "../keys.js";
import { type Activity, createActivity } from "./store.js";

// What computers report, kept and deleted. Every value here is made up.
const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const SUBJECT = "Zauberwort raise the garden beds";
const BRANCH = "feat/zauberzweig";
const NOTE = "Zaubernotiz order the soil";

let folder: string;
let db: Db;
let clock: number;
let activity: Activity;
let keys: ReturnType<typeof createActivityKeys>;

beforeEach(() => {
	folder = mkdtempSync(join(tmpdir(), "neo-activity-"));
	db = openDb(join(folder, "neo.db"));
	runMigrations(db);
	clock = NOW;
	keys = createActivityKeys(new SecretStore(db, randomBytes(32), () => clock));
	activity = createActivity({ db, keys, clock: () => clock });
	for (const id of ["p1", "p2"])
		db.$client
			.prepare(
				"insert into memory_project (id, name, created_at) values (?, ?, 1)",
			)
			.run(id, `garden-${id}`);
});
afterEach(() => {
	db.$client.close();
	rmSync(folder, { recursive: true, force: true });
});

const usage = (
	key: string,
	at = NOW - HOUR,
	extra: Partial<Extract<MemoryActivityEvent, { type: "usage" }>> = {},
): MemoryActivityEvent => ({
	type: "usage",
	key,
	at,
	model: "claude-opus-5-6",
	agent: false,
	input: 100,
	output: 10,
	cacheRead: 1000,
	cacheWrite: 50,
	...extra,
});
const commit = (
	sha = "a",
	extra: Partial<Extract<MemoryActivityEvent, { type: "commit" }>> = {},
): MemoryActivityEvent => ({
	type: "commit",
	at: NOW - HOUR,
	sha: sha.repeat(40),
	author: "0123456789abcdef",
	nth: 0,
	branch: BRANCH,
	added: 12,
	removed: 3,
	files: 2,
	subject: SUBJECT,
	byClaude: false,
	...extra,
});
const pr: MemoryActivityEvent = {
	type: "pr",
	at: NOW - HOUR,
	number: 7,
	action: "created",
	url: "https://github.com/example-user/garden-planner/pull/7",
};
const limit = (percent: number, at = NOW - HOUR): MemoryActivityEvent => ({
	type: "limit",
	at,
	window: "seven_day",
	percent,
	resetsAt: NOW + 50 * HOUR,
	account: "0123456789abcdef",
});

const from = (project = "p1", device = "d1", session = "s1") => ({
	device,
	project,
	session,
	full: true,
});
const all = { from: 0, to: NOW + HOUR };
const count = (table: string) =>
	db.$client.prepare(`select count(*) from ${table}`).pluck().get() as number;
const everyByte = () => {
	db.$client.pragma("wal_checkpoint(TRUNCATE)");
	return readFileSync(join(folder, "neo.db"));
};
const events = () => [usage("t1:main:0"), commit(), pr, limit(40)];

describe("keeping", () => {
	test("the same delivery twice stores once", () => {
		expect(activity.add(from(), events())).toEqual({ stored: 4, known: 0 });
		expect(activity.add(from(), events())).toEqual({ stored: 0, known: 4 });
		for (const table of [
			"memory_usage",
			"memory_commit",
			"memory_pr",
			"memory_pr_seen",
			"memory_limit",
		])
			expect(count(table)).toBe(1);
	});

	test("what is stored holds no byte of a subject, a branch or a note", () => {
		activity.add(from(), events());
		activity.notes.add("p1", NOW, NOTE);
		activity.notes.add(null, NOW, NOTE);
		const bytes = everyByte();
		for (const marker of ["Zauberwort", "zauberzweig", "Zaubernotiz"])
			expect(bytes.includes(marker)).toBe(false);
		expect(activity.commits(all)[0]).toMatchObject({
			subject: SUBJECT,
			branch: BRANCH,
			added: 12,
			byClaude: false,
		});
		expect(activity.notes.list(all).map((n) => n.text)).toEqual([NOTE, NOTE]);
	});

	test("a subject with a key in it loses the key", () => {
		const secret = `sk-ant-api03-${"x1Y2".repeat(24)}AA`;
		activity.add(from(), [commit("a", { subject: `use ${secret} now` })]);
		expect(activity.commits(all)[0]?.subject).not.toContain(secret);
		expect(activity.commits(all)[0]?.subject).toContain("use");
	});

	test("full false keeps numbers only", () => {
		activity.add({ ...from(), full: false }, events());
		const [kept] = activity.commits(all);
		expect(kept).toMatchObject({ added: 12, removed: 3, files: 2 });
		expect(kept?.subject).toBeNull();
		expect(kept?.branch).toBeNull();
		expect(activity.prs(all)[0]).toMatchObject({ number: 7, url: null });
	});

	test("a commit seen as Claude's later stays Claude's, and keeps its subject", () => {
		activity.add(from(), [commit()]);
		activity.add(from(), [commit("a", { byClaude: true, subject: undefined })]);
		expect(activity.commits(all)[0]).toMatchObject({
			byClaude: true,
			subject: SUBJECT,
		});
	});

	test("a commit rewritten by a rebase or an amend replaces the earlier one, numbers included", () => {
		activity.add(from(), [commit("a", { byClaude: true })]);
		activity.add(from(), [
			commit("b", {
				added: 40,
				removed: 1,
				files: 4,
				subject: "Zauberwort raise them higher",
			}),
		]);
		expect(activity.commits(all)).toHaveLength(1);
		expect(activity.commits(all)[0]).toMatchObject({
			sha: "b".repeat(40),
			added: 40,
			removed: 1,
			files: 4,
			subject: "Zauberwort raise them higher",
			byClaude: true,
		});
	});

	test("commits of one second are kept apart by their place, and a rewrite replaces only its own", () => {
		const step = (sha: string, nth: number) =>
			commit(sha, { nth, added: 10 * (nth + 1), subject: `step ${nth + 1}` });
		activity.add(from(), [
			step("a", 0),
			step("b", 1),
			step("c", 2),
			step("d", 3),
		]);
		activity.add(from(), [step("e", 1)]);
		const kept = activity.commits(all);
		expect(kept.map((c) => c.subject).sort()).toEqual([
			"step 1",
			"step 2",
			"step 3",
			"step 4",
		]);
		expect(kept.map((c) => c.sha[0]).sort()).toEqual(["a", "c", "d", "e"]);
		expect(kept.reduce((sum, c) => sum + c.added, 0)).toBe(100);
	});

	test("another author or another author time is another commit", () => {
		activity.add(from(), [
			commit("a"),
			commit("b", { author: "f".repeat(16) }),
			commit("c", { at: NOW - 2 * HOUR }),
		]);
		expect(activity.commits(all).map((c) => c.sha[0])).toEqual(["c", "a", "b"]);
		activity.add(from("p2"), [commit("d")]);
		expect(activity.commits(all)).toHaveLength(4);
	});

	test("reports a computer could not keep are counted by computer, and go with its data", () => {
		activity.lost("d1", 5);
		activity.lost("d1", 3);
		activity.lost("d2", 1);
		expect(activity.losses(NOW - HOUR)).toEqual([
			{ device: "d1", count: 8 },
			{ device: "d2", count: 1 },
		]);
		expect(activity.losses(NOW + 1)).toEqual([]);
		activity.remove({ by: "project", project: "p1" }, NOW);
		expect(activity.losses(0)).toHaveLength(2);
		activity.remove({ by: "device", device: "d1" }, NOW);
		expect(activity.losses(0)).toEqual([{ device: "d2", count: 1 }]);
		activity.remove({ by: "everything" }, NOW);
		expect(activity.losses(0)).toEqual([]);
	});

	test("a time ahead of the clock becomes now", () => {
		activity.add(from(), [usage("t1:main:0", NOW + HOUR)]);
		expect(activity.usage(all)[0]?.at).toBe(NOW);
	});

	test("a row carries only what its own request cost, and none where no price is known", () => {
		activity.add(from(), [
			usage("t1:main:0", NOW - 3 * HOUR, { cost: 1 }),
			usage("t2:main:0", NOW - HOUR, { cost: 0.5 }),
			usage("t3:main:0", NOW - HOUR + 1),
		]);
		const rows = activity.usage({ from: NOW - 2 * HOUR, to: NOW });
		expect(rows.map((r) => r.cost)).toEqual([0.5, null]);
	});

	test("ranges take the start and leave the end, and can ask for one project or computer", () => {
		activity.add(from("p1", "d1"), [usage("t1:main:0", NOW - 2 * HOUR)]);
		activity.add(from("p2", "d2", "s2"), [usage("t1:main:0", NOW - HOUR)]);
		const of = (extra: object) =>
			activity.usage({ ...all, ...extra }).map((r) => r.project);
		expect(of({ from: NOW - 2 * HOUR, to: NOW - HOUR })).toEqual(["p1"]);
		expect(of({ project: "p2" })).toEqual(["p2"]);
		expect(of({ device: "d1" })).toEqual(["p1"]);
	});
});

describe("sessions", () => {
	const stored = (project: string, device: string, external: string) =>
		db.$client
			.prepare(
				"insert into memory_session (id, project_id, device_id, external_id, title, started_at, last_at) values (?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				`m-${external}`,
				project,
				device,
				external,
				"Beds",
				NOW - 3 * HOUR,
				NOW - HOUR,
			);

	beforeEach(() => {
		db.$client
			.prepare(
				"insert into memory_device (id, name, platform, token_id, created_at) values ('d1', 'laptop', 'linux', 't', 1)",
			)
			.run();
	});

	test("are the stored ones, with their tokens, and those only known from their usage", () => {
		stored("p1", "d1", "s1");
		activity.add(from("p1", "d1", "s1"), [usage("t1:main:0")]);
		activity.add(from("p2", "d1", "s2"), [usage("t1:main:0")]);
		expect(
			activity
				.sessions(all)
				.map((s) => [s.id, s.project, s.title, s.tokens])
				.sort(),
		).toEqual([
			[null, "p2", "", 1160],
			["m-s1", "p1", "Beds", 1160],
		]);
	});
});

describe("limits", () => {
	test("are kept with the computer, not the project", () => {
		activity.add(from(), [limit(40), limit(41, NOW)]);
		expect(activity.limits(0).map((l) => [l.device, l.percent])).toEqual([
			["d1", 40],
			["d1", 41],
		]);
		activity.remove({ by: "project", project: "p1" }, NOW);
		expect(activity.limits(0)).toHaveLength(2);
	});
});

describe("notes", () => {
	test("a note can be deleted", () => {
		const id = activity.notes.add("p1", NOW, NOTE);
		activity.notes.delete(id);
		expect(activity.notes.list(all)).toEqual([]);
	});

	test("a note for a project that is not there is refused", () => {
		expect(() => activity.notes.add("nowhere", NOW, NOTE)).toThrow();
	});
});

describe("deleting", () => {
	const fill = () => {
		activity.add(from("p1", "d1", "s1"), events());
		activity.add(from("p2", "d2", "s2"), [usage("t9:main:0"), commit("b")]);
		activity.notes.add("p1", NOW - HOUR, NOTE);
		db.$client
			.prepare(
				"insert into memory_count (device_id, hour, model, input, output, cache_read, cache_write) values ('d1', ?, 'other', 1, 1, 1, 1), ('d2', ?, 'other', 1, 1, 1, 1)",
			)
			.run(NOW - HOUR, NOW - HOUR);
	};
	const left = () =>
		[
			"memory_usage",
			"memory_commit",
			"memory_pr",
			"memory_pr_seen",
			"memory_note",
			"memory_count",
			"memory_limit",
		].map(count);

	test("a project's data: its activity, pull requests and notes; limits and counts stay", () => {
		fill();
		activity.remove({ by: "project", project: "p1" }, NOW);
		expect(left()).toEqual([1, 1, 0, 0, 0, 2, 1]);
	});

	test("one computer's part of a project keeps the notes", () => {
		fill();
		activity.remove({ by: "project", project: "p1", devices: ["d1"] }, NOW);
		expect(left()).toEqual([1, 1, 0, 0, 1, 2, 1]);
	});

	test("by computer: what it sent, its counts and limits", () => {
		fill();
		activity.remove({ by: "device", device: "d1" }, NOW);
		expect(left()).toEqual([1, 1, 0, 0, 1, 1, 0]);
	});

	test("by age removes nothing here, everything removes all", () => {
		fill();
		activity.remove({ by: "age", months: 1 }, NOW);
		expect(left()).toEqual([2, 2, 1, 1, 1, 2, 1]);
		activity.remove({ by: "everything" }, NOW);
		expect(left()).toEqual([0, 0, 0, 0, 0, 0, 0]);
	});

	test("what is reported after the deletion is not taken by replaying it", () => {
		fill();
		activity.add(from("p1", "d1", "s1"), [usage("t2:main:0", NOW)]);
		activity.remove({ by: "device", device: "d1" }, NOW - 1);
		expect(activity.usage({ ...all, device: "d1" })).toHaveLength(1);
	});

	test("forget removes the project's key", () => {
		fill();
		expect(keys.get("p1")).not.toBeNull();
		activity.forget("p1");
		expect(keys.get("p1")).toBeNull();
		expect(count("memory_usage")).toBe(1);
	});

	test("counts can be deleted alone", () => {
		fill();
		activity.removeCounts(NOW);
		expect(count("memory_count")).toBe(0);
		expect(count("memory_usage")).toBe(2);
	});
});
