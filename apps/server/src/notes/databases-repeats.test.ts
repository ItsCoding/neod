// Repeats: the next to-do is made in the same change that ticks one, however it was ticked.

import { instantOf } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { cid, nid } from "../../test/notes-databases.js";
import { todoList } from "../../test/notes-reminders.js";

// The app's clock: 2027-01-15T08:00:00Z, a Friday.
const weekly = { repeat: { every: "week" as const, from: "due" as const } };
const day = (start: string) => ({ time: false, start });

describe("ticking a repeating to-do", () => {
	test("makes the next one in the same change, beside it", async () => {
		const t = await todoList();
		const link = await t.column(t.id, "link", "Link");
		const first = await t.todo(
			"Water the plants",
			"2027-01-15",
			{ remind: { before: 10 }, ...weekly },
			{ [link]: "example.com" },
		);
		const other = await t.todo("Other", "2027-01-20");
		const answer = await t.tick(first);
		expect(answer.repeated).toEqual([
			{
				entryId: first,
				next: {
					entryId: expect.any(String),
					title: "Water the plants",
					due: day("2027-01-22"),
				},
			},
		]);
		const nextId = answer.repeated?.[0]?.next?.entryId as string;
		expect(answer.entries.map((e) => e.id).sort()).toEqual(
			[first, nextId].sort(),
		);
		const next = await t.read(t.id, nextId);
		expect(next.values).toEqual({
			[t.due]: day("2027-01-22"),
			[t.reminder]: { remind: { before: 10 }, ...weekly },
			[link]: "example.com",
		});
		expect(next.pageId).toBeNull();
		const done = await t.read(t.id, first);
		expect(done.values[t.done]).toBe(true);
		expect(done.values[t.reminder]).toEqual({ remind: { before: 10 } });
		expect((await t.entries()).map((e) => e.id)).toEqual([
			first,
			nextId,
			other,
		]);
		expect(answer.rev).toBe((await t.dbs.get({ id: t.id })).rev);
	});

	test("one undo takes both back, and redo makes the same one", async () => {
		const t = await todoList();
		const first = await t.todo("A", "2027-01-15", weekly);
		const ticked = await t.tick(first);
		const nextId = ticked.repeated?.[0]?.next?.entryId as string;
		const undone = await t.dbs.change({
			id: t.id,
			commandId: cid(),
			commands: ticked.inverses,
			undo: true,
		});
		expect(undone.skipped).toEqual([]);
		expect(undone.repeated).toBeUndefined();
		expect((await t.entries()).map((e) => e.id)).toEqual([first]);
		const back = await t.read(t.id, first);
		expect(back.values[t.done]).toBeUndefined();
		expect(back.values[t.reminder]).toEqual(weekly);
		const redone = await t.dbs.change({
			id: t.id,
			commandId: cid(),
			commands: undone.inverses,
			undo: true,
		});
		expect(redone.skipped).toEqual([]);
		expect((await t.entries()).map((e) => e.id)).toEqual([first, nextId]);
		expect((await t.read(t.id, first)).values[t.reminder]).toBeUndefined();
	});

	test("unticking and ticking again makes no second one", async () => {
		const t = await todoList();
		const first = await t.todo("A", "2027-01-15", weekly);
		await t.tick(first);
		await t.tick(first, false);
		expect(await t.entries()).toHaveLength(2);
		const again = await t.tick(first);
		expect(again.repeated).toBeUndefined();
		expect(await t.entries()).toHaveLength(2);
	});

	test("two devices that tick at once make one, and a request sent again too", async () => {
		const t = await todoList();
		const first = await t.todo("A", "2027-01-15", weekly);
		const commandId = cid();
		const [a, b] = await Promise.all([
			t.tick(first, true, commandId),
			t.tick(first),
		]);
		const again = await t.tick(first, true, commandId);
		expect(again.repeated).toEqual(a.repeated);
		expect(b.repeated).toBeUndefined();
		expect(await t.entries()).toHaveLength(2);
	});

	test("finds the one that is there when the rule is put back", async () => {
		const t = await todoList();
		const first = await t.todo("A", "2027-01-15", weekly);
		const nextId = (await t.tick(first)).repeated?.[0]?.next?.entryId as string;
		await t.tick(first, false);
		const set = () =>
			t.apply(t.id, {
				op: "entry.set",
				entry: first,
				column: t.reminder,
				value: weekly,
			});
		await set();
		const again = await t.tick(first);
		expect(again.repeated?.[0]?.next?.entryId).toBe(nextId);
		expect(await t.entries()).toHaveLength(2);
		// the next one was deleted: ticking makes a new one
		await t.apply(t.id, { op: "entry.delete", entry: nextId, at: 0 });
		await t.tick(first, false);
		await set();
		const third = await t.tick(first);
		expect(third.repeated?.[0]?.next?.entryId).not.toBe(nextId);
		expect(await t.entries()).toHaveLength(2);
	});

	test("by a cell, a board and several at once", async () => {
		const t = await todoList({ choice: true });
		const [idea, planned] = (
			(await t.schemaOf(t.id)).columns.find((c) => c.id === t.done)?.options ??
			[]
		).map((o) => o.id) as [string, string];
		const first = await t.todo("A", "2027-01-15", weekly, {
			[t.done]: planned,
		});
		const second = await t.todo("B", "2027-01-16", weekly);
		const answer = await t.apply(
			t.id,
			{ op: "entry.set", entry: first, column: t.done, value: t.option },
			{ op: "entry.set", entry: second, column: t.done, value: idea },
			{ op: "entry.set", entry: second, column: t.done, value: t.option },
		);
		expect(answer.repeated?.map((r) => r.entryId)).toEqual([first, second]);
		const next = await t.read(
			t.id,
			answer.repeated?.[0]?.next?.entryId as string,
		);
		// the choice it had before
		expect(next.values[t.done]).toBe(planned);
		expect(
			(await t.read(t.id, answer.repeated?.[1]?.next?.entryId as string))
				.values,
		).not.toHaveProperty(t.done);
		await t.dbs.change({
			id: t.id,
			commandId: cid(),
			commands: answer.inverses,
			undo: true,
		});
		expect(await t.entries()).toHaveLength(2);
	});

	test("counts from the day in the server's zone, over the clock change", async () => {
		const zone = "Europe/Berlin";
		const t = await todoList({ timeZone: zone });
		const first = await t.todo(
			"A",
			{ time: true, start: instantOf("2027-03-27", "18:00", zone) },
			{ repeat: { every: "day", from: "done" } },
		);
		t.app.clock.now = instantOf("2027-03-27", "19:00", zone);
		const answer = t.databases.tick(
			{ id: t.id, entryId: first, done: true, commandId: cid() },
			"Phone",
		);
		expect(answer.repeated?.[0]?.next?.due).toEqual({
			time: true,
			start: instantOf("2027-03-28", "18:00", zone),
		});
	});

	test("says when that was the last one", async () => {
		const t = await todoList();
		const rule = {
			repeat: { ...weekly.repeat, until: "2027-01-20" },
			remind: { before: 0 as const },
		};
		const first = await t.todo("A", "2027-01-15", rule);
		const answer = await t.tick(first);
		expect(answer.repeated).toEqual([
			{ entryId: first, next: null, why: "until" },
		]);
		expect(await t.entries()).toHaveLength(1);
		expect((await t.read(t.id, first)).values[t.reminder]).toEqual(rule);
	});

	test("keeps the rule when the database is full", async () => {
		const t = await todoList();
		const first = await t.todo("A", "2027-01-15", weekly);
		const more = Array.from({ length: 999 }, () => ({
			op: "entry.add" as const,
			entry: {
				id: nid(),
				title: "x",
				values: {},
				sort: "n1",
				createdAt: 0,
				deletedAt: null,
				pageId: null,
			},
		}));
		for (let i = 0; i < 10; i++)
			await t.apply(
				t.id,
				...more.map((c) => ({ ...c, entry: { ...c.entry, id: nid() } })),
			);
		await t.apply(
			t.id,
			...more
				.slice(0, 9)
				.map((c) => ({ ...c, entry: { ...c.entry, id: nid() } })),
		);
		const answer = await t.tick(first);
		expect(answer.repeated).toEqual([
			{ entryId: first, next: null, why: "full" },
		]);
		const done = await t.read(t.id, first);
		expect(done.values[t.done]).toBe(true);
		expect(done.values[t.reminder]).toEqual(weekly);
	});

	test("without a due date, or by a change of the column's type, makes none and keeps the rule", async () => {
		const t = await todoList({ choice: true });
		const none = await t.todo("No date", undefined, weekly);
		const answer = await t.tick(none);
		expect(answer.repeated).toBeUndefined();
		const first = await t.todo("A", "2027-01-15", weekly);
		const column = (await t.schemaOf(t.id)).columns.find(
			(c) => c.id === t.done,
		);
		await t.apply(t.id, {
			op: "column.changeType",
			column: t.done,
			to: { ...column, id: nid(), type: "choices" } as never,
		});
		await t.apply(t.id, {
			op: "role.set",
			role: "done",
			value: null,
		});
		expect(await t.entries()).toHaveLength(2);
		expect((await t.read(t.id, first)).values[t.reminder]).toEqual(weekly);
	});
});
