import type { DbDateValue, DbReminderValue } from "@neo/shared";
import {
	createReminders,
	type ReminderMessage,
} from "../src/notes/db-reminders.js";
import { cid, cleanup, type SetupOptions, setup } from "./notes-databases.js";

// A to-do list with due dates and reminders, for the tests of repeats and reminders.

export async function todoList(
	options: SetupOptions & { choice?: boolean } = {},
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

/** A to-do list with a scheduler over it and a phone that records what it gets. */
export async function reminderRig({
	timeZone = "UTC",
	markFile,
	errors,
}: {
	timeZone?: string;
	markFile?: string;
	/** Given: what is reported goes here, instead of failing the test. */
	errors?: string[];
} = {}) {
	const sent: ReminderMessage[] = [];
	const times: number[] = [];
	const added = new Set<() => void>();
	const phone = {
		devices: 1,
		/** A device is added in Settings. */
		add() {
			phone.devices++;
			for (const listener of added) listener();
		},
		on: true,
		answer: "ok" as "ok" | "fail" | "hang",
		/** Only the messages for several to-dos fail. */
		failSeveral: false,
	};
	let make!: () => ReturnType<typeof createReminders>;
	let first: ReturnType<typeof createReminders> | undefined;
	let current: ReturnType<typeof createReminders>;
	const t = await todoList({
		timeZone,
		reminders: (db, clock, events) => {
			make = () => {
				const made = createReminders({
					db,
					clock,
					events,
					timeZone,
					...(markFile ? { markFile } : {}),
					notify: {
						deviceCount: () => phone.devices,
						onDeviceAdded: (listener: () => void) => {
							added.add(listener);
							return () => added.delete(listener);
						},
						eventOn: () => phone.on,
						notesSentSince: (since) => times.filter((at) => at >= since).length,
						send: async (message) => {
							sent.push(message);
							times.push(clock());
							if (phone.answer === "hang") await new Promise(() => {});
							const ok =
								phone.answer === "ok" &&
								!(phone.failSeveral && message.title === "To-dos");
							return {
								idle: false,
								delivered: ok ? 1 : 0,
								failed: ok ? 0 : 1,
								held: 0,
							};
						},
					},
					onError: (what, error) => {
						if (errors) errors.push(`${what}: ${String(error)}`);
						else throw new Error(what, { cause: error });
					},
				});
				cleanup.push(() => made.stop());
				return made;
			};
			first = make();
			current = first;
			// What a restart made is the one the databases tell of changes.
			return new Proxy(first, {
				get: (_, key) => current[key as keyof typeof current],
			});
		},
	});
	await (first as ReturnType<typeof createReminders>).start();
	const ids: Record<string, string> = {};
	const run = () => current.run();
	return {
		...t,
		reminders: t.reminders as ReturnType<typeof createReminders>,
		sent,
		phone,
		ids,
		run,
		async todo(...args: Parameters<typeof t.todo>) {
			const id = await t.todo(...args);
			ids[args[0]] = id;
			return id;
		},
		async runAt(at: number) {
			t.app.clock.now = at;
			await current.run();
		},
		stop: () => current.stop(),
		another: () => make(),
		/** neod is stopped and started again. */
		async restart() {
			current.stop();
			current = make();
			await current.start();
		},
	};
}
