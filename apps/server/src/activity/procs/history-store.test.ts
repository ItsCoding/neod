import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BoxId, PROCESS_HISTORY_KEEP_MS } from "@neo/shared";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import {
	HistoryStore,
	type MinuteRecord,
	PruneClock,
	pruneBoxHistories,
} from "./history-store.js";

const MINUTE = 60_000;
/** The start of a minute. */
const T = 1_795_000_020_000 - (1_795_000_020_000 % MINUTE);
const FILE = "/2024/IMG_0412.HEIC";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function open(options: { rowMax?: number; path?: string } = {}) {
	const db = openDb(options.path ?? ":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	const errors: unknown[] = [];
	const store = new HistoryStore({
		db,
		rowMax: options.rowMax,
		onError: (error) => errors.push(error),
	});
	const rows = <T>(sql: string) => db.$client.prepare(sql).all() as T[];
	const count = (table: string) =>
		db.$client.prepare(`select count(*) from ${table}`).pluck().get() as number;
	return { db, store, errors, rows, count };
}

const record = (minute: number, program = "immich-server"): MinuteRecord => ({
	minute,
	seconds: 60,
	shareSeconds: 50,
	processSeconds: 40,
	processesPartial: true,
	diskBytes: 1000,
	shares: [
		{
			share: "photos",
			readBytes: 500,
			writeBytes: 0,
			dataOps: 4,
			listOps: 1,
			checkOps: 2,
			neodChecks: 1,
			named: "likely",
			partial: true,
		},
	],
	users: [
		{
			appKind: "stack",
			app: "immich",
			service: "immich-server",
			program,
			processes: 1,
			command: `${program} --serve`,
			readBytes: 500,
			writeBytes: 10,
			netRxBytes: 3,
			netTxBytes: 4,
			cpuMs: 200,
			nas: [
				{
					share: "photos",
					certainty: "likely",
					files: [{ path: FILE, place: "share" }],
					more: 0,
				},
			],
		},
	],
});

describe("writing a minute", () => {
	it("writes the minute, its shares and its users", () => {
		const { store, rows, errors } = open();
		store.write(record(T));
		expect(rows("select * from process_recorded")).toEqual([
			{
				minute: T,
				seconds: 60,
				share_seconds: 50,
				process_seconds: 40,
				processes_partial: 1,
				disk_bytes: 1000,
			},
		]);
		expect(rows("select * from share_minute")).toEqual([
			{
				minute: T,
				share: "photos",
				read_bytes: 500,
				write_bytes: 0,
				data_ops: 4,
				list_ops: 1,
				check_ops: 2,
				neod_checks: 1,
				named: "likely",
				partial: 1,
			},
		]);
		const [user] = rows<{ nas: string; program: string; minute: number }>(
			"select * from process_minute",
		);
		expect(user).toMatchObject({ minute: T, program: "immich-server" });
		expect(JSON.parse(user?.nas ?? "")).toEqual(record(T).users[0]?.nas);
		expect(errors).toEqual([]);
		expect(store.skippedMinutes).toBe(0);
	});

	it("a minute that is there already is neither written twice nor overwritten", () => {
		const { store, rows, count } = open();
		store.write(record(T, "first"));
		store.write({ ...record(T, "second"), seconds: 5, shares: [] });
		expect(rows("select seconds from process_recorded")).toEqual([
			{ seconds: 60 },
		]);
		expect(rows("select program from process_minute")).toEqual([
			{ program: "first" },
		]);
		expect(count("share_minute")).toBe(1);
		expect(store.skippedMinutes).toBe(1);
	});

	it("a busy database is not waited for: the minute is skipped and counted", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-history-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const path = join(dir, "neo.db");
		const { db, store, errors, count } = open({ path });
		const other = new Database(path);
		cleanup.push(() => other.close());
		other.exec("BEGIN IMMEDIATE");
		const before = Date.now();
		expect(() => store.write(record(T))).not.toThrow();
		expect(() => store.prune(T)).not.toThrow();
		// busy_timeout is 5 s: nothing waited for it, and it is back afterwards
		expect(Date.now() - before).toBeLessThan(2000);
		expect(db.$client.pragma("busy_timeout", { simple: true })).toBe(5000);
		expect(store.skippedMinutes).toBe(1);
		expect(errors).toEqual([]);
		other.exec("ROLLBACK");
		expect(count("process_recorded")).toBe(0);
		store.write(record(T + MINUTE));
		expect(count("process_recorded")).toBe(1);
	});

	it("a full database is counted, throws nothing, and no file name or command line gets into the error", () => {
		const { db, store, errors, count } = open();
		db.$client.pragma(
			`max_page_count = ${db.$client.pragma("page_count", { simple: true })}`,
		);
		const big = record(T);
		const [user] = big.users;
		if (user) user.command = `${FILE} ${"x".repeat(100_000)}`;
		expect(() => store.write(big)).not.toThrow();
		expect(store.skippedMinutes).toBe(1);
		// all or nothing
		expect(count("process_recorded")).toBe(0);
		expect(errors).toHaveLength(1);
		const text = `${String(errors[0])} ${(errors[0] as Error).stack}`;
		expect(text).toContain("SQLITE_FULL");
		expect(text).not.toContain("IMG_0412");
		expect(text).not.toContain("xxxx");
		expect((errors[0] as Error).cause).toBeUndefined();
	});
});

describe("how long it is kept", () => {
	it("removes what is older than 7 days, from all three tables", () => {
		const { store, rows, errors } = open();
		const now = T + PROCESS_HISTORY_KEEP_MS;
		store.write(record(T - MINUTE));
		store.write(record(T));
		store.prune(now);
		expect(errors.map(String)).toEqual([]);
		for (const table of ["process_recorded", "share_minute", "process_minute"])
			expect(rows(`select minute from ${table}`)).toEqual([{ minute: T }]);
	});

	it("removes what lies more than a day in the future when told the clock can be trusted", () => {
		const { store, rows } = open();
		const HOUR = 3_600_000;
		for (const at of [T, T + 12 * HOUR, T + 48 * HOUR]) store.write(record(at));
		const left = () =>
			rows("select minute from process_minute order by minute");
		store.prune(T + MINUTE);
		expect(left()).toHaveLength(3);
		store.prune(T + MINUTE, { ahead: true });
		for (const table of ["process_recorded", "share_minute", "process_minute"])
			expect(rows(`select minute from ${table} order by minute`)).toEqual([
				{ minute: T },
				{ minute: T + 12 * HOUR },
			]);
	});

	it("over the row cap the oldest users go first", () => {
		const { store, rows, count } = open({ rowMax: 3 });
		for (let i = 0; i < 5; i += 1) store.write(record(T + i * MINUTE, `p${i}`));
		store.prune(T + 5 * MINUTE);
		expect(rows("select program from process_minute order by minute")).toEqual([
			{ program: "p2" },
			{ program: "p3" },
			{ program: "p4" },
		]);
		expect(count("process_recorded")).toBe(5);
	});
});

describe("PruneClock", () => {
	const H = 3_600_000;
	const T0 = 1_700_000_000_000;

	it("never leaves out two prunes in a row, and then goes by the earlier of the two readings", () => {
		const clock = new PruneClock();
		expect(clock.check(T0, 0)).toEqual({ now: T0, ahead: false });
		// asleep for two hours
		expect(clock.check(T0 + 3 * H, H)).toBeNull();
		expect(clock.check(T0 + 6 * H, 2 * H)).toEqual({
			now: T0 + 4 * H,
			ahead: false,
		});
		expect(clock.check(T0 + 9 * H, 3 * H)).toBeNull();
	});

	it("set back and then far ahead, removes nothing newer than the reading before says", () => {
		const clock = new PruneClock();
		clock.check(T0, 0);
		expect(clock.check(T0 - 3 * H, H)).toBeNull();
		expect(clock.check(T0 + 10_000 * H, 2 * H)).toEqual({
			now: T0 - 2 * H,
			ahead: false,
		});
	});
});

describe("the history of a second box", () => {
	const A = "box-0000000a" as BoxId;
	const B = "box-0000000b" as BoxId;

	it("is written into the box's tables, without shares, and a minute once per box", () => {
		const { db, store, errors, count } = open();
		const a = new HistoryStore({ db, box: A });
		store.write(record(T));
		a.write(record(T));
		a.write(record(T));
		new HistoryStore({ db, box: B }).write(record(T));
		expect(errors).toEqual([]);
		expect(a.skippedMinutes).toBe(1);
		expect(count("process_box_recorded")).toBe(2);
		expect(count("process_box_minute")).toBe(2 * record(T).users.length);
		expect(count("process_recorded")).toBe(1);
		expect(count("share_minute")).toBe(1);
	});

	it("is pruned and capped box by box", () => {
		const { db, store, rows, count } = open();
		const a = new HistoryStore({ db, box: A, rowMax: 2 });
		const b = new HistoryStore({ db, box: B });
		for (let i = 0; i < 4; i += 1) {
			store.write(record(T + i * MINUTE, `own${i}`));
			a.write(record(T + i * MINUTE, `a${i}`));
			b.write(record(T + i * MINUTE, `b${i}`));
		}
		a.prune(T + 5 * MINUTE);
		expect(
			rows("select program from process_box_minute where box like '%a'"),
		).toEqual([{ program: "a2" }, { program: "a3" }]);
		expect(count("process_box_minute")).toBe(6);
		// a week later everything of B is old; this server's rows and A's are theirs to prune
		b.prune(T + PROCESS_HISTORY_KEEP_MS + 10 * MINUTE);
		expect(count("process_box_minute")).toBe(2);
		expect(count("process_minute")).toBe(4);
		expect(count("share_minute")).toBe(4);
		pruneBoxHistories({ db }, T + PROCESS_HISTORY_KEEP_MS + 10 * MINUTE, {
			ahead: false,
		});
		expect(count("process_box_minute")).toBe(0);
		expect(count("process_box_recorded")).toBe(0);
		expect(count("process_minute")).toBe(4);
	});
});
