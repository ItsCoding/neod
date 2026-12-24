import type { DbColumn, DbSchema, DbView } from "@neo/shared";
import { describe, expect, it } from "vitest";
import {
	addColumn,
	columnPlace,
	goneMessage,
	hiddenPatch,
	movePatch,
	newOption,
	typeChangeWords,
	widthPatch,
} from "./columns";
import { viewColumns } from "./model";

const column = (id: string, name: string, type = "text"): DbColumn => ({
	id: id.padEnd(12, "a"),
	name,
	type,
});
const A = column("a", "Alpha");
const B = column("b", "Beta");
const C = column("c", "Gamma");
const view: DbView = { id: "viewaaaaaaaa", name: "Table", kind: "table" };
const schema: DbSchema = {
	titleName: "Name",
	columns: [A, B, C],
	views: [view],
	roles: {},
};
let seq = 0;
const newId = () => `n${String(++seq).padStart(11, "0")}`;

const shown = (v: DbView) =>
	viewColumns(schema, v)
		.slice(1)
		.map((c) => c.name);

describe("a new column", () => {
	it("is named after its type, with a number when the name is taken", () => {
		expect(addColumn(schema, "number", newId).name).toBe("Number");
		const taken = { ...schema, columns: [column("t", "Text")] };
		expect(addColumn(taken, "text", newId).name).toBe("Text 2");
	});

	it("has an empty list of choices if it is a choice", () => {
		expect(addColumn(schema, "choice", newId).options).toEqual([]);
		expect(addColumn(schema, "choices", newId).options).toEqual([]);
		expect(addColumn(schema, "text", newId)).not.toHaveProperty("options");
	});
});

describe("moving a column in the view", () => {
	it("swaps it with its neighbour", () => {
		const patch = movePatch(schema, view, B.id, -1);
		expect(shown({ ...view, ...patch })).toEqual(["Beta", "Alpha", "Gamma"]);
	});

	it("steps over hidden columns, which stay where they are", () => {
		const hidden = { ...view, hidden: [B.id] };
		const next = { ...hidden, ...movePatch(schema, hidden, C.id, -1) };
		expect(shown(next)).toEqual(["Gamma", "Alpha"]);
		expect(next.order).toContain(B.id);
	});

	it("does nothing at an end, and never moves the title", () => {
		expect(movePatch(schema, view, A.id, -1)).toBeNull();
		expect(movePatch(schema, view, C.id, 1)).toBeNull();
		expect(movePatch(schema, view, "title", 1)).toBeNull();
	});

	it("says where a column is, counting the title", () => {
		expect(columnPlace(schema, view, B.id)).toEqual({ at: 3, of: 4 });
	});
});

describe("width and hiding", () => {
	it("keeps widths within the limits and beside the others", () => {
		const wide = { ...view, widths: { [A.id]: 100 } };
		expect(widthPatch(wide, B.id, 5)).toEqual({
			widths: { [A.id]: 100, [B.id]: 60 },
		});
		expect(widthPatch(view, B.id, 9000.4)).toEqual({
			widths: { [B.id]: 2000 },
		});
	});

	it("hides and shows, and takes the key away when nothing is hidden", () => {
		expect(hiddenPatch(view, B.id, true)).toEqual({ hidden: [B.id] });
		expect(hiddenPatch({ ...view, hidden: [B.id] }, B.id, false)).toEqual({
			hidden: null,
		});
	});
});

describe("a new choice", () => {
	const option = { id: "optaaaaaaaaa", name: "Idea", colour: "gray" as const };

	it("takes the first colour that is not used", () => {
		expect(newOption([option], " Done ", newId)).toMatchObject({
			name: "Done",
			colour: "red",
		});
	});

	it("is the old one when the name is there already", () => {
		expect(newOption([option], "Idea", newId)).toBe(option);
	});

	it("is nothing without a name", () => {
		expect(newOption([], "  ", newId)).toBeNull();
	});
});

describe("a column that another device took away", () => {
	it("is nothing while the column is there", () => {
		expect(goneMessage(schema, schema, A.id)).toBeNull();
		expect(goneMessage(schema, schema, "title")).toBeNull();
	});

	it("tells a deletion from a change of type", () => {
		const without = { ...schema, columns: [B, C] };
		expect(goneMessage(schema, without, A.id)).toBe(
			"This column was deleted meanwhile.",
		);
		const retyped = {
			...schema,
			columns: [column("z", "Alpha", "number"), B, C],
		};
		expect(goneMessage(schema, retyped, A.id)).toBe(
			"The type of this column was changed meanwhile.",
		);
	});
});

describe("the words before a change of type", () => {
	const lost = [
		{ entryId: "1", title: "Tiles", before: "example.com", after: "" },
		{ entryId: "2", title: "Bed", before: "example.org", after: "" },
	];

	it("names the values that are emptied", () => {
		expect(
			typeChangeWords("Link", "link", "number", {
				lost,
				lostCount: 2,
				filled: 2,
			}),
		).toEqual({
			title: "Change “Link” from Link to Number?",
			subtitle: "2 of 2 values cannot become a number.",
			confirm: "Change and empty 2 values",
			loses: true,
			more: 0,
		});
	});

	it("says when only a part of a value goes, and how many are not listed", () => {
		const words = typeChangeWords("Quote", "file", "text", {
			lost: [{ entryId: "1", title: "Tiles", before: "a.pdf", after: "a.pdf" }],
			lostCount: 120,
			filled: 130,
		});
		expect(words.subtitle).toBe("120 of 130 values would lose something.");
		expect(words.confirm).toBe("Change and lose part of 120 values");
		expect(words.more).toBe(119);
	});

	it("says that nothing is lost", () => {
		expect(
			typeChangeWords("Cost", "number", "text", {
				lost: [],
				lostCount: 0,
				filled: 1,
			}),
		).toMatchObject({
			subtitle: "Nothing is lost: 1 value becomes text.",
			confirm: "Change the type",
			loses: false,
		});
	});
});
