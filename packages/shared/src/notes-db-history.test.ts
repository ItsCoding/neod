import { describe, expect, it } from "vitest";
import { notesDbSchemaChanges } from "./notes-db-history.js";
import type { DbColumn, DbSchema } from "./notes-db-types.js";

const col = (
	id: string,
	name: string,
	type = "text",
	more: object = {},
): DbColumn => ({ id, name, type, ...more });

const base: DbSchema = {
	titleName: "Name",
	columns: [
		col("cost", "Cost", "number"),
		col("area", "Area"),
		col("state", "Status", "choice", {
			options: [
				{ id: "a", name: "Idea", colour: "gray" },
				{ id: "b", name: "Done", colour: "green" },
			],
		}),
	],
	views: [{ id: "v1", name: "Table", kind: "table" }],
	roles: {},
};
const now = (patch: Partial<DbSchema>): DbSchema => ({ ...base, ...patch });
const said = (patch: Partial<DbSchema>) =>
	notesDbSchemaChanges(base, now(patch));
const columns = (change: (all: DbColumn[]) => DbColumn[]) => ({
	columns: change([...base.columns]),
});

describe("what changed in the columns and views since a kept state", () => {
	it("says nothing when nothing did", () => {
		expect(notesDbSchemaChanges(base, structuredClone(base))).toEqual([]);
	});

	it("names deleted, added and renamed columns", () => {
		expect(said(columns((c) => c.slice(1)))).toEqual([
			"Column “Cost” was deleted",
		]);
		expect(said(columns((c) => [...c, col("q", "Quote", "file")]))).toEqual([
			"Column “Quote” was added",
		]);
		expect(
			said(
				columns((c) =>
					c.map((x) => (x.id === "cost" ? { ...x, name: "€" } : x)),
				),
			),
		).toEqual(["Column “Cost” was renamed to “€”"]);
	});

	it("says the old type after a change of type, and nothing about the views that follow it", () => {
		const before: DbSchema = {
			...base,
			views: [
				{
					id: "v1",
					name: "Table",
					kind: "table",
					widths: { area: 200 },
					sorts: [{ column: "area", dir: "asc" }],
					hidden: ["area"],
				},
			],
			roles: { due: { column: "area" } },
		};
		const after: DbSchema = {
			...before,
			columns: before.columns.map((c) =>
				c.id === "area" ? col("area2", "Area", "choices", { options: [] }) : c,
			),
			views: [
				{
					id: "v1",
					name: "Table",
					kind: "table",
					widths: { area2: 200 },
					sorts: [{ column: "area2", dir: "asc" }],
					hidden: ["area2"],
				},
			],
			roles: { due: { column: "area2" } },
		};
		expect(notesDbSchemaChanges(before, after)).toEqual(["“Area” was text"]);
	});

	it("names what happened to choices", () => {
		const state = base.columns[2] as DbColumn;
		const put = (options: DbColumn["options"]) =>
			said(
				columns((c) =>
					c.map((x) => (x.id === "state" ? { ...state, options } : x)),
				),
			);
		const [a, b] = state.options as [
			NonNullable<DbColumn["options"]>[number],
			NonNullable<DbColumn["options"]>[number],
		];
		expect(put([a, b, { id: "c", name: "Waiting", colour: "blue" }])).toEqual([
			"Choice “Waiting” was added to Status",
		]);
		expect(put([a])).toEqual(["Choice “Done” was removed from Status"]);
		expect(put([{ ...a, name: "New" }, b])).toEqual([
			"Choice “Idea” of Status was renamed to “New”",
		]);
		expect(put([{ ...a, colour: "red" }, b])).toEqual([
			"Colours of the choices of Status changed",
		]);
		expect(put([b, a])).toEqual([
			"Choices of Status were put in another order",
		]);
	});

	it("names added, deleted, renamed and changed views", () => {
		const view = base.views[0] as DbSchema["views"][number];
		const board = { id: "v2", name: "Board", kind: "board" };
		expect(said({ views: [view, board] })).toEqual(["View “Board” was added"]);
		expect(said({ views: [] })).toEqual(["View “Table” was deleted"]);
		expect(said({ views: [{ ...view, name: "All" }] })).toEqual([
			"View “Table” was renamed to “All”",
		]);
		expect(
			said({
				views: [
					{
						...view,
						filter: { match: "all", conditions: [] },
						sorts: [{ column: "cost", dir: "asc" }],
						widths: { cost: 90 },
					},
				],
			}),
		).toEqual(["View “Table”: filter, sorting and column widths changed"]);
		expect(said({ views: [{ ...view, later: 1 } as never] })).toEqual([
			"View “Table”: settings changed",
		]);
		expect(
			notesDbSchemaChanges(
				{ ...base, views: [view, board] },
				{ ...base, views: [board, view] },
			),
		).toEqual(["Views were put in another order"]);
	});

	it("names order of columns, the title's heading and roles", () => {
		expect(said(columns((c) => [c[1], c[0], c[2]] as DbColumn[]))).toEqual([
			"Columns were put in another order",
		]);
		expect(said({ titleName: "Job" })).toEqual([
			"The first column was called “Name”",
		]);
		expect(said({ roles: { due: { column: "cost" } } })).toEqual([
			"Which column is the due date changed",
		]);
	});

	it("keeps working with types and settings of a later neod", () => {
		const later = col("x", "Later", "rating", { stars: 5 });
		const before = { ...base, columns: [later] };
		expect(
			notesDbSchemaChanges(before, {
				...base,
				columns: [{ ...later, stars: 10 }],
			}),
		).toEqual(["Settings of “Later” changed"]);
		expect(
			notesDbSchemaChanges(before, {
				...base,
				columns: [col("y", "Later", "number")],
			}),
		).toEqual(["“Later” was of a type a newer neod has"]);
		expect(said({ later: true } as never)).toEqual(["Other settings changed"]);
	});
});
