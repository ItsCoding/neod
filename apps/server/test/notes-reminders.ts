import type { DbDateValue, DbReminderValue } from "@neo/shared";
import { cid, setup } from "./notes-databases.js";

// A to-do list with due dates and reminders, for the tests of repeats and reminders.

export async function todoList(
	options: { timeZone?: string; choice?: boolean } = {},
) {
	const t = await setup(options);
	const id = await t.make(options.choice ? "board" : "todo");
	const schema = await t.schemaOf(id);
	const done = schema.roles.done?.column as string;
	const option = schema.roles.done?.option;
	const due = schema.roles.due?.column as string;
	const reminder = await t.column(id, "reminder", "Reminder");
	await t.apply(id, {
		op: "role.set",
		role: "reminder",
		value: { column: reminder },
	});
	/** A new entry that is due, with a reminder or a repeat. */
	const todo = (
		title: string,
		date?: DbDateValue | string,
		value?: DbReminderValue,
		values: Record<string, unknown> = {},
	) =>
		t.add(id, title, {
			values: {
				...(date
					? {
							[due]:
								typeof date === "string" ? { time: false, start: date } : date,
						}
					: {}),
				...(value ? { [reminder]: value } : {}),
				...values,
			} as never,
		});
	const tick = (entryId: string, on = true, commandId = cid()) =>
		t.dbs.tick({ id, entryId, done: on, commandId });
	/** The entries that are not deleted, by their own order. */
	const entries = async () =>
		(await t.list(id, { view: (await t.schemaOf(id)).views.at(-1)?.id }))
			.entries;
	return {
		...t,
		id,
		done,
		option,
		due,
		reminder,
		todo,
		tick,
		entries,
	};
}
