// Kept versions of a database's columns and views, through the router: when one is kept, names, restore and its undo,
// thinning.

import {
	type DbCommand,
	type DbSchema,
	NOTES_VERSIONS_DEFAULTS,
} from "@neo/shared";
import { describe, expect, test } from "vitest";
import { cid, MINUTE, nid, setup } from "../../test/notes-databases.js";

const DAY = 24 * 60 * MINUTE;
const INTERVAL = NOTES_VERSIONS_DEFAULTS.everyMinutes * MINUTE;

type Setup = Awaited<ReturnType<typeof setup>>;
const list = (t: Setup, id: string) => t.dbs.history.versions({ id });
const columnsOf = async (t: Setup, id: string, versionId: string) =>
	(
		(await t.dbs.history.versionContent({ id, versionId })).schema as DbSchema
	).columns.map((c) => c.id);
/** Makes keeping a version fail, as a damaged or full database file would. */
const breakKeeping = (t: Setup) =>
	t.db.$client.exec(
		"create trigger no_versions before insert on note_database_version begin select raise(abort, 'no room'); end",
	);

describe("kept columns and views", () => {
	test("are kept as they were before a column is deleted, however soon after the last copy", async () => {
		const t = await setup();
		const id = await t.make();
		const note = await t.column(id, "text");
		t.app.clock.now += MINUTE;
		await t.apply(id, { op: "column.delete", column: note });
		const [version] = await list(t, id);
		expect(version).toMatchObject({ reason: "deletion", name: null });
		expect(await columnsOf(t, id, version?.id as string)).toEqual([note]);
	});

	test("are kept before a change of type, and before its undo", async () => {
		const t = await setup();
		const id = await t.make();
		const note = await t.column(id, "text");
		await t.add(id, "One", { values: { [note]: "12" } });
		const plan = await t.dbs.planType({
			id,
			columnId: note,
			to: { type: "number" },
		});
		const done = await t.apply(id, {
			op: "column.changeType",
			column: note,
			to: plan.to,
		});
		let [newest] = await list(t, id);
		expect(newest).toMatchObject({ reason: "deletion" });
		expect(await columnsOf(t, id, newest?.id as string)).toEqual([note]);
		await t.dbs.change({
			id,
			commandId: cid(),
			commands: done.inverses,
			undo: true,
		});
		[newest] = await list(t, id);
		expect(await columnsOf(t, id, newest?.id as string)).toEqual([plan.to.id]);
	});

	test("that cannot be kept stop a deletion and a change of type, and nothing else", async () => {
		const t = await setup();
		const id = await t.make();
		const note = await t.column(id, "text");
		const one = await t.add(id, "One", { values: { [note]: "12" } });
		const plan = await t.dbs.planType({
			id,
			columnId: note,
			to: { type: "number" },
		});
		breakKeeping(t);
		t.app.clock.now += DAY;
		const before = await t.dbs.get({ id });
		await expect(
			t.apply(id, { op: "column.delete", column: note }),
		).rejects.toThrow(/copy of the columns/);
		await expect(
			t.apply(
				id,
				{ op: "entry.set", entry: one, column: "title", value: "Changed" },
				{ op: "column.changeType", column: note, to: plan.to },
			),
		).rejects.toThrow(/copy of the columns/);
		expect(await t.dbs.get({ id })).toEqual(before);
		expect((await t.read(id, one)).title).toBe("One");
		// the interval is over, so a copy would be taken: its failure does not stop these
		await t.column(id, "text", "second");
		await t.apply(id, {
			op: "column.rename",
			column: note,
			name: "renamed",
		});
		expect((await t.dbs.get({ id })).schema).toMatchObject({
			columns: [{ name: "renamed" }, { name: "second" }],
		});
	});

	test("are kept before a choice, a view or a filter goes, so that it can be brought back", async () => {
		const t = await setup();
		const id = await t.make();
		const note = await t.column(id, "choice");
		const red = { id: nid(), name: "Red", colour: "red" as const };
		const blue = { id: nid(), name: "Blue", colour: "blue" as const };
		const view = {
			id: nid(),
			name: "Mine",
			kind: "table",
			filter: {
				match: "all" as const,
				conditions: [{ column: note, op: "is" as const, value: red.id }],
			},
		};
		await t.apply(
			id,
			{ op: "option.add", column: note, option: red },
			{ op: "option.add", column: note, option: blue },
			{ op: "view.add", view },
		);
		const { columns } = await t.schemaOf(id);
		const def = columns[0] as DbSchema["columns"][number];
		const losses: DbCommand[] = [
			{ op: "option.delete", column: note, option: red.id },
			{ op: "column.change", column: note, def: { ...def, options: [] } },
			{ op: "view.change", view: view.id, patch: { filter: null } },
			{ op: "view.delete", view: view.id },
		];
		for (const command of losses) {
			t.app.clock.now += MINUTE;
			const before = await t.schemaOf(id);
			await t.apply(id, command);
			const [newest] = await list(t, id);
			expect(newest, command.op).toMatchObject({ reason: "deletion" });
			expect(
				(
					await t.dbs.history.versionContent({
						id,
						versionId: newest?.id as string,
					})
				).schema,
				command.op,
			).toEqual(before);
			// put back for the next one
			await t.dbs.history.restoreVersion({
				id,
				versionId: newest?.id as string,
				commandId: cid(),
			});
		}
		// typing a filter or a name keeps none of its own
		const { length } = await list(t, id);
		for (const value of ["b", "bl", "blu"]) {
			t.app.clock.now += 1000;
			await t.apply(id, {
				op: "view.change",
				view: view.id,
				patch: {
					filter: {
						match: "all",
						conditions: [{ column: "title", op: "contains", value }],
					},
				},
			});
		}
		t.app.clock.now += 1000;
		await t.apply(id, {
			op: "option.change",
			column: note,
			option: { ...blue, name: "Navy" },
		});
		expect(await list(t, id)).toHaveLength(length);
	});

	test("that cannot be kept stop the deletion of a choice, a view and a filter", async () => {
		const t = await setup();
		const id = await t.make();
		const note = await t.column(id, "choice");
		const option = { id: nid(), name: "Red", colour: "red" as const };
		const view = {
			id: nid(),
			name: "Mine",
			kind: "table",
			filter: {
				match: "all" as const,
				conditions: [{ column: note, op: "is" as const, value: option.id }],
			},
		};
		await t.apply(
			id,
			{ op: "option.add", column: note, option },
			{ op: "view.add", view },
		);
		breakKeeping(t);
		t.app.clock.now += DAY;
		const before = await t.dbs.get({ id });
		for (const command of [
			{ op: "option.delete", column: note, option: option.id },
			{ op: "view.delete", view: view.id },
			{ op: "view.change", view: view.id, patch: { filter: null } },
		] as DbCommand[])
			await expect(t.apply(id, command), command.op).rejects.toThrow(
				/copy of the columns/,
			);
		expect(await t.dbs.get({ id })).toEqual(before);
	});

	test("an undo says how many values it put away, and the version kept first brings them back", async () => {
		const t = await setup();
		const id = await t.make();
		const undo = (commands: DbCommand[]) =>
			t.dbs.change({ id, commandId: cid(), commands, undo: true });
		const back = async () => {
			const [newest] = await list(t, id);
			expect(newest).toMatchObject({ reason: "deletion" });
			await t.dbs.history.restoreVersion({
				id,
				versionId: newest?.id as string,
				commandId: cid(),
			});
		};

		// a column that was added, and typed into since
		const def = { id: nid(), name: "New", type: "text" };
		const added = await t.apply(id, { op: "column.add", column: def });
		const one = await t.add(id, "One", { values: { [def.id]: "typed" } });
		const two = await t.add(id, "Two", { values: { [def.id]: "too" } });
		await t.add(id, "Three");
		await t.apply(id, { op: "entry.delete", entry: two, at: 0 });
		t.app.clock.now += MINUTE;
		const undone = await undo(added.inverses);
		// a deleted entry is not on the screen
		expect(undone.hidden).toBe(1);
		await back();
		expect((await t.read(id, one)).values).toEqual({ [def.id]: "typed" });

		// a change of type: what still says the same is not put away
		const plan = await t.dbs.planType({
			id,
			columnId: def.id,
			to: { type: "choice" },
		});
		const changed = await t.apply(id, {
			op: "column.changeType",
			column: def.id,
			to: plan.to,
		});
		expect(changed.hidden).toBeUndefined();
		const plain = await undo(changed.inverses);
		expect(plain.hidden).toBeUndefined();
		const redone = await undo(plain.inverses);
		expect(redone.hidden).toBeUndefined();
		const other = plan.to.options?.find((o) => o.name === "too")?.id as string;
		await t.apply(id, {
			op: "entry.set",
			entry: one,
			column: plan.to.id,
			value: other,
		});
		t.app.clock.now += MINUTE;
		expect((await undo(redone.inverses)).hidden).toBe(1);
		await back();
		expect((await t.read(id, one)).values[plan.to.id]).toBe(other);

		// a choice that was added, and picked since
		const green = { id: nid(), name: "Green", colour: "green" as const };
		const option = await t.apply(id, {
			op: "option.add",
			column: plan.to.id,
			option: green,
		});
		await t.apply(id, {
			op: "entry.set",
			entry: one,
			column: plan.to.id,
			value: green.id,
		});
		t.app.clock.now += MINUTE;
		expect((await undo(option.inverses)).hidden).toBe(1);
		await back();
		expect((await t.schemaOf(id)).columns[0]?.options).toContainEqual(green);

		// deleting on purpose is asked about before, and says nothing
		const deleted = await t.apply(id, {
			op: "column.delete",
			column: plan.to.id,
		});
		expect(deleted.hidden).toBeUndefined();
	});

	test("restoring a version says how many values it put away", async () => {
		const t = await setup();
		const id = await t.make();
		await t.column(id, "text", "a");
		const before = await t.dbs.history.keepVersion({ id, name: "Before" });
		const b = await t.column(id, "text", "b");
		await t.add(id, "One", { values: { [b]: "x" } });
		const restored = await t.dbs.history.restoreVersion({
			id,
			versionId: before.id,
			commandId: cid(),
		});
		expect(restored.hidden).toBe(1);
	});

	test("are kept at most once per interval for other changes, also after a restart", async () => {
		const t = await setup();
		const id = await t.make();
		await t.column(id, "text", "a");
		t.app.clock.now += MINUTE;
		await t.column(id, "text", "b");
		expect(await list(t, id)).toHaveLength(1);
		await t.start().dbs.change({
			id,
			commandId: cid(),
			commands: [
				{ op: "column.add", column: { id: nid(), name: "r", type: "text" } },
			],
		});
		expect(await list(t, id)).toHaveLength(1);
		t.app.clock.now += INTERVAL;
		await t.column(id, "text", "c");
		expect(await list(t, id)).toHaveLength(2);
		// a clock that was set back does not stop them
		t.app.clock.now -= 2 * DAY;
		await t.column(id, "text", "d");
		expect(await list(t, id)).toHaveLength(3);
		// values and entries keep none
		t.app.clock.now += 3 * DAY;
		await t.add(id, "One");
		expect(await list(t, id)).toHaveLength(3);
	});

	test("can be named, also the columns as they are now", async () => {
		const t = await setup();
		const id = await t.make();
		await t.column(id, "text", "a");
		const named = await t.dbs.history.keepVersion({ id, name: "Start" });
		expect(named).toMatchObject({ name: "Start", reason: "edit" });
		expect(await columnsOf(t, id, named.id)).toHaveLength(1);
		const [first] = (await list(t, id)).filter((v) => v.id !== named.id);
		expect(
			await t.dbs.history.keepVersion({
				id,
				versionId: first?.id as string,
				name: "Empty",
			}),
		).toMatchObject({ name: "Empty" });
		expect(
			await t.dbs.history.keepVersion({ id, versionId: named.id, name: null }),
		).toMatchObject({ name: null });
		await expect(
			t.dbs.history.keepVersion({ id, versionId: nid(), name: "x" }),
		).rejects.toThrow(/No such version/);
		// a version of another database is not this one's
		const other = await t.make();
		await expect(
			t.dbs.history.versionContent({ id: other, versionId: named.id }),
		).rejects.toThrow(/No such version/);
		expect(t.audits().filter((a) => a.includes("version"))).toEqual([
			"notes.db.version.keep",
			"notes.db.version.keep",
			"notes.db.version.unname",
		]);
		expect(
			JSON.stringify(t.db.$client.prepare("select * from audit").all()),
		).not.toContain("Start");
	});

	test("are restored as one change that can be undone, by the id of a version", async () => {
		const t = await setup();
		const id = await t.make();
		const note = await t.column(id, "text");
		const one = await t.add(id, "One", { values: { [note]: "keep me" } });
		t.app.clock.now += MINUTE;
		await t.apply(id, { op: "column.delete", column: note });
		const [version] = await list(t, id);
		const request = {
			id,
			versionId: version?.id as string,
			commandId: cid(),
		};
		const restored = await t.dbs.history.restoreVersion(request);
		expect((await t.schemaOf(id)).columns.map((c) => c.id)).toEqual([note]);
		expect((await t.read(id, one)).values).toEqual({ [note]: "keep me" });
		// the columns are not sent back and forth
		expect(restored.inverses).toEqual([]);
		expect(await columnsOf(t, id, restored.keptId)).toEqual([]);
		expect((await list(t, id))[0]).toMatchObject({
			id: restored.keptId,
			reason: "restore",
		});
		expect(await t.dbs.history.restoreVersion(request)).toEqual(restored);
		expect(t.audits().at(-1)).toBe("notes.db.version.restore");
		// undo
		await t.dbs.history.restoreVersion({
			id,
			versionId: restored.keptId,
			commandId: cid(),
			expect: restored.schemaHash,
		});
		expect((await t.schemaOf(id)).columns).toEqual([]);
		expect((await t.read(id, one)).values).toEqual({ [note]: "keep me" });
	});

	test("an undo of a restore leaves columns that another device changed since", async () => {
		const t = await setup();
		const id = await t.make();
		const note = await t.column(id, "text");
		await t.apply(id, { op: "column.delete", column: note });
		const [version] = await list(t, id);
		const restored = await t.dbs.history.restoreVersion({
			id,
			versionId: version?.id as string,
			commandId: cid(),
		});
		await t.column(id, "number");
		await expect(
			t.dbs.history.restoreVersion({
				id,
				versionId: restored.keptId,
				commandId: cid(),
				expect: restored.schemaHash,
			}),
		).rejects.toThrow(/meanwhile/);
		expect((await t.schemaOf(id)).columns).toHaveLength(2);
	});

	test("are not restored or named without a safety copy, nor in the trash", async () => {
		const t = await setup();
		const id = await t.make();
		const note = await t.column(id, "text");
		await t.apply(id, { op: "column.delete", column: note });
		const [version] = await list(t, id);
		const restore = () =>
			t.dbs.history.restoreVersion({
				id,
				versionId: version?.id as string,
				commandId: cid(),
			});
		breakKeeping(t);
		await expect(restore()).rejects.toThrow(/copy of the columns/);
		expect((await t.schemaOf(id)).columns).toEqual([]);
		t.db.$client.exec("drop trigger no_versions");
		t.db.$client
			.prepare("update note_database_version set content = x'00' where id = ?")
			.run(version?.id);
		await expect(restore()).rejects.toThrow(/damaged/);
		await t.notes.trash({ id });
		await expect(restore()).rejects.toThrow(/trash/);
		await expect(t.dbs.history.keepVersion({ id, name: "x" })).rejects.toThrow(
			/trash/,
		);
		expect((await list(t, id)).length).toBeGreaterThan(0);
	});

	test("are thinned by the settings of page versions; named ones and copies before a loss stay", async () => {
		const t = await setup();
		const id = await t.make();
		await t.column(id, "text", "a");
		const named = await t.dbs.history.keepVersion({ id, name: "Named" });
		const doomed = await t.column(id, "text", "doomed");
		await t.apply(id, { op: "column.delete", column: doomed });
		const [deletion] = await list(t, id);
		// more copies on the same day, after the deletion
		for (const name of ["b", "c", "d"]) {
			t.app.clock.now += 2 * INTERVAL;
			await t.column(id, "text", name);
		}
		const before = (await list(t, id)).map((v) => v.id);
		for (let day = 0; day < 4; day++) {
			t.app.clock.now += DAY;
			await t.databases.housekeeping();
		}
		const after = (await list(t, id)).map((v) => v.id);
		expect(after.length).toBeLessThan(before.length);
		expect(after).toContain(named.id);
		expect(after).toContain(deletion?.id);
		t.app.clock.now += 3 * 365 * DAY;
		for (let day = 0; day < 1200; day++) await t.databases.housekeeping();
		// (the session of the router ended long ago)
		expect(t.databases.history.versions(id).map((v) => v.id)).toEqual([
			named.id,
		]);
	}, 60_000);

	test("one kept while the clock was far in the past does not stop the thinning for years", async () => {
		const t = await setup();
		const id = await t.make();
		const now = t.app.clock.now;
		// a device without a battery for its clock thins before it has asked for the time
		t.app.clock.now = 1000;
		await t.databases.housekeeping();
		t.app.clock.now = now;
		const column = (name: string) =>
			t.databases.apply(
				{
					id,
					commandId: cid(),
					commands: [
						{ op: "column.add", column: { id: nid(), name, type: "text" } },
					],
				},
				"dev",
			);
		for (let i = 0; i < 6; i++) {
			column(`c${i}`);
			t.app.clock.now += 2 * INTERVAL;
		}
		const before = t.databases.history.versions(id).length;
		for (let day = 0; day < 4; day++) {
			t.app.clock.now += DAY;
			await t.databases.housekeeping();
		}
		// one of that day is left of the six
		expect(t.databases.history.versions(id).length).toBeLessThan(before - 3);
	});

	test("a clock that jumped far ahead does not thin them all at once", async () => {
		const t = await setup();
		const id = await t.make();
		const note = await t.column(id, "text");
		await t.apply(id, { op: "column.delete", column: note });
		await t.databases.housekeeping();
		const before = t.databases.history.versions(id);
		t.app.clock.now += 5 * 365 * DAY;
		await t.databases.housekeeping();
		expect(t.databases.history.versions(id)).toEqual(before);
	});

	test("are thinned again after a run with a clock far in the past", async () => {
		const t = await setup();
		const id = await t.make();
		await t.column(id, "text", "a");
		for (const name of ["b", "c"]) {
			t.app.clock.now += 2 * INTERVAL;
			await t.column(id, "text", name);
		}
		const old = t.databases.history.versions(id).map((v) => v.id);
		expect(old.length).toBeGreaterThan(1);
		const real = t.app.clock.now;
		t.app.clock.now = 1000;
		await t.databases.housekeeping();
		expect(t.databases.history.versions(id).map((v) => v.id)).toEqual(old);
		t.app.clock.now = real + 3 * 365 * DAY;
		for (let day = 0; day < 1200; day++) await t.databases.housekeeping();
		expect(t.databases.history.versions(id)).toEqual([]);
	}, 60_000);

	test("go with their database", async () => {
		const t = await setup();
		const id = await t.make();
		await t.column(id, "text");
		await t.notes.trash({ id });
		await t.notes.deleteForever({ id });
		expect(t.count("note_database_version")).toBe(0);
	});
});
