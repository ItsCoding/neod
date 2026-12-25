// The reminder and the repeat of a to-do: in the entry panel and from the cell of the table.
import { type DbSchema, instantOf } from "@neo/shared";
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { mockViewport } from "@/test/media";
import { installEditorDom } from "../editor/test-dom";
import { FakeNotesApi } from "../fake-api";
import { NotesApiContext } from "../queries";
import { DatabasePage } from "./DatabasePage";
import { DB_ID, FakeNotesDbApi, fakeEntry } from "./fake-db-api";
import { forgetAllTyped } from "./kept";

const DONE = "doneaaaaaaaa";
const DUE = "dueaaaaaaaaa";
const PING = "pingaaaaaaaa";
const ZONE = "Europe/Berlin";
const at = (day: string, time: string) => instantOf(day, time, ZONE);
/** Thursday, 7 January 2027, 18:00 where neod is. */
const DUE_AT = at("2027-01-07", "18:00");

const schema: DbSchema = {
	titleName: "Name",
	columns: [
		{ id: DONE, name: "Done", type: "checkbox" },
		{ id: DUE, name: "Due", type: "date" },
		{ id: PING, name: "Reminder", type: "reminder" },
	],
	views: [{ id: "viewaaaaaaaa", name: "All", kind: "table" }],
	roles: {
		done: { column: DONE },
		due: { column: DUE },
		reminder: { column: PING },
	},
};

let api: FakeNotesDbApi;
const stored = () => api.entryList()[0]?.values[PING];

async function mount(
	values: Record<string, unknown> = { [DUE]: { time: true, start: DUE_AT } },
	views: DbSchema["views"] = schema.views,
	other: Partial<DbSchema> = {},
	readOnly = false,
) {
	api = new FakeNotesDbApi({ ...schema, views, ...other }, [
		fakeEntry("Water the plants", values as never, "1"),
	]);
	api.zone = ZONE;
	const notes = new FakeNotesApi();
	notes.db = api;
	render(
		<ToastProvider>
			<NotesApiContext.Provider value={notes}>
				<DatabasePage
					id={DB_ID}
					now={() => at("2027-01-05", "12:00")}
					pages={[]}
					readOnly={readOnly}
				/>
			</NotesApiContext.Provider>
		</ToastProvider>,
	);
	await screen.findByRole("tab", { name: views[0]?.name });
	await screen.findByText("Water the plants");
}
async function openPanel() {
	await userEvent.click(
		screen.getByRole("button", { name: "Open Water the plants" }),
	);
	const panel = await screen.findByRole("dialog", { name: /^Entry in/ });
	await within(panel).findByLabelText("Remind me");
	return panel;
}
const remind = () => screen.getByLabelText<HTMLSelectElement>("Remind me");
const repeat = () => screen.getByLabelText<HTMLSelectElement>("Repeat");
const changes = () => api.called("change").length;
const type = (label: string, text: string) => {
	const field = screen.getByLabelText<HTMLInputElement>(label);
	act(() => field.focus());
	fireEvent.change(field, { target: { value: text } });
	return field;
};
const enter = (field: HTMLElement) =>
	fireEvent.keyDown(field, { key: "Enter" });
const leave = () => act(() => (document.activeElement as HTMLElement).blur());
const text = () => document.body.textContent ?? "";

beforeEach(() => {
	mockViewport(true);
	installEditorDom();
	localStorage.clear();
	forgetAllTyped();
});

describe("the reminder and the repeat in the entry panel", () => {
	it("saves a choice once, and an unchanged one not at all", async () => {
		await mount();
		await openPanel();
		expect(remind().value).toBe("none");
		await userEvent.selectOptions(remind(), "1 hour before");
		await waitFor(() => expect(stored()).toEqual({ remind: { before: 60 } }));
		await userEvent.selectOptions(remind(), "1 hour before");
		expect(changes()).toBe(1);
		await userEvent.selectOptions(remind(), "No reminder");
		await waitFor(() => expect(stored()).toBeUndefined());
	});

	it("takes chosen weekdays, an end and what it counts from, and says the next one", async () => {
		await mount();
		await openPanel();
		await userEvent.selectOptions(repeat(), "Chosen weekdays");
		await waitFor(() =>
			expect(stored()).toEqual({
				repeat: { every: "week", days: [4], from: "due" },
			}),
		);
		const day = (name: string) => screen.getByRole("button", { name });
		// The last one stays.
		await userEvent.click(day("Thu"));
		expect(changes()).toBe(1);
		await userEvent.click(day("Sun"));
		await waitFor(() =>
			expect(stored()).toMatchObject({ repeat: { days: [4, 7] } }),
		);
		expect(day("Sun").getAttribute("aria-pressed")).toBe("true");
		expect(text()).toContain(
			"Ticking it makes the next one: Sun 10 Jan, 18:00.",
		);
		await userEvent.selectOptions(screen.getByLabelText("Ends"), "On a date");
		await waitFor(() =>
			expect(stored()).toMatchObject({ repeat: { until: "2028-01-07" } }),
		);
		const until = type("End date of the repeat", "2027-01-08");
		enter(until);
		await waitFor(() =>
			expect(stored()).toMatchObject({ repeat: { until: "2027-01-08" } }),
		);
		expect(text()).toContain("Ticking it ends the repeat");
		await userEvent.selectOptions(
			screen.getByLabelText("Count from"),
			"The day it was done",
		);
		await waitFor(() =>
			expect(stored()).toMatchObject({ repeat: { from: "done" } }),
		);
		await userEvent.selectOptions(repeat(), "Never");
		await waitFor(() => expect(stored()).toBeUndefined());
	});

	it("says when a date without a time reminds, and that nothing can reach anybody", async () => {
		await mount({
			[DUE]: { time: false, start: "2027-01-07" },
			[PING]: { remind: { before: 0 } },
		});
		api.remindersNow = { dayTime: "08:30", devices: 0, on: false };
		const panel = await openPanel();
		await within(panel).findByText(
			/No time set: neod reminds at 08:30 on that day/,
		);
		expect(text()).toContain("No device gets notifications yet");
		expect(text()).toContain("Reminders are switched off");
		expect(
			within(panel)
				.getAllByRole("link", { name: "Settings › Notifications" })[0]
				?.getAttribute("href"),
		).toBe("/settings/notifications");
	});

	it("closes before its link to Settings is followed, so that nothing lies over them", async () => {
		await mount({
			[DUE]: { time: true, start: DUE_AT },
			[PING]: { remind: { before: 0 } },
		});
		api.remindersNow = { dayTime: "09:00", devices: 0, on: true };
		const panel = await openPanel();
		await userEvent.click(
			await within(panel).findByRole("link", {
				name: "Settings › Notifications",
			}),
		);
		await waitFor(() =>
			expect(screen.queryByRole("dialog", { name: /^Entry in/ })).toBeNull(),
		);
		// Nothing goes back to the row afterwards: on the desktop that would bring the Notes window in front of Settings.
		await new Promise((done) => setTimeout(done, 20));
		expect(document.activeElement?.closest("[data-cell]")).toBeNull();
	});

	it("takes a chosen time on the server's clock", async () => {
		await mount();
		await openPanel();
		await userEvent.selectOptions(remind(), "At a time I choose");
		await waitFor(() => expect(stored()).toEqual({ remind: { at: DUE_AT } }));
		const time = type("Time of the reminder", "08:30");
		enter(time);
		await waitFor(() =>
			expect(stored()).toEqual({ remind: { at: at("2027-01-07", "08:30") } }),
		);
		expect(time.value).toBe("08:30");
		const day = type("Day of the reminder", "2027-01-06");
		leave();
		await waitFor(() =>
			expect(stored()).toEqual({ remind: { at: at("2027-01-06", "08:30") } }),
		);
		expect(day.value).toBe("2027-01-06");
		const before = changes();
		enter(type("Time of the reminder", "08:30"));
		expect(changes()).toBe(before);
	});

	const chosen = { [PING]: { remind: { at: DUE_AT } } };
	const kept = async (value: string, why: RegExp) => {
		const field = screen.getByLabelText<HTMLInputElement>(
			"Time of the reminder",
		);
		await waitFor(() => expect(text()).toMatch(why));
		expect(field.value).toBe(value);
		expect(screen.getByRole("button", { name: "Discard" })).toBeTruthy();
	};

	it("keeps a cleared time with its reason", async () => {
		await mount(chosen);
		await openPanel();
		enter(type("Time of the reminder", ""));
		leave();
		await kept("", /Type a date and a time/);
		expect(changes()).toBe(0);
	});

	it("keeps a time that cannot be saved offline, and says it when the panel closes", async () => {
		await mount(chosen);
		const panel = await openPanel();
		type("Time of the reminder", "07:00");
		act(() => api.online(false));
		leave();
		await kept("07:00", /This cannot be saved now/);
		await userEvent.click(
			within(panel).getByRole("button", { name: "Close", hidden: true }),
		);
		await screen.findByText(/^Not saved: Reminder of Water the plants\./);
		expect(changes()).toBe(0);
	});

	it("keeps a time that neod refuses, with what neod said", async () => {
		await mount(chosen);
		await openPanel();
		api.failNext.set("change", new Error("This entry is full."));
		enter(type("Time of the reminder", "07:00"));
		await kept("07:00", /This entry is full/);
	});

	it("is the same editor from the cell of the table", async () => {
		await mount();
		const cell = document.querySelector(
			`[data-cell="${api.entryList()[0]?.id}:${PING}"]`,
		) as HTMLElement;
		await userEvent.click(cell);
		await screen.findByLabelText("Remind me");
		await userEvent.selectOptions(remind(), "10 minutes before");
		await waitFor(() => expect(stored()).toEqual({ remind: { before: 10 } }));
		await waitFor(() => expect(cell.textContent).toBe("10 minutes before"));
		expect(within(cell).getByRole("img", { name: "Reminder" })).toBeTruthy();
	});
});

describe("the signs of a to-do", () => {
	const values = {
		[DUE]: { time: true, start: DUE_AT },
		[PING]: {
			remind: { before: 60 },
			repeat: { every: "week", days: [4], from: "due" },
		},
	};
	it.each(["todo", "board"])(
		"shows a bell and a repeat on a %s",
		async (kind) => {
			await mount(values, [
				{ id: "viewaaaaaaaa", name: "All", kind, groupBy: DONE },
			]);
			expect(await screen.findByRole("img", { name: "Reminder" })).toBeTruthy();
			expect(screen.getByRole("img", { name: "Repeats Thu" })).toBeTruthy();
			expect(text()).not.toContain("1 hour before");
		},
	);
});

describe("what is said after ticking", () => {
	const next = (day: string) => ({
		entryId: "a",
		next: {
			entryId: "b",
			title: "Water the plants",
			due: { time: true as const, start: at(day, "18:00") },
		},
	});
	const tick = async () => {
		await mount();
		return () =>
			userEvent.click(
				document.querySelector(
					`[data-cell="${api.entryList()[0]?.id}:${DONE}"]`,
				) as HTMLElement,
			);
	};

	it("names the next one, with one Undo", async () => {
		const click = await tick();
		api.repeats = [next("2027-01-14")];
		await click();
		await screen.findByText("Next one: Thu 14 Jan, 18:00");
		await userEvent.click(screen.getByRole("button", { name: "Undo" }));
		await waitFor(() => expect(changes()).toBe(2));
	});

	it.each([
		["until", "That was the last one."],
		[
			"full",
			"No next one: the list is full. Delete entries, then untick this one and tick it again.",
		],
	] as const)("says why there is none (%s)", async (why, words) => {
		const click = await tick();
		api.repeats = [{ entryId: "a", next: null, why }];
		await click();
		await screen.findByText(words);
	});
});

describe("which column neod goes by", () => {
	const { reminder: _, ...roles } = schema.roles;

	it("can be this one, from the panel that says it is not", async () => {
		await mount(undefined, undefined, { roles });
		const panel = await openPanel();
		await userEvent.click(
			within(panel).getByRole("button", {
				name: "Use this column for reminders",
			}),
		);
		await waitFor(() =>
			expect(api.state.schema.roles.reminder).toEqual({ column: PING }),
		);
		expect(text()).not.toContain("reminds and repeats only by the column");
		// The button is gone: the keyboard stands on what comes next.
		expect(document.activeElement).toBe(remind());
	});

	const todo = [{ id: "viewbbbbbbbb", name: "To do", kind: "todo" as const }];

	it("is added from the view of a list that has none, or whose one was deleted", async () => {
		await mount(undefined, todo, {
			columns: schema.columns.filter((c) => c.id !== PING),
		});
		await userEvent.click(
			screen.getByRole("button", { name: "View options: To do" }),
		);
		await userEvent.click(
			await screen.findByRole("button", { name: "Add reminders and repeats" }),
		);
		await waitFor(() => {
			const column = api.state.schema.columns.find(
				(c) => c.type === "reminder",
			);
			expect(column?.name).toBe("Reminder");
			expect(api.state.schema.roles.reminder).toEqual({ column: column?.id });
		});
	});

	it("takes a column that is there already, and offers nothing once chosen", async () => {
		await mount(undefined, todo, { roles });
		await userEvent.click(
			screen.getByRole("button", { name: "View options: To do" }),
		);
		await userEvent.click(
			await screen.findByRole("button", { name: "Add reminders and repeats" }),
		);
		await waitFor(() =>
			expect(api.state.schema.roles.reminder).toEqual({ column: PING }),
		);
		expect(api.state.schema.columns).toHaveLength(3);
		await userEvent.click(
			screen.getByRole("button", { name: "View options: To do" }),
		);
		await screen.findByRole("button", { name: "Rename" });
		expect(
			screen.queryByRole("button", { name: "Add reminders and repeats" }),
		).toBeNull();
	});
});

describe("a time that has passed", () => {
	// Now is Tuesday, 5 January 2027, 12:00.
	const passed = /has passed: nothing is sent/;

	it("is said for today's date without a time, and for a chosen one", async () => {
		await mount({
			[DUE]: { time: false, start: "2027-01-05" },
			[PING]: { remind: { before: 0 } },
		});
		await openPanel();
		await screen.findByText(passed);
		expect(text()).toContain(
			"The time of this reminder (Tue 5 Jan, 09:00) has passed: nothing is sent.",
		);
		await userEvent.selectOptions(remind(), "At a time I choose");
		type("Day of the reminder", "2027-01-04");
		leave();
		await waitFor(() => expect(text()).toContain("(Mon 4 Jan, 09:00) has"));
	});

	it("is not said for one still to come, nor for a time before that is sent at once", async () => {
		await mount({
			[DUE]: { time: true, start: at("2027-01-05", "12:30") },
			[PING]: { remind: { before: 60 } },
		});
		await openPanel();
		expect(text()).not.toMatch(passed);
	});
});

describe("the two fields of a chosen time", () => {
	it("are saved together, when both are left", async () => {
		await mount({ [PING]: { remind: { at: DUE_AT } } });
		await openPanel();
		type("Day of the reminder", "2027-01-09");
		const time = screen.getByLabelText<HTMLInputElement>(
			"Time of the reminder",
		);
		act(() => time.focus());
		expect(changes()).toBe(0);
		fireEvent.change(time, { target: { value: "08:15" } });
		leave();
		await waitFor(() =>
			expect(stored()).toEqual({ remind: { at: at("2027-01-09", "08:15") } }),
		);
		expect(changes()).toBe(1);
	});
});

describe("whether a message can arrive", () => {
	it("is asked again when the window comes back to the front", async () => {
		await mount({
			[DUE]: { time: true, start: DUE_AT },
			[PING]: { remind: { before: 0 } },
		});
		api.remindersNow = { dayTime: "09:00", devices: 0, on: true };
		await openPanel();
		await screen.findByText(/No device gets notifications yet/);
		api.remindersNow = { dayTime: "09:00", devices: 1, on: true };
		act(() => {
			window.dispatchEvent(new Event("focus"));
		});
		await waitFor(() =>
			expect(text()).not.toContain("No device gets notifications yet"),
		);
	});
});

describe("somebody who may only look", () => {
	it("sees the reminder, and nothing to change it with", async () => {
		await mount(
			{ [PING]: { remind: { before: 0 } } },
			[{ id: "viewbbbbbbbb", name: "To do", kind: "todo" }],
			{},
			true,
		);
		await userEvent.click(
			screen.getByRole("button", { name: "Water the plants" }),
		);
		const panel = await screen.findByRole("dialog", { name: /^Entry in/ });
		expect(within(panel).getByText("At the due time")).toBeTruthy();
		expect(within(panel).queryByLabelText("Remind me")).toBeNull();
		expect(
			within(panel).queryByRole("button", {
				name: "Use this column for reminders",
			}),
		).toBeNull();
		expect(api.called("change")).toHaveLength(0);
	});
});
