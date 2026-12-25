// The housekeeping of values whose column neither the columns nor a kept version know: it rather keeps too much.

import { type DbCommand, NOTES_VERSIONS_DEFAULTS } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { cid, MINUTE, nid, setup } from "../../test/notes-databases.js";

const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

async function deleted() {
	const t = await setup();
	const id = await t.make();
	const note = await t.column(id, "text");
	const one = await t.add(id, "One", { values: { [note]: "value" } });
	const two = await t.add(id, "Two", { values: { [note]: "other" } });
	await t.apply(id, { op: "entry.delete", entry: two, at: 0 });
	const done = await t.apply(id, { op: "column.delete", column: note });
	const values = (entryId = one) => t.databases.entry(id, entryId).values;
	/** As neod runs: the housekeeping once an hour. */
	const run = async (hours: number) => {
		for (let i = 0; i < hours; i++) {
			t.app.clock.now += HOUR;
			await t.databases.housekeeping();
		}
	};
	/** No kept version at all, as after the settings' days, without waiting a year. */
	const forgetVersions = () =>
		t.db.$client.exec("delete from note_database_version");
	return { ...t, id, note, one, two, done, values, run, forgetVersions };
}

const WEEK_HOURS = 7 * 24;

describe("values without a column", () => {
	test("stay while a kept version knows the column, also when it was restored and deleted again", async () => {
		const t = await deleted();
		await t.run(3 * WEEK_HOURS);
		expect(t.values()).toEqual({ [t.note]: "value" });
		const [version] = t.databases.history.versions(t.id);
		// (the session of the router ends after some days, so the store is asked directly)
		t.databases.history.restoreVersion(
			{ id: t.id, versionId: version?.id as string, commandId: cid() },
			"",
		);
		t.forgetVersions();
		await t.run(3 * WEEK_HOURS);
		expect(t.values()).toEqual({ [t.note]: "value" });
	});

	test("go only after neod has run for a week without anything knowing the column", async () => {
		const t = await deleted();
		t.forgetVersions();
		const before = await t.dbs.get({ id: t.id });
		await t.run(WEEK_HOURS);
		expect(t.values()).toEqual({ [t.note]: "value" });
		await t.run(1);
		expect(t.values()).toEqual({});
		// also in deleted entries
		expect(t.values(t.two)).toEqual({});
		const after = t.databases.history.deleted({ id: t.id });
		expect(after.entries.map((e) => e.values)).toEqual([{}]);
		const rows = t.db.$client
			.prepare("select rev from note_database")
			.pluck()
			.get() as number;
		expect(rows).toBe(before.rev + 1);
		const size = t.db.$client
			.prepare("select sum(bytes) from note_entry")
			.pluck()
			.get() as number;
		expect(size).toBeLessThan(before.stats.bytes);
		expect(size).toBeLessThan(80);
	});

	test("can be undone within the last hour, also after all kept versions are gone", async () => {
		const t = await deleted();
		t.forgetVersions();
		await t.run(1);
		await t.dbs.change({
			id: t.id,
			commandId: cid(),
			commands: t.done.inverses,
			undo: true,
		});
		expect(t.values()).toEqual({ [t.note]: "value" });
		// the column is known again, so the week starts anew when it goes a second time
		await t.run(1);
		await t.apply(t.id, { op: "column.delete", column: t.note });
		t.forgetVersions();
		await t.run(WEEK_HOURS);
		expect(t.values()).toEqual({ [t.note]: "value" });
	});

	test("do not go because the clock is wrong, forwards or back", async () => {
		const t = await deleted();
		t.forgetVersions();
		await t.run(1);
		for (const jump of [10 * 365 * DAY, -20 * 365 * DAY, 30 * 365 * DAY]) {
			t.app.clock.now += jump;
			await t.databases.housekeeping();
		}
		expect(t.values()).toEqual({ [t.note]: "value" });
	}, 30_000);

	test("count only the time neod saw, across restarts", async () => {
		const t = await deleted();
		t.forgetVersions();
		await t.run(100);
		// switched off for a month
		t.app.clock.now += 30 * DAY;
		const later = t.start();
		await later.databases.housekeeping();
		expect(t.values()).toEqual({ [t.note]: "value" });
		for (let i = 0; i < WEEK_HOURS - 100; i++) {
			t.app.clock.now += HOUR;
			await later.databases.housekeeping();
		}
		expect(later.databases.entry(t.id, t.one).values).toEqual({});
	});

	test("stay with anything a later neod wrote into the columns, views or a kept version", async () => {
		const later: ((schema: Record<string, unknown>) => void)[] = [
			(s) => {
				s.formulas = [];
			},
			(s) => {
				s.columns = [{ id: nid(), name: "n", type: "formula" }];
			},
			(s) => {
				s.columns = [{ id: nid(), name: "n", type: "text", of: "x" }];
			},
			(s) => {
				(s.views as Record<string, unknown>[])[0] = {
					id: nid(),
					name: "v",
					kind: "timeline",
				};
			},
			(s) => {
				(s.views as Record<string, unknown>[])[0] = {
					id: nid(),
					name: "v",
					kind: "table",
					colourBy: "x",
				};
			},
		];
		for (const write of later) {
			const t = await deleted();
			t.forgetVersions();
			const schema = JSON.parse(
				t.db.$client
					.prepare("select schema from note_database")
					.pluck()
					.get() as string,
			);
			write(schema);
			t.db.$client
				.prepare("update note_database set schema = ?, rev = rev + 1")
				.run(JSON.stringify(schema));
			await t.run(WEEK_HOURS + 2);
			expect(t.values(), JSON.stringify(schema)).toEqual({ [t.note]: "value" });
		}
	}, 60_000);

	test("stay when a kept version cannot be read, or the database is in the trash", async () => {
		const t = await deleted();
		t.db.$client.exec("update note_database_version set content = x'00'");
		t.db.$client.exec("update note_database_version set name = 'kept'");
		await t.run(WEEK_HOURS + 2);
		expect(t.values()).toEqual({ [t.note]: "value" });
		t.forgetVersions();
		t.app.store.trash(t.id);
		await t.run(WEEK_HOURS + 2);
		expect(t.values()).toEqual({ [t.note]: "value" });
	}, 30_000);

	test("and keys that are no column id stay", async () => {
		const t = await deleted();
		t.forgetVersions();
		t.db.$client
			.prepare(
				`update note_entry set data = json_set(data, '$."_later"', 1) where id = ?`,
			)
			.run(t.one);
		await t.run(WEEK_HOURS + 2);
		const stored = t.db.$client
			.prepare("select data from note_entry where id = ?")
			.pluck()
			.get(t.one) as string;
		expect(JSON.parse(stored)).toEqual({ _later: 1 });
	}, 30_000);

	test("go in the end by the settings alone, and watchers read anew", async () => {
		const t = await deleted();
		const events: unknown[] = [];
		const watch = t.databases.watch(
			t.id,
			(await t.dbs.get({ id: t.id })).rev,
			(e) => events.push(e),
		);
		const days =
			NOTES_VERSIONS_DEFAULTS.dailyDays +
			7 * NOTES_VERSIONS_DEFAULTS.weeklyWeeks +
			2;
		for (let day = 0; day < days + WEEK_HOURS + 2; day++) {
			t.app.clock.now += DAY;
			await t.databases.housekeeping();
		}
		expect(t.values()).toEqual({});
		expect(events).toEqual([{ reset: true }]);
		watch.stop();
	}, 60_000);

	test("an undo of adding a column keeps what was typed into it", async () => {
		const t = await setup();
		const id = await t.make();
		const def = { id: nid(), name: "n", type: "text" };
		const added = await t.apply(id, { op: "column.add", column: def });
		const one = await t.add(id, "One");
		await t.apply(id, {
			op: "entry.set",
			entry: one,
			column: def.id,
			value: "typed",
		});
		await t.dbs.change({
			id,
			commandId: cid(),
			commands: added.inverses as DbCommand[],
			undo: true,
		});
		for (let i = 0; i < WEEK_HOURS + 2; i++) {
			t.app.clock.now += HOUR;
			await t.databases.housekeeping();
		}
		expect(t.databases.entry(id, one).values).toEqual({ [def.id]: "typed" });
	}, 30_000);
});
