import { describe, expect, it } from "vitest";
import { applyCommand, dbState } from "./notes-db-apply.js";
import type { DbEntry, DbSchema } from "./notes-db-types.js";

const THING = "c00000000001";
const schema: DbSchema = {
	titleName: "Name",
	columns: [{ id: THING, name: "Machine", type: "thing" }],
	views: [],
	roles: {},
};
const machine = { kind: "machine", id: "build-vm", name: "build-vm" };
const entry: DbEntry = {
	id: "e00000000001",
	title: "Builds",
	values: { [THING]: machine },
	sort: "a1",
	createdAt: 0,
	deletedAt: null,
	pageId: null,
};

describe("edges of apply", () => {
	it("stores a title without the spaces around it, so that an undo is exact", () => {
		const added = applyCommand(dbState(schema, []), {
			op: "entry.add",
			entry: { ...entry, title: "  Roof  " },
		});
		expect(added.ok && added.state.entries.get(entry.id)?.title).toBe("Roof");
	});

	it("puts back a thing the column has stopped taking", () => {
		const narrowed = applyCommand(dbState(schema, [entry]), {
			op: "column.change",
			column: THING,
			def: { id: THING, name: "Machine", type: "thing", kinds: ["stack"] },
		});
		if (!narrowed.ok) throw new Error(narrowed.message);
		const emptied = applyCommand(narrowed.state, {
			op: "entry.set",
			entry: entry.id,
			column: THING,
			value: null,
		});
		if (!emptied.ok) throw new Error(emptied.message);
		const back = applyCommand(emptied.state, emptied.inverse);
		expect(back.ok && back.state.entries.get(entry.id)?.values[THING]).toEqual(
			machine,
		);
	});
});
