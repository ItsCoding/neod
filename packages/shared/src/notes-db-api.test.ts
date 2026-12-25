import { describe, expect, test } from "vitest";
import { NOTES_DB_TEMPLATES, notesDbTemplate } from "./notes-db-api.js";
import { dbReminderColumn } from "./notes-db-reminder.js";
import { parseDbSchema } from "./notes-db-types.js";

const ids = () => {
	let n = 0;
	return () => `id${String(++n).padStart(10, "0")}`;
};

describe("database templates", () => {
	test.each(NOTES_DB_TEMPLATES.map((t) => t.id))(
		"%s is a schema that passes the checks, a table first unless it is a board",
		(template) => {
			const schema = notesDbTemplate(template, ids());
			expect(parseDbSchema(schema)).toEqual({ ok: true, value: schema });
			expect(schema.views[0]?.kind).toBe(
				template === "board" || template === "todo" ? template : "table",
			);
			for (const role of Object.values(schema.roles))
				expect(schema.columns.map((c) => c.id)).toContain(
					(role as { column: string }).column,
				);
		},
	);

	test("the to-do list opens as a list that leaves nothing out, and All stays a table", () => {
		const { views } = notesDbTemplate("todo", ids());
		expect(views.map((v) => [v.name, v.kind, v.filter, v.sorts])).toEqual([
			["To do", "todo", undefined, undefined],
			["All", "table", undefined, undefined],
		]);
	});

	test("the to-do list comes with a reminder column that has the role", () => {
		const schema = notesDbTemplate("todo", ids());
		expect(schema.columns.map((c) => [c.name, c.type])).toEqual([
			["Done", "checkbox"],
			["Due", "date"],
			["Reminder", "reminder"],
		]);
		expect(dbReminderColumn(schema)?.name).toBe("Reminder");
	});

	test("the board's done role is its Done choice", () => {
		const schema = notesDbTemplate("board", ids());
		const status = schema.columns.find((c) => c.name === "Status");
		const done = status?.options?.find((o) => o.name === "Done");
		expect(schema.roles.done).toEqual({ column: status?.id, option: done?.id });
	});
});
