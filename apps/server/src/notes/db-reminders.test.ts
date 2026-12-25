// Reminders of to-dos: one message at the right time, never two, and nothing lost without a word.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { instantOf } from "@neo/shared";
import { describe, expect, test, vi } from "vitest";
import { cid, cleanup, MINUTE } from "../../test/notes-databases.js";
import { reminderRig } from "../../test/notes-reminders.js";
import { NOW } from "../../test/notes-today.js";
import { PRESET, writePolicy } from "../access/policy.js";

const HOUR = 60 * MINUTE;
// The app's clock starts at 2027-01-15T08:00:00Z, a Friday.
const utc = (day: string, time: string) => instantOf(day, time, "UTC");
const at = (time: string, day = "2027-01-15") => ({
	time: true as const,
	start: utc(day, time),
});
const due = { remind: { before: 0 as const } };

describe("a reminder", () => {
	test("is sent once, at its time", async () => {
		const r = await reminderRig();
		const id = await r.todo("Call", at("18:00"), due);
		await r.runAt(utc("2027-01-15", "17:59"));
		expect(r.sent).toEqual([]);
		await r.runAt(utc("2027-01-15", "18:00"));
		await r.runAt(utc("2027-01-15", "18:01"));
		expect(r.sent).toEqual([
			{
				key: `notes.reminder:${r.id}:${id}`,
				kind: "notes.reminder",
				title: "Call",
				body: "Due now · Jobs",
				href: `/notes/${r.id}?entry=${id}`,
			},
		]);
	});

	test("comes so long before, or at a chosen time", async () => {
		const r = await reminderRig();
		await r.todo("ten", at("18:00"), { remind: { before: 10 } });
		await r.todo("hour", at("18:00"), { remind: { before: 60 } });
		await r.todo("day", at("18:00", "2027-01-17"), {
			remind: { before: "day" },
		});
		await r.todo("chosen", at("18:00", "2027-02-01"), {
			remind: { at: utc("2027-01-15", "12:00") },
		});
		await r.runAt(utc("2027-01-15", "12:00"));
		await r.runAt(utc("2027-01-15", "17:00"));
		await r.runAt(utc("2027-01-15", "17:50"));
		await r.runAt(utc("2027-01-16", "18:00"));
		expect(r.sent.map((m) => [m.title, m.body])).toEqual([
			["chosen", "Due Mon 1 Feb at 18:00 · Jobs"],
			["hour", "Due in 1 hour, at 18:00 · Jobs"],
			["ten", "Due in 10 minutes, at 18:00 · Jobs"],
			["day", "Due tomorrow at 18:00 · Jobs"],
		]);
	});

	test("of a date without a time comes at the set time, which can be changed", async () => {
		const r = await reminderRig();
		await r.todo("A", "2027-01-16", due);
		await r.todo("B", "2027-01-17", due);
		expect(r.reminders.status()).toEqual({
			dayTime: "09:00",
			devices: 1,
			on: true,
			timeZone: "UTC",
		});
		await r.runAt(utc("2027-01-16", "09:00"));
		expect(r.sent.map((m) => m.body)).toEqual(["Due today · Jobs"]);
		r.app.clock.now = utc("2027-01-16", "10:00");
		expect(r.reminders.setDayTime("07:30").dayTime).toBe("07:30");
		await r.run();
		// the rows moved with it: it is not only that the old time is still to come
		expect(
			r.db.$client
				.prepare("select at from schedule_item where claimed_at is null")
				.pluck()
				.all(),
		).toEqual([utc("2027-01-17", "07:30")]);
		await r.runAt(utc("2027-01-17", "07:29"));
		expect(r.sent).toHaveLength(1);
		await r.runAt(utc("2027-01-17", "07:30"));
		await r.runAt(utc("2027-01-17", "09:00"));
		expect(r.sent.map((m) => m.title)).toEqual(["A", "B"]);
	});

	test("follows the entry: done, deleted, moved and back", async () => {
		const r = await reminderRig();
		const done = await r.todo("done", at("12:00"), due);
		const deleted = await r.todo("deleted", at("12:00"), due);
		const moved = await r.todo("moved", at("12:00"), due);
		await r.todo("none", at("12:00"));
		await r.todo("no date", undefined, due);
		await r.tick(done);
		await r.apply(r.id, { op: "entry.delete", entry: deleted, at: 0 });
		const move = (time: string) =>
			r.apply(r.id, {
				op: "entry.set",
				entry: moved,
				column: r.due,
				value: at(time),
			});
		await move("13:00");
		await r.runAt(utc("2027-01-15", "12:00"));
		expect(r.sent).toEqual([]);
		await r.runAt(utc("2027-01-15", "13:00"));
		expect(r.sent.map((m) => m.title)).toEqual(["moved"]);
		// another date is another reminder, the old date is the old one
		await move("14:00");
		await move("13:00");
		await move("14:00");
		await r.runAt(utc("2027-01-15", "14:00"));
		await move("13:00");
		await r.run();
		expect(r.sent).toHaveLength(2);
		// ticked away after the time and unticked: nothing that is over is announced again
		await r.tick(done, false);
		await r.apply(r.id, { op: "entry.restore", entry: deleted });
		await r.run();
		expect(r.sent).toHaveLength(2);
	});

	test("is not sent for a date that is over when it is typed, and is for one still to come", async () => {
		const r = await reminderRig();
		await r.todo("yesterday", "2027-01-14", due);
		await r.todo("soon", at("08:30"), { remind: { before: 60 } });
		await r.run();
		expect(r.sent.map((m) => [m.title, m.body])).toEqual([
			["soon", "Due in 30 minutes, at 08:30 · Jobs"],
		]);
	});

	test("of a database in the trash waits, comes back with it and goes with it", async () => {
		const r = await reminderRig();
		await r.todo("A", at("12:00"), due);
		await r.todo("B", at("18:00"), due);
		await r.notes.trash({ id: r.id });
		await r.runAt(utc("2027-01-15", "12:00"));
		expect(r.sent).toEqual([]);
		await r.notes.restore({ id: r.id });
		await r.run();
		expect(r.sent).toEqual([]);
		await r.runAt(utc("2027-01-15", "18:00"));
		expect(r.sent.map((m) => m.title)).toEqual(["B"]);
		await r.todo("C", at("19:00"), due);
		await r.notes.trash({ id: r.id });
		await r.notes.deleteForever({ id: r.id });
		expect(r.count("schedule_item", "claimed_at is null")).toBe(0);
		await r.runAt(utc("2027-01-15", "19:00"));
		expect(r.sent).toHaveLength(1);
	});

	test("keeps the 'day before' on the same time over both clock changes", async () => {
		const zone = "Europe/Berlin";
		const r = await reminderRig({ timeZone: zone });
		const berlin = (day: string, time: string) => instantOf(day, time, zone);
		for (const day of ["2027-03-28", "2027-10-31"])
			await r.todo(
				day,
				{ time: true, start: berlin(day, "10:00") },
				{ remind: { before: "day" } },
			);
		for (const day of ["2027-03-27", "2027-10-30"]) {
			await r.runAt(berlin(day, "09:59"));
			const before = r.sent.length;
			await r.runAt(berlin(day, "10:00"));
			expect(r.sent).toHaveLength(before + 1);
			expect(r.sent.at(-1)?.body).toBe("Due tomorrow at 10:00 · Jobs");
		}
	});
});

describe("the router", () => {
	test("answers for the reminders and takes another time for dates without one", async () => {
		const r = await reminderRig();
		expect(await r.dbs.reminders()).toEqual({
			dayTime: "09:00",
			devices: 1,
			on: true,
			timeZone: "UTC",
		});
		expect((await r.dbs.setReminderTime({ time: "06:45" })).dayTime).toBe(
			"06:45",
		);
		expect((await r.dbs.reminders()).dayTime).toBe("06:45");
		await expect(r.dbs.setReminderTime({ time: "24:00" })).rejects.toThrow();
		expect(r.audits()).toContain("notes.db.reminderTime");
	});
});

describe("who may not change Notes", () => {
	test("reads how reminders are set, and does not set it", async () => {
		const r = await reminderRig();
		const policy = structuredClone(PRESET);
		policy.levels.notes.lan = "view";
		writePolicy(r.db, policy, "owner", NOW);
		await expect(r.dbs.reminders()).resolves.toMatchObject({ devices: 1 });
		await expect(
			r.dbs.setReminderTime({ time: "06:00" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});

describe("never twice", () => {
	test("after a restart before, between claim and sending, and after", async () => {
		const r = await reminderRig();
		await r.todo("before", at("12:00"), due);
		await r.todo("after", at("09:00"), due);
		await r.runAt(utc("2027-01-15", "09:00"));
		expect(r.sent).toHaveLength(1);
		// after sending
		await r.restart();
		await r.run();
		expect(r.sent).toHaveLength(1);
		// before the claim: it was off at the time
		r.app.clock.now = utc("2027-01-15", "12:30");
		await r.restart();
		await r.run();
		expect(r.sent.map((m) => m.body)).toEqual([
			"Due now · Jobs",
			"Was due at 12:00 · Jobs",
		]);
		// between claim and sending: neod goes down while the message is on its way
		await r.todo("between", at("13:00"), due);
		r.phone.answer = "hang";
		void r.runAt(utc("2027-01-15", "13:00"));
		await vi.waitFor(() => expect(r.sent).toHaveLength(3));
		r.phone.answer = "ok";
		r.app.clock.now = utc("2027-01-15", "13:10");
		await r.restart();
		await r.run();
		expect(r.sent.slice(3).map((m) => m.body)).toEqual([
			"1 reminder may not have reached you. Look at your to-dos.",
		]);
		await r.restart();
		await r.run();
		expect(r.sent).toHaveLength(4);
	});

	test("with a clock set back and forward again", async () => {
		const r = await reminderRig();
		await r.todo("A", at("12:00"), due);
		await r.runAt(utc("2027-01-15", "12:00"));
		await r.runAt(utc("2027-01-15", "10:00"));
		await r.restart();
		await r.runAt(utc("2027-01-15", "12:00"));
		expect(r.sent).toHaveLength(1);
		await r.todo("B", at("12:00", "2027-01-20"), due);
		await r.runAt(utc("2027-01-21", "09:00"));
		await r.runAt(utc("2027-01-15", "12:00"));
		await r.runAt(utc("2027-01-20", "12:00"));
		expect(r.sent.map((m) => m.title)).toEqual(["A", "B"]);
	});

	test("with two schedulers looking at the same moment", async () => {
		const r = await reminderRig();
		await r.todo("A", at("12:00"), due);
		await r.todo("B", at("12:00"), due);
		const other = r.another();
		await other.start();
		r.app.clock.now = utc("2027-01-15", "12:00");
		await Promise.all([r.run(), other.run(), r.run(), other.run()]);
		expect(r.sent.map((m) => m.title).sort()).toEqual(["A", "B"]);
	});

	test("after an older backup of neod was put back", async () => {
		const folder = mkdtempSync(join(tmpdir(), "neo-reminders-"));
		cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
		const markFile = join(folder, "reminders.mark");
		const r = await reminderRig({ markFile });
		await r.todo("A", at("12:00"), due);
		await r.todo("B", at("18:00"), due);
		const rows = r.db.$client.prepare("select * from schedule_item").all();
		await r.runAt(utc("2027-01-15", "12:00"));
		expect(Number(readFileSync(markFile, "utf8"))).toBe(
			utc("2027-01-15", "12:00"),
		);
		// the backup is from the morning: its rows are not claimed, and it knows of no message
		r.stop();
		r.db.$client.prepare("delete from schedule_item").run();
		r.db.$client
			.prepare("delete from setting where key = 'notes.reminder.mark'")
			.run();
		const insert = r.db.$client.prepare(
			"insert into schedule_item (kind, key, at, payload, claimed_at, result) values (@kind, @key, @at, @payload, @claimed_at, @result)",
		);
		for (const row of rows) insert.run(row);
		r.app.clock.now = utc("2027-01-15", "14:00");
		await r.restart();
		await r.run();
		expect(r.sent).toHaveLength(1);
		await r.runAt(utc("2027-01-15", "18:00"));
		expect(r.sent.map((m) => m.title)).toEqual(["A", "B"]);
	});
});

describe("a long list", () => {
	const fill = (
		r: Awaited<ReturnType<typeof reminderRig>>,
		entries: number,
	) => {
		const insert = r.db.$client.prepare(
			"insert into note_entry (database_id, id, title, data, sort, created_at, updated_at, bytes) values (?, ?, 'x', ?, 'm1', 0, 0, 100)",
		);
		const data = JSON.stringify({ [r.due]: at("12:00"), [r.reminder]: due });
		r.db.$client.transaction(() => {
			for (let i = 0; i < entries; i++)
				insert.run(r.id, `e${String(i).padStart(11, "0")}`, data);
		})();
	};

	test("is compared in slices that lose and double nothing", async () => {
		const r = await reminderRig();
		fill(r, 1_234);
		await r.restart();
		expect(r.count("schedule_item", "claimed_at is null")).toBe(1_234);
		// some are gone meanwhile, without being followed
		r.db.$client.prepare("delete from note_entry where id like '%7'").run();
		await r.restart();
		expect(r.count("schedule_item")).toBe(r.count("note_entry"));
	});

	test("tells of a great many that were missed in one message", async () => {
		const r = await reminderRig();
		fill(r, 2_500);
		r.app.clock.now = utc("2027-01-20", "12:00");
		await r.restart();
		await r.run();
		await r.run();
		expect(r.sent.map((m) => m.body)).toEqual(["2500 to-dos are overdue"]);
	});
});

describe("nothing lost without a word", () => {
	test("off for an hour and for three days", async () => {
		const r = await reminderRig();
		for (const [title, day] of [
			["a", "2027-01-15"],
			["b", "2027-01-16"],
			["c", "2027-01-17"],
			["d", "2027-01-18"],
		] as const)
			await r.todo(title, at("12:00", day), due);
		r.app.clock.now = utc("2027-01-15", "13:00");
		await r.restart();
		await r.run();
		expect(r.sent.map((m) => m.body)).toEqual(["Was due at 12:00 · Jobs"]);
		r.app.clock.now = utc("2027-01-18", "13:00");
		await r.restart();
		await r.run();
		await r.run();
		expect(r.sent.slice(1).map((m) => [m.title, m.body, m.href])).toEqual([
			["To-dos", "2 to-dos are overdue", "/notes"],
			["d", "Was due at 12:00 · Jobs", `/notes/${r.id}?entry=${r.ids.d}`],
		]);
	});

	test("overdue for weeks is one message", async () => {
		const r = await reminderRig();
		await r.todo("Water", "2027-01-16", {
			...due,
			repeat: { every: "day", from: "due" },
		});
		r.app.clock.now = utc("2027-02-20", "12:00");
		await r.restart();
		await r.run();
		await r.runAt(utc("2027-02-21", "12:00"));
		expect(r.sent.map((m) => m.body)).toEqual(["1 to-do is overdue"]);
	});

	test("with no device nothing counts as sent", async () => {
		const r = await reminderRig();
		r.phone.devices = 0;
		await r.todo("A", at("12:00"), due);
		await r.runAt(utc("2027-01-15", "12:00"));
		expect(r.sent).toEqual([]);
		expect(r.reminders.status().devices).toBe(0);
		expect(r.count("schedule_item", "claimed_at is null")).toBe(1);
		r.phone.devices = 1;
		await r.runAt(utc("2027-01-15", "12:05"));
		expect(r.sent.map((m) => m.body)).toEqual(["Was due at 12:00 · Jobs"]);
	});

	test("tells of a next try that a stop cut off", async () => {
		const r = await reminderRig();
		r.phone.answer = "fail";
		await r.todo("A", at("12:00"), due);
		await r.runAt(utc("2027-01-15", "12:00"));
		r.phone.answer = "hang";
		void r.runAt(utc("2027-01-15", "12:15"));
		await vi.waitFor(() => expect(r.sent).toHaveLength(2));
		r.phone.answer = "ok";
		r.app.clock.now = utc("2027-01-15", "12:25");
		await r.restart();
		await r.run();
		expect(r.sent.slice(2).map((m) => m.body)).toEqual([
			"1 reminder may not have reached you. Look at your to-dos.",
		]);
	});

	test("is tried three times more when no device takes it", async () => {
		const r = await reminderRig();
		r.phone.answer = "fail";
		await r.todo("A", at("12:00"), due);
		for (let i = 0; i < 10; i++)
			await r.runAt(utc("2027-01-15", "12:00") + i * 15 * MINUTE);
		expect(r.sent).toHaveLength(4);
		expect(
			r.db.$client.prepare("select result from schedule_item").pluck().get(),
		).toBe("failed");
		r.phone.answer = "ok";
		await r.restart();
		await r.runAt(utc("2027-01-16", "12:00"));
		expect(r.sent).toHaveLength(4);
	});

	test("beyond 30 in an hour comes together in one message", async () => {
		const r = await reminderRig();
		for (let i = 0; i < 37; i++) await r.todo(`t${i}`, at("12:00"), due);
		await r.runAt(utc("2027-01-15", "12:00"));
		expect(r.sent).toHaveLength(31);
		expect(r.sent.at(-1)?.body).toBe("7 more to-dos are due");
		await r.todo("late", at("12:10"), due);
		await r.runAt(utc("2027-01-15", "12:10"));
		expect(r.sent.at(-1)?.body).toBe("1 more to-do is due");
		// an hour later there is room again
		await r.todo("next", at("14:00"), due);
		await r.runAt(utc("2027-01-15", "14:00"));
		expect(r.sent.at(-1)?.title).toBe("next");
		expect(r.count("schedule_item", "claimed_at is null")).toBe(0);
	});

	test("says nothing while its switch is off, and nothing of it later", async () => {
		const r = await reminderRig();
		r.phone.on = false;
		await r.todo("A", at("12:00"), due);
		await r.runAt(utc("2027-01-15", "12:00"));
		r.phone.on = true;
		await r.runAt(utc("2027-01-15", "12:01"));
		expect(r.sent).toEqual([]);
	});

	test("is found again at the start when its row is missing", async () => {
		const r = await reminderRig();
		await r.todo("A", at("12:00"), due);
		await r.tick(await r.todo("B", at("12:00"), due));
		r.db.$client.prepare("delete from schedule_item").run();
		await r.restart();
		await r.runAt(utc("2027-01-15", "12:00"));
		expect(r.sent.map((m) => m.title)).toEqual(["A"]);
	});

	test("comes for the next one of a repeat", async () => {
		const r = await reminderRig();
		const first = await r.todo("Water", at("18:00"), {
			...due,
			repeat: { every: "week", from: "due" },
		});
		await r.dbs.tick({
			id: r.id,
			entryId: first,
			done: true,
			commandId: cid(),
		});
		await r.runAt(utc("2027-01-15", "18:00"));
		expect(r.sent).toEqual([]);
		await r.runAt(utc("2027-01-22", "18:00"));
		expect(r.sent.map((m) => m.body)).toEqual([
			"Due now · Jobs · repeats weekly",
		]);
	});
});

/** So many to-dos due at 12:00, written straight into the table. */
function fill(
	r: Awaited<ReturnType<typeof reminderRig>>,
	entries: number,
	date: unknown = at("12:00"),
) {
	const insert = r.db.$client.prepare(
		"insert into note_entry (database_id, id, title, data, sort, created_at, updated_at, bytes) values (?, ?, 'x', ?, 'm1', 0, 0, 100)",
	);
	const data = JSON.stringify({ [r.due]: date, [r.reminder]: due });
	r.db.$client.transaction(() => {
		for (let i = 0; i < entries; i++)
			insert.run(r.id, `e${String(i).padStart(11, "0")}`, data);
	})();
}

describe("a message for several that could not be sent", () => {
	test("is tried again as one message, also after a restart", async () => {
		const r = await reminderRig();
		for (const day of ["2027-01-16", "2027-01-17", "2027-01-18"])
			await r.todo(day, at("12:00", day), due);
		r.app.clock.now = utc("2027-01-25", "12:00");
		r.phone.answer = "fail";
		await r.restart();
		await r.run();
		await r.restart();
		r.phone.answer = "ok";
		await r.runAt(utc("2027-01-25", "12:15"));
		await r.runAt(utc("2027-01-25", "12:30"));
		expect(r.sent.map((m) => m.body)).toEqual([
			"3 to-dos are overdue",
			"3 to-dos are overdue",
		]);
	});

	test("beyond the hour's limit keeps being one, with a key of its own each time", async () => {
		const r = await reminderRig();
		fill(r, 33);
		await r.restart();
		r.app.clock.now = utc("2027-01-15", "12:00");
		r.phone.failSeveral = true;
		await r.run();
		r.phone.failSeveral = false;
		await r.runAt(utc("2027-01-15", "12:15"));
		const summaries = () => r.sent.filter((m) => m.title === "To-dos");
		expect(summaries().map((m) => m.body)).toEqual([
			"3 more to-dos are due",
			"3 more to-dos are due",
		]);
		// the same message again keeps its key; another one has another, so that it replaces nothing
		expect(summaries()[1]?.key).toBe(summaries()[0]?.key);
		await r.todo("late", at("12:20"), due);
		await r.runAt(utc("2027-01-15", "12:20"));
		expect(summaries().at(-1)?.body).toBe("1 more to-do is due");
		expect(summaries().at(-1)?.key).not.toBe(summaries()[0]?.key);
	});
});

describe("something damaged", () => {
	test("stops only itself, and is said once, by ids", async () => {
		const errors: string[] = [];
		const r = await reminderRig({ errors });
		const bad = await r.todo("secret words", at("12:00"), due);
		await r.todo("good", at("12:00"), due);
		const other = await r.make("todo");
		r.db.$client
			.prepare("update note_entry set data = '{secret words' where id = ?")
			.run(bad);
		r.db.$client
			.prepare(
				"update note_database set schema = '{secret words' where note_id = ?",
			)
			.run(other);
		await r.restart();
		await r.runAt(utc("2027-01-15", "12:00"));
		await r.restart();
		await r.runAt(utc("2027-01-15", "12:05"));
		expect(r.sent.map((m) => m.title)).toEqual(["good"]);
		// once per start, not once per look
		expect(errors.filter((e) => e.includes(bad))).toHaveLength(2);
		expect(errors.filter((e) => e.includes(other))).toHaveLength(2);
		expect(errors.join()).not.toContain("secret");
		await r.run();
		await r.run();
		expect(errors).toHaveLength(4);
	});
});

describe("a time that has passed when it is set", () => {
	test("is not sent: a chosen one, or today's for a date without a time", async () => {
		const r = await reminderRig();
		r.app.clock.now = utc("2027-01-15", "10:00");
		await r.todo("today", "2027-01-15", due);
		await r.todo("chosen", at("18:00"), {
			remind: { at: utc("2027-01-15", "09:00") },
		});
		await r.runAt(utc("2027-01-15", "18:00"));
		expect(r.sent).toEqual([]);
	});
});

describe("what is kept and followed", () => {
	test("a sent reminder's row for 90 days after nothing wants it", async () => {
		const r = await reminderRig();
		const id = await r.todo("A", at("12:00"), due);
		await r.runAt(utc("2027-01-15", "12:00"));
		await r.apply(r.id, { op: "entry.delete", entry: id, at: 0 });
		r.app.clock.now = utc("2027-04-14", "12:00");
		await r.restart();
		expect(r.count("schedule_item")).toBe(1);
		r.app.clock.now = utc("2027-04-16", "12:00");
		await r.restart();
		expect(r.count("schedule_item")).toBe(0);
	});

	test("another column for reminders says anew which entries remind", async () => {
		const r = await reminderRig();
		const other = await r.column(r.id, "reminder", "Other");
		await r.todo("A", at("12:00"), undefined, { [other]: due });
		await r.todo("B", at("12:00"), due);
		await r.apply(r.id, {
			op: "role.set",
			role: "reminder",
			value: { column: other },
		});
		await r.runAt(utc("2027-01-15", "12:00"));
		expect(r.sent.map((m) => m.title)).toEqual(["A"]);
	});
});

describe("a clock that was far ahead", () => {
	test("does not make a later restore drop what is still to come", async () => {
		const folder = mkdtempSync(join(tmpdir(), "neo-reminders-"));
		cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
		const markFile = join(folder, "reminders.mark");
		const r = await reminderRig({ markFile });
		await r.todo("A", at("12:00"), due);
		writeFileSync(markFile, String(utc("2030-01-01", "00:00")));
		await r.restart();
		await r.runAt(utc("2027-01-15", "12:00"));
		expect(r.sent.map((m) => m.title)).toEqual(["A"]);
	});
});

describe("many rows", () => {
	test("take another time of day a piece at a time", async () => {
		const r = await reminderRig();
		fill(r, 1_234, { time: false, start: "2027-01-20" });
		await r.restart();
		const moved = () =>
			r.count("schedule_item", `at = ${utc("2027-01-20", "07:00")}`);
		r.reminders.setDayTime("07:00");
		expect(moved()).toBeLessThan(1_234);
		await r.run();
		expect(moved()).toBe(1_234);
	});
});

describe("without a device", () => {
	test("nothing is looked at again and again, and a new device is served at once", async () => {
		const r = await reminderRig();
		r.phone.devices = 0;
		await r.todo("A", at("12:00"), due);
		r.app.clock.now = utc("2027-01-15", "12:00");
		await r.run();
		r.phone.add();
		await vi.waitFor(() => expect(r.sent).toHaveLength(1));
	});
});

describe("values that are well formed and nonsense", () => {
	test("stop neither the start, the other reminders nor the other to-dos", async () => {
		const errors: string[] = [];
		const r = await reminderRig({ errors });
		const day = await r.todo("day", at("12:00"), due);
		const huge = await r.todo("huge", at("12:00"), due);
		const far = await r.todo("far", at("12:00"), due);
		await r.todo("good", at("12:00"), due);
		const write = (id: string, column: string, value: unknown) =>
			r.db.$client
				.prepare(
					"update note_entry set data = json_set(data, ?, json(?)) where id = ?",
				)
				.run(`$."${column}"`, JSON.stringify(value), id);
		write(day, r.due, { time: false, start: "2027-99-99" });
		write(huge, r.due, { time: true, start: 1e300 });
		write(far, r.reminder, { remind: { at: 1e300 } });
		const other = await r.make("todo");
		r.db.$client
			.prepare("update note_database set schema = '{}' where note_id = ?")
			.run(other);
		await r.restart();
		await r.runAt(utc("2027-01-15", "12:00"));
		expect(r.sent.map((m) => m.title)).toEqual(["good"]);
		const todos = await r.dbs.todos({ days: 7 });
		expect(todos.today.map((t) => t.title).sort()).toEqual(["far", "good"]);
		expect(errors.join()).toContain(day);
		expect(errors.join()).toContain(huge);
		await r.tick(far);
	});
});

describe("another time of day for dates without one", () => {
	const states = (r: Awaited<ReturnType<typeof reminderRig>>) =>
		r.db.$client
			.prepare("select at, result from schedule_item order by at")
			.all();

	test("later: what had passed today comes after all", async () => {
		const r = await reminderRig();
		r.app.clock.now = utc("2027-01-15", "10:00");
		await r.todo("today", "2027-01-15", due);
		await r.runAt(utc("2027-01-15", "10:00"));
		expect(r.sent).toEqual([]);
		r.reminders.setDayTime("11:00");
		await r.run();
		await r.runAt(utc("2027-01-15", "11:00"));
		expect(r.sent.map((m) => m.title)).toEqual(["today"]);
	});

	test("earlier and already over: nothing is sent", async () => {
		const r = await reminderRig();
		await r.todo("today", "2027-01-15", due);
		r.app.clock.now = utc("2027-01-15", "08:30");
		r.reminders.setDayTime("08:15");
		await r.run();
		await r.runAt(utc("2027-01-15", "09:00"));
		expect(r.sent).toEqual([]);
		expect(states(r)).toEqual([
			{ at: utc("2027-01-15", "08:15"), result: "past" },
		]);
		// and later again brings it back
		r.reminders.setDayTime("09:30");
		await r.run();
		await r.runAt(utc("2027-01-15", "09:30"));
		expect(r.sent.map((m) => m.title)).toEqual(["today"]);
	});
});

describe("a second server that starts while the first is sending", () => {
	test("says nothing of it, and only once it is surely lost", async () => {
		const r = await reminderRig();
		await r.todo("A", at("12:00"), due);
		r.phone.answer = "hang";
		void r.runAt(utc("2027-01-15", "12:00"));
		await vi.waitFor(() => expect(r.sent).toHaveLength(1));
		r.phone.answer = "ok";
		const other = r.another();
		await other.start();
		await other.run();
		expect(r.sent).toHaveLength(1);
		r.app.clock.now = utc("2027-01-15", "12:10");
		await other.run();
		expect(r.sent.slice(1).map((m) => m.body)).toEqual([
			"1 reminder may not have reached you. Look at your to-dos.",
		]);
	});

	test("tries that word again when it fails, though nothing else waits", async () => {
		const r = await reminderRig();
		await r.todo("A", at("12:00"), due);
		r.phone.answer = "hang";
		void r.runAt(utc("2027-01-15", "12:00"));
		await vi.waitFor(() => expect(r.sent).toHaveLength(1));
		r.phone.answer = "fail";
		r.app.clock.now = utc("2027-01-15", "12:10");
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			await r.restart();
			expect(r.sent).toHaveLength(2);
			r.phone.answer = "ok";
			r.app.clock.now = utc("2027-01-15", "12:30");
			await vi.advanceTimersByTimeAsync(16 * MINUTE);
			expect(r.sent).toHaveLength(3);
			await vi.advanceTimersByTimeAsync(60 * MINUTE);
			expect(r.sent).toHaveLength(3);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("the mark of a clock that was far ahead", () => {
	test("is written back with the time it is read", async () => {
		const folder = mkdtempSync(join(tmpdir(), "neo-reminders-"));
		cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
		const markFile = join(folder, "reminders.mark");
		writeFileSync(markFile, String(utc("2030-01-01", "00:00")));
		await reminderRig({ markFile });
		expect(Number(readFileSync(markFile, "utf8"))).toBe(
			utc("2027-01-15", "08:00"),
		);
	});
});
