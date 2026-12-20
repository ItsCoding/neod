import { beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { KEEP_PER_MACHINE, MachineEventLog } from "./event-log.js";
import { lifecycleLine } from "./service.js";

let db: Db;
let now = 1_800_000_000_000;
let log: MachineEventLog;

beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	now = 1_800_000_000_000;
	log = new MachineEventLog(db, () => now++);
});

describe("lifecycleLine", () => {
	test.each([
		["Started Booted", "info", "Machine started"],
		["Started Restored", "info", "Machine started"],
		["Shutdown Finished after host request", "info", "Machine stopped"],
		["Stopped Destroyed", "info", "Machine stopped"],
		["Stopped Crashed", "error", "Machine crashed"],
		["Crashed Panicked", "error", "Machine crashed"],
		["Suspended Paused", "info", "Machine paused"],
		["Resumed Unpaused", "info", "Machine resumed"],
	])("%s", (detail, level, message) => {
		expect(lifecycleLine(detail)).toEqual({ level, message });
	});

	test("a pause for I/O errors and unrelated events add no generic line", () => {
		expect(lifecycleLine("Suspended I/O Error")).toBeNull();
		expect(lifecycleLine("Defined Added")).toBeNull();
		expect(lifecycleLine("Undefined Removed")).toBeNull();
	});
});

describe("MachineEventLog", () => {
	test("lists the newest lines oldest first", () => {
		for (let i = 1; i <= 5; i++) log.add("u1", "info", "neo", `line ${i}`);
		log.add("u2", "warn", "libvirt", "other machine");
		const lines = log.list("u1", 3);
		expect(lines.map((l) => l.message)).toEqual(["line 3", "line 4", "line 5"]);
		expect(lines[0]).toMatchObject({ level: "info", source: "neo" });
		expect(lines[0]?.at).toBeLessThan(lines[2]?.at ?? 0);
		expect(log.list("u2", 10)).toHaveLength(1);
		expect(log.list("nobody", 10)).toEqual([]);
	});

	test("the ioerror line carries its level and source", () => {
		log.add("u1", "error", "libvirt", "Paused: the host is out of disk space");
		expect(log.list("u1", 10)).toEqual([
			{
				at: expect.any(Number),
				level: "error",
				source: "libvirt",
				message: "Paused: the host is out of disk space",
			},
		]);
	});

	test("keeps the newest 2000 rows per machine and leaves other machines alone", () => {
		for (let i = 0; i < KEEP_PER_MACHINE + 25; i++)
			log.add("u1", "info", "neo", `m${i}`);
		log.add("u2", "info", "neo", "mine");
		const all = log.list("u1", 5000);
		expect(all).toHaveLength(KEEP_PER_MACHINE);
		expect(all[0]?.message).toBe("m25");
		expect(all.at(-1)?.message).toBe(`m${KEEP_PER_MACHINE + 24}`);
		expect(log.list("u2", 10)).toHaveLength(1);
		const rows = db.$client
			.prepare("select count(*) from machine_event where uuid = 'u1'")
			.pluck()
			.get();
		expect(rows).toBe(KEEP_PER_MACHINE);
		// 2000+ synchronous inserts: room for a loaded host.
	}, 60_000);

	test("a message is one clean line of bounded length", () => {
		log.add("u1", "info", "neo", "a\nb\u0000c d");
		log.add("u1", "info", "neo", "x".repeat(1000));
		const [first, second] = log.list("u1", 2);
		expect(first?.message).toBe("a b c d");
		expect(second?.message).toHaveLength(300);
	});

	test("forget removes a machine's lines", () => {
		log.add("u1", "info", "neo", "x");
		log.forget("u1");
		expect(log.list("u1", 10)).toEqual([]);
	});

	test("lines are plain data in the database, never executed", () => {
		const text = "'); drop table machine_event; --";
		log.add("u1", "info", "neo", text);
		expect(log.list("u1", 1)[0]?.message).toBe(text);
	});
});
