import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { UnlockLog } from "./log.js";

const T0 = Date.parse("2026-11-26T12:00:00.000Z");
const DAY = 86_400_000;

let db: ReturnType<typeof openDb>;
let now: number;
let file: string | null;

beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	now = T0;
	file = null;
});
afterEach(() => db.$client.close());

const line = (offsetMs: number, source: string, result: string) =>
	JSON.stringify({ at: new Date(T0 + offsetMs).toISOString(), source, result });

const log = (configured = true) =>
	new UnlockLog({
		db,
		configured,
		now: () => now,
		attemptsPath: "/run/neo-unlock/attempts",
		readAttempts: async () => file,
	});

describe("importAttempts", () => {
	test("copies the lines into the table, and the same lines again are not copied twice", async () => {
		file = [
			line(-3000, "192.168.1.20", "wrong"),
			line(-2000, "ssh:10.0.0.5", "wrong"),
			line(-1000, "console", "opened"),
		].join("\n");
		const l = log();
		expect(await l.importAttempts()).toBe(3);
		expect(await l.importAttempts()).toBe(0);
		// a longer file (new lines appended) adds only the new ones
		file += `\n${line(-500, "192.168.1.21", "wrong")}\n`;
		expect(await l.importAttempts()).toBe(1);
		expect(l.attempts({ limit: 50 })).toHaveLength(4);
	});

	test("lines that do not parse are skipped, the rest still come in", async () => {
		file = [
			"not json",
			"",
			'{"at":"yesterday","source":"x","result":"wrong"}',
			'{"at":"2026-11-26T11:00:00.000Z","source":"bad source!","result":"wrong"}',
			'{"at":"2026-11-26T11:00:00.000Z","source":"10.0.0.1","result":"hacked"}',
			line(-1000, "10.0.0.2", "wrong"),
		].join("\n");
		expect(await log().importAttempts()).toBe(1);
	});

	test("an absent file adds nothing; an unconfigured host never reads the file", async () => {
		file = null;
		expect(await log().importAttempts()).toBe(0);
		file = line(0, "console", "opened");
		expect(await log(false).importAttempts()).toBe(0);
		expect(
			db.$client.prepare("select count(*) from unlock_attempts").pluck().get(),
		).toBe(0);
	});

	test("the same time and source with another result are two rows", async () => {
		file = [line(0, "10.0.0.1", "wrong"), line(0, "10.0.0.1", "busy")].join(
			"\n",
		);
		expect(await log().importAttempts()).toBe(2);
	});

	test("rows older than 365 days are deleted by the import, newer ones stay", async () => {
		file = [
			line(-366 * DAY, "10.0.0.1", "wrong"),
			line(-364 * DAY, "10.0.0.1", "wrong"),
		].join("\n");
		await log().importAttempts();
		expect(
			db.$client.prepare("select count(*) from unlock_attempts").pluck().get(),
		).toBe(1);
	});

	test("no secret-shaped field is ever stored: the table has only at, source, result", async () => {
		file = JSON.stringify({
			at: new Date(T0).toISOString(),
			source: "10.0.0.1",
			result: "wrong",
			secret: "hunter2",
		});
		await log().importAttempts();
		const rows = db.$client
			.prepare("select * from unlock_attempts")
			.all() as Record<string, unknown>[];
		expect(Object.keys(rows[0] ?? {}).sort()).toEqual([
			"at",
			"id",
			"result",
			"source",
		]);
		expect(JSON.stringify(rows)).not.toContain("hunter2");
	});
});

describe("status and the Home item", () => {
	test("a real boot: wrong, wrong, then the unlock; the item counts the tries that came before it (review I7)", async () => {
		file = [
			line(-9000, "10.0.0.1", "wrong"),
			line(-8000, "10.0.0.1", "wrong"),
			line(-7000, "console", "opened"),
		].join("\n");
		const l = log();
		await l.importAttempts();
		const s = l.status();
		expect(s.configured).toBe(true);
		expect(s.failedSinceLast).toBe(2);
		expect(s.lastUnlock).toEqual({ at: T0 - 7000, source: "console" });
		expect(l.attention()).toEqual([
			{
				id: "unlock-failed-tries",
				level: "warn",
				title: "2 failed unlock tries before the last unlock",
				detail: expect.stringContaining("unlock log"),
				href: "/settings/security",
			},
		]);
	});

	test("tries before the unlock before that one were already shown: only the tries of this boot count", async () => {
		file = [
			line(-90_000, "10.0.0.1", "wrong"),
			line(-80_000, "10.0.0.1", "wrong"),
			line(-70_000, "console", "opened"), // the previous boot
			line(-9000, "10.0.0.9", "wrong"),
			line(-8000, "10.0.0.9", "busy"),
			line(-7000, "10.0.0.9", "wrong"),
			line(-6000, "ssh:10.0.0.5", "opened"), // this boot
		].join("\n");
		const l = log();
		await l.importAttempts();
		expect(l.status().failedSinceLast).toBe(2);
		expect(l.status().lastUnlock).toEqual({
			at: T0 - 6000,
			source: "ssh:10.0.0.5",
		});
	});

	test("one try says 'try'; the next boot's clean unlock takes the item away", async () => {
		file = [
			line(-3000, "10.0.0.9", "wrong"),
			line(-2000, "console", "opened"),
		].join("\n");
		const l = log();
		await l.importAttempts();
		expect(l.attention()[0]?.title).toBe(
			"1 failed unlock try before the last unlock",
		);
		// the next boot, no wrong try before its unlock: the tries are counted back to the unlock before it, which came after the wrong one
		file = `${file}\n${line(-1000, "console", "opened")}`;
		await l.importAttempts();
		expect(l.attention()).toEqual([]);
		expect(l.status().failedSinceLast).toBe(0);
	});

	test("the old order (unlock, then a wrong try) still counts: nothing is lost if one ever follows an unlock", async () => {
		file = [
			line(-3000, "console", "opened"),
			line(-2000, "10.0.0.9", "wrong"),
		].join("\n");
		const l = log();
		await l.importAttempts();
		expect(l.status().failedSinceLast).toBe(1);
	});

	test("no unlock logged yet: every wrong password counts, lastUnlock is null", async () => {
		file = [
			line(-2000, "10.0.0.9", "wrong"),
			line(-1000, "10.0.0.9", "wrong"),
		].join("\n");
		const l = log();
		await l.importAttempts();
		expect(l.status()).toEqual({
			configured: true,
			lastUnlock: null,
			failedSinceLast: 2,
		});
	});

	test("dismissing clears the item until there is a newer failed try", async () => {
		file = [
			line(-3000, "console", "opened"),
			line(-2000, "10.0.0.9", "wrong"),
		].join("\n");
		const l = log();
		await l.importAttempts();
		expect(l.attention()).toHaveLength(1);
		l.dismissFailures();
		expect(l.attention()).toEqual([]);
		expect(l.status().failedSinceLast).toBe(0);
		// the unlock log itself still has the row
		expect(l.attempts({ limit: 10 })).toHaveLength(2);
		now += 1000;
		file = `${file}\n${line(2000, "10.0.0.9", "wrong")}`;
		await l.importAttempts();
		expect(l.status().failedSinceLast).toBe(1);
		expect(l.attention()).toHaveLength(1);
	});

	test("an unconfigured host has no status, no item and no rows", async () => {
		file = line(-1000, "10.0.0.9", "wrong");
		const l = log(false);
		await l.importAttempts();
		expect(l.status()).toEqual({
			configured: false,
			lastUnlock: null,
			failedSinceLast: 0,
		});
		expect(l.attention()).toEqual([]);
		expect(l.attempts({ limit: 10 })).toEqual([]);
	});
});

describe("attempts (paged)", () => {
	test("newest first, 'before' is the id of the last row of the page before", async () => {
		file = Array.from({ length: 7 }, (_, i) =>
			line(i * 1000, `10.0.0.${i}`, "wrong"),
		).join("\n");
		const l = log();
		await l.importAttempts();
		const first = l.attempts({ limit: 3 });
		expect(first.map((r) => r.source)).toEqual([
			"10.0.0.6",
			"10.0.0.5",
			"10.0.0.4",
		]);
		const second = l.attempts({ limit: 3, before: first[2]?.id });
		expect(second.map((r) => r.source)).toEqual([
			"10.0.0.3",
			"10.0.0.2",
			"10.0.0.1",
		]);
		const third = l.attempts({ limit: 3, before: second[2]?.id });
		expect(third.map((r) => r.source)).toEqual(["10.0.0.0"]);
	});
});

describe("migration 0054", () => {
	test("creates unlock_attempts with the unique index", () => {
		const cols = db.$client
			.prepare(
				"select name from pragma_table_info('unlock_attempts') order by cid",
			)
			.pluck()
			.all();
		expect(cols).toEqual(["id", "at", "source", "result"]);
		const idx = db.$client
			.prepare(
				"select name from pragma_index_list('unlock_attempts') order by name",
			)
			.pluck()
			.all();
		expect(idx).toEqual(
			expect.arrayContaining([
				"unlock_attempts_unique",
				"unlock_attempts_at_idx",
			]),
		);
	});
});

describe("wantsUnlockCertificate", () => {
	const make = (configured: boolean, certificatePrepared?: boolean) =>
		new UnlockLog({
			db,
			configured,
			...(certificatePrepared === undefined ? {} : { certificatePrepared }),
			now: () => now,
		});

	test("only the lock itself or the conversion's marker asks for the lock page's certificate", () => {
		expect(make(false).wantsUnlockCertificate).toBe(false);
		expect(make(false, false).wantsUnlockCertificate).toBe(false);
		expect(make(true).wantsUnlockCertificate).toBe(true);
		// phase 1 of the conversion: the certificate, and nothing else of the lock
		const prepared = make(false, true);
		expect(prepared.wantsUnlockCertificate).toBe(true);
		expect(prepared.configured).toBe(false);
	});
});

describe("a preboot host (the unlock environment's attempts file, read through the helper)", () => {
	const prebootLog = (read: () => Promise<string | null>) =>
		new UnlockLog({
			db,
			configured: true,
			now: () => now,
			attemptsPath: "/run/neo-unlock/attempts",
			readAttempts: async () => file,
			readPrebootAttempts: read,
		});

	test("its lines come in: opened counts as the good unlock, rate-limited is accepted, the rest of the host's log is kept", async () => {
		file = line(-9000, "console", "opened");
		const l = prebootLog(async () =>
			[
				line(-3000, "192.168.1.20", "wrong"),
				line(-2500, "192.168.1.20", "rate-limited"),
				line(-2000, "ssh:192.168.1.21", "wrong"),
				line(-1000, "192.168.1.21", "opened"),
			].join("\n"),
		);
		expect(await l.importAttempts()).toBe(5);
		expect(await l.importAttempts()).toBe(0);
		const s = l.status();
		expect(s.configured).toBe(true);
		expect(s.lastUnlock?.source).toBe("192.168.1.21");
		// two wrong tries came before the unlock of this boot; the earlier unlock (-9000) bounds them
		expect(s.failedSinceLast).toBe(2);
		expect(
			l.attempts({ limit: 10 }).some((a) => a.result === "rate-limited"),
		).toBe(true);
		expect(l.attention()).toHaveLength(1);
	});

	test("a helper that fails does not stop the bind lock's file and is not an error", async () => {
		file = line(-1000, "console", "opened");
		const l = prebootLog(async () => {
			throw new Error("helper is down");
		});
		expect(await l.importAttempts()).toBe(1);
	});

	test("no file in either place adds nothing; a host that is not encrypted never asks the helper", async () => {
		file = null;
		expect(await prebootLog(async () => null).importAttempts()).toBe(0);
		let asked = 0;
		const plain = new UnlockLog({
			db,
			configured: false,
			now: () => now,
			readPrebootAttempts: async () => {
				asked++;
				return line(0, "console", "opened");
			},
		});
		expect(await plain.importAttempts()).toBe(0);
		expect(asked).toBe(0);
	});
});

describe("configured asked every time", () => {
	test("a host that becomes encrypted while neod runs imports, shows its log and says configured from then on", async () => {
		const state = { on: false };
		file = line(-1000, "console", "wrong");
		const l = new UnlockLog({
			db,
			configured: () => state.on,
			now: () => now,
			attemptsPath: "/run/neo-unlock/attempts",
			readAttempts: async () => file,
		});
		expect(l.configured).toBe(false);
		expect(await l.importAttempts()).toBe(0);
		expect(l.status().configured).toBe(false);
		expect(l.attention()).toEqual([]);
		state.on = true;
		expect(l.configured).toBe(true);
		expect(await l.importAttempts()).toBe(1);
		expect(l.status().configured).toBe(true);
	});
});
