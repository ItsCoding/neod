import { type DbSchema, NOTES_DB_LIMITS } from "@neo/shared";
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { mockViewport } from "@/test/media";
import { FakeNotesApi } from "../../fake-api";
import { NotesApiContext } from "../../queries";
import { DatabasePage } from "../DatabasePage";
import { DB_ID, FakeNotesDbApi, fakeEntry } from "../fake-db-api";
import { LINGER_MS } from "../store";

const DONE = "doneaaaaaaaa";
const DUE = "dueaaaaaaaaa";
const NOTE = "textaaaaaaaa";
const VIEW = "viewaaaaaaaa";
/** A Friday. */
const NOW = "2027-01-15T08:00:00Z";

const schema: DbSchema = {
	titleName: "Name",
	columns: [
		{ id: DONE, name: "Done", type: "checkbox" },
		{ id: DUE, name: "Due", type: "date" },
		{ id: NOTE, name: "Note", type: "text" },
	],
	views: [{ id: VIEW, name: "To do", kind: "todo" }],
	roles: { done: { column: DONE }, due: { column: DUE } },
};
const day = (start: string) => ({ time: false as const, start });

const seed = () => [
	fakeEntry("Pay the bill", { [DUE]: day("2027-01-12") }, "1"),
	fakeEntry(
		"Put out the bin",
		{ [DUE]: day("2027-01-15"), [NOTE]: "blue" },
		"2",
	),
	fakeEntry("Book the car", {}, "3"),
	fakeEntry("Defrost", { [DONE]: true }, "4"),
];

let api: FakeNotesDbApi;

async function mount(
	options: {
		schema?: DbSchema;
		entries?: ReturnType<typeof seed>;
		readOnly?: boolean;
		zone?: string;
		/** How far the server's clock is ahead. */
		ahead?: number;
	} = {},
) {
	api = new FakeNotesDbApi(options.schema ?? schema, options.entries ?? seed());
	if (options.zone) api.zone = options.zone;
	api.ahead = options.ahead ?? 0;
	const notes = new FakeNotesApi();
	notes.db = api;
	const view = render(
		<ToastProvider>
			<NotesApiContext.Provider value={notes}>
				<DatabasePage
					id={DB_ID}
					pages={[]}
					readOnly={options.readOnly ?? false}
				/>
			</NotesApiContext.Provider>
		</ToastProvider>,
	);
	await screen.findByRole("tab", { name: "To do" });
	return view;
}

const group = (name: RegExp) => screen.getByRole("region", { name });
const titles = (name: RegExp) =>
	[...group(name).querySelectorAll(".db-ttitle")].map((e) => e.textContent);
const box = (title: string) =>
	screen.getByRole("checkbox", { name: `Done: ${title}` }) as HTMLInputElement;
const main = (title: string) => screen.getByRole("button", { name: title });
const line = () =>
	screen.getByRole("textbox", { name: "Add a to-do" }) as HTMLInputElement;
const entry = (title: string) => api.entryList().find((e) => e.title === title);
const value = (title: string, column: string) => entry(title)?.values[column];

beforeEach(() => {
	mockViewport(true);
	vi.useFakeTimers({ shouldAdvanceTime: true });
	vi.setSystemTime(new Date(NOW));
});
afterEach(() => {
	vi.useRealTimers();
});
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

describe("a to-do list", () => {
	it("shows the groups that hold something, as headings, with counts, and Done folded", async () => {
		const { container } = await mount();
		await screen.findByRole("region", { name: /^Overdue 1/ });
		expect(
			screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent),
		).toEqual(["Overdue 1", "Today 1", "No date 1", "Done 1"]);
		expect(
			screen.queryByRole("checkbox", { name: "Done: Defrost" }),
		).toBeNull();
		expect(api.called<{ closed?: string[] }>("entries")[0]?.closed).toEqual([
			"done",
		]);
		expect(group(/^Overdue/).textContent).toContain("3 days late");
		expect(group(/^Today/).textContent).toContain("blue");
		expect(screen.queryByRole("grid")).toBeNull();
		expect(screen.queryByRole("button", { name: "Sort" })).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: /^Done 1/ }));
		await screen.findByRole("checkbox", { name: "Done: Defrost" });
		const result = await axe(container, {
			rules: {
				"color-contrast": { enabled: false },
				region: { enabled: false },
			},
		});
		expect(result.violations).toEqual([]);
	});

	it("adds by the line, with the date picked, and stays in the line", async () => {
		await mount();
		await screen.findByRole("region", { name: /^Today/ });
		await userEvent.type(line(), "Tomorrow water the plants{Enter}");
		await waitFor(() =>
			expect(entry("Tomorrow water the plants")?.values).toEqual({}),
		);
		expect(line().value).toBe("");
		expect(document.activeElement).toBe(line());
		await screen.findByRole("region", { name: /^No date 2/ });

		await userEvent.click(
			screen.getByRole("button", { name: "Due date of the new one" }),
		);
		await userEvent.click(
			await screen.findByRole("button", { name: "18 January 2027" }),
		);
		await waitFor(() => expect(document.activeElement).toBe(line()));
		await userEvent.type(line(), "Call the sweep{Enter}");
		await waitFor(() =>
			expect(value("Call the sweep", DUE)).toEqual(day("2027-01-18")),
		);
		await screen.findByRole("region", { name: /^Next 7 days 1/ });
	});

	it("gives a new one what the filter asks for", async () => {
		const views = [
			{
				...(schema.views[0] as DbSchema["views"][number]),
				filter: {
					match: "all" as const,
					conditions: [{ column: NOTE, op: "is", value: "blue" }],
				},
			},
		];
		await mount({ schema: { ...schema, views } });
		await screen.findByRole("region", { name: /^Today/ });
		await userEvent.type(line(), "Sweep{Enter}");
		await waitFor(() => expect(value("Sweep", NOTE)).toBe("blue"));
	});

	it("keeps a ticked line a moment, then moves it to Done; the message and Ctrl+Z take it back", async () => {
		await mount();
		await screen.findByRole("region", { name: /^Today/ });
		await userEvent.click(box("Put out the bin"));
		expect(api.called("tick")).toMatchObject([{ done: true }]);
		await waitFor(() => expect(value("Put out the bin", DONE)).toBe(true));
		expect(titles(/^Today/)).toEqual(["Put out the bin"]);
		expect(box("Put out the bin").checked).toBe(true);
		await screen.findByText("Done: Put out the bin");
		await wait(LINGER_MS + 500);
		await waitFor(() =>
			expect(screen.queryByRole("region", { name: /^Today/ })).toBeNull(),
		);
		await screen.findByRole("region", { name: /^Done 2/ });
		await userEvent.click(screen.getByRole("button", { name: "Undo" }));
		await waitFor(() => expect(value("Put out the bin", DONE)).toBeUndefined());
		await screen.findByRole("region", { name: /^Today 1/ });

		await userEvent.click(box("Put out the bin"));
		await waitFor(() => expect(value("Put out the bin", DONE)).toBe(true));
		await userEvent.keyboard("{Control>}z{/Control}");
		await waitFor(() => expect(value("Put out the bin", DONE)).toBeUndefined());
		expect(box("Put out the bin").checked).toBe(false);
	});

	it("unticks a slip while the line is still there", async () => {
		await mount();
		await screen.findByRole("region", { name: /^Today/ });
		await userEvent.click(box("Put out the bin"));
		await userEvent.click(box("Put out the bin"));
		await waitFor(() =>
			expect(api.called("tick")).toMatchObject([
				{ done: true },
				{ done: false },
			]),
		);
		await wait(LINGER_MS + 500);
		expect(titles(/^Today/)).toEqual(["Put out the bin"]);
	});

	it("follows what another window ticks, also the same one", async () => {
		await mount();
		await screen.findByRole("region", { name: /^Today/ });
		const bin = entry("Put out the bin")?.id as string;
		act(() =>
			api.remote([{ op: "entry.set", entry: bin, column: DONE, value: true }]),
		);
		await waitFor(() =>
			expect(screen.queryByRole("region", { name: /^Today/ })).toBeNull(),
		);
		await screen.findByRole("region", { name: /^Done 2/ });
	});

	it("offers no Undo for a tick that another window made first", async () => {
		await mount();
		await screen.findByRole("region", { name: /^Today/ });
		await userEvent.click(box("Book the car"));
		await screen.findByText("Done: Book the car");
		// The other window's tick, not told yet.
		const bin = entry("Put out the bin")?.id as string;
		const watchers = [...api.watchers];
		api.watchers.clear();
		api.remote([{ op: "entry.set", entry: bin, column: DONE, value: true }]);
		for (const watcher of watchers) api.watchers.add(watcher);
		await userEvent.click(box("Put out the bin"));
		await waitFor(() => expect(api.called("tick")).toHaveLength(2));
		await wait(500);
		expect(screen.queryByText("Done: Put out the bin")).toBeNull();
	});

	it("turns over at midnight of the server, while the page is open", async () => {
		// 23:59 in Auckland.
		vi.setSystemTime(new Date("2027-01-15T10:59:00Z"));
		await mount({ zone: "Pacific/Auckland" });
		await screen.findByRole("region", { name: /^Today 1/ });
		await wait(90_000);
		await screen.findByRole("region", { name: /^Overdue 2/ });
		expect(screen.queryByRole("region", { name: /^Today/ })).toBeNull();
	});

	it("changes the date in place and deletes, with Undo", async () => {
		await mount();
		await screen.findByRole("region", { name: /^No date/ });
		await userEvent.click(
			screen.getByRole("button", { name: "Add a due date to Book the car" }),
		);
		await userEvent.click(
			await screen.findByRole("button", { name: "15 January 2027" }),
		);
		await waitFor(() =>
			expect(value("Book the car", DUE)).toEqual(day("2027-01-15")),
		);
		await screen.findByRole("region", { name: /^Today 2/ });
		main("Book the car").focus();
		await userEvent.keyboard("{Delete}");
		await waitFor(() =>
			expect(entry("Book the car")?.deletedAt).not.toBeNull(),
		);
		await screen.findByRole("region", { name: /^Today 1/ });
		await userEvent.click(screen.getByRole("button", { name: "Undo" }));
		await screen.findByRole("region", { name: /^Today 2/ });
	});

	it("moves by keyboard among those of the same date only", async () => {
		await mount({
			entries: [
				fakeEntry("a", { [DUE]: day("2027-01-18") }, "1"),
				fakeEntry("b", { [DUE]: day("2027-01-19") }, "2"),
				fakeEntry("c", { [DUE]: day("2027-01-19") }, "3"),
			],
		});
		await screen.findByRole("region", { name: /^Next 7 days/ });
		main("b").focus();
		await userEvent.keyboard("{Alt>}{ArrowUp}{/Alt}");
		await screen.findByText(/The date decides the order/);
		expect(titles(/^Next 7 days/)).toEqual(["a", "b", "c"]);
		await userEvent.keyboard("{Alt>}{ArrowDown}{/Alt}");
		await waitFor(() =>
			expect(titles(/^Next 7 days/)).toEqual(["a", "c", "b"]),
		);
		expect(document.activeElement).toBe(main("b"));
	});

	it("walks with the arrows, ticks with Space, opens with Enter and adds with N", async () => {
		await mount();
		await screen.findByRole("region", { name: /^Today/ });
		main("Pay the bill").focus();
		await userEvent.keyboard("{ArrowDown}");
		expect(document.activeElement).toBe(main("Put out the bin"));
		expect(main("Pay the bill").tabIndex).toBe(-1);
		await userEvent.keyboard(" ");
		await waitFor(() => expect(value("Put out the bin", DONE)).toBe(true));
		await userEvent.keyboard("n");
		expect(document.activeElement).toBe(line());
		main("Book the car").focus();
		await userEvent.keyboard("{Enter}");
		await screen.findByRole("dialog", { name: "Entry in Database" });
	});

	it("says when nothing is left, and when nothing is found", async () => {
		await mount({ entries: [fakeEntry("Defrost", { [DONE]: true }, "1")] });
		await screen.findByText("Nothing to do");
		screen.getByRole("button", { name: /^Done 1/ });
		await userEvent.click(
			screen.getByRole("button", { name: "Search in this database" }),
		);
		await userEvent.type(
			screen.getByRole("searchbox", { name: "Search in this database" }),
			"zzz",
		);
		await screen.findByText("Nothing matches");
		screen.getByRole("button", { name: "Clear the search" });
	});

	it("changes nothing for who may only read, or without a connection", async () => {
		await mount({ readOnly: true });
		await screen.findByRole("region", { name: /^Today/ });
		screen.getByText("You can read this list, not change it.");
		expect(box("Put out the bin").disabled).toBe(true);
		expect(screen.queryByRole("textbox", { name: "Add a to-do" })).toBeNull();
		expect(screen.queryByRole("button", { name: /^More for/ })).toBeNull();
	});

	it("is read only offline", async () => {
		await mount();
		await screen.findByRole("region", { name: /^Today/ });
		act(() => api.online(false));
		await screen.findByText("Offline");
		expect(box("Put out the bin").disabled).toBe(true);
		expect(screen.queryByRole("textbox", { name: "Add a to-do" })).toBeNull();
		expect(titles(/^Today/)).toEqual(["Put out the bin"]);
	});

	it("says what neod refused, and takes the tick back", async () => {
		await mount();
		await screen.findByRole("region", { name: /^Today/ });
		api.failNext.set("tick", new Error("This entry was deleted."));
		await userEvent.click(box("Put out the bin"));
		await screen.findByText("This entry was deleted.");
		expect(box("Put out the bin").checked).toBe(false);
	});

	it("reads more of a long group", async () => {
		const entries = Array.from({ length: 130 }, (_, i) =>
			fakeEntry(`t${String(i).padStart(3, "0")}`, {}, `${1000 + i}`),
		);
		await mount({ entries });
		await screen.findByRole("region", { name: /^No date 130/ });
		expect(titles(/^No date/)).toHaveLength(100);
		await userEvent.click(
			screen.getByRole("button", { name: "Load 100 more of No date" }),
		);
		await waitFor(() => expect(titles(/^No date/)).toHaveLength(130));
		expect(NOTES_DB_LIMITS.entries).toBe(10_000);
	});
});

describe("a list without done or due", () => {
	const none = { ...schema, roles: {} };

	it("asks, with a guess, and changes no entry", async () => {
		await mount({ schema: none });
		await screen.findByText("Show as a to-do list");
		expect(
			(screen.getByLabelText("What means done?") as HTMLSelectElement).value,
		).toBe(DONE);
		await userEvent.click(
			screen.getByRole("button", { name: "Show the list" }),
		);
		await screen.findByRole("region", { name: /^Today 1/ });
		const added = api.schema.columns.find((c) => c.type === "reminder");
		expect(added?.name).toBe("Reminder");
		expect(api.schema.roles).toEqual({
			...schema.roles,
			reminder: { column: added?.id },
		});
		expect(api.commands().map((c) => c.op)).toEqual([
			"column.add",
			"role.set",
			"role.set",
			"role.set",
		]);
	});

	it("asks again when the column for done is deleted", async () => {
		await mount();
		await screen.findByRole("region", { name: /^Today/ });
		act(() => api.remote([{ op: "column.delete", column: DONE }]));
		await screen.findByText(
			"The column for “done” was deleted. Choose one again.",
		);
		expect(value("Defrost", DONE)).toBe(true);
	});
});

describe("dragging a line", () => {
	const two = () => [
		fakeEntry("One", {}, "1"),
		fakeEntry("Two", {}, "2"),
		fakeEntry("Three", {}, "3"),
	];
	/** jsdom has no layout: what is under the pointer is said here. */
	let under: Element | null = null;
	beforeEach(() => {
		under = null;
		document.elementFromPoint = () => under;
	});
	afterEach(() => {
		delete (document as { elementFromPoint?: unknown }).elementFromPoint;
	});
	const press = (title: string) =>
		fireEvent.pointerDown(main(title), { button: 0, clientY: 10 });
	const moveTo = (title: string, over: Element) => {
		under = over;
		fireEvent.pointerMove(main(title), { buttons: 1, clientY: 60 });
	};
	const release = (title: string) =>
		fireEvent.pointerUp(main(title), { button: 0, clientY: 60 });
	const moves = () => api.commands().filter((c) => c.op === "entry.move");
	const start = async () => {
		await mount({ entries: two() });
		await screen.findByRole("region", { name: /^No date 3/ });
	};

	it("moves it, and Enter opens a title afterwards", async () => {
		await start();
		press("One");
		moveTo("One", main("Three"));
		release("One");
		await waitFor(() => expect(moves()).toHaveLength(1));
		main("Two").focus();
		await userEvent.keyboard("{Enter}");
		await screen.findByRole("dialog", { name: "Entry in Database" });
	});

	it("is given up with Escape", async () => {
		await start();
		press("One");
		moveTo("One", main("Three"));
		fireEvent.keyDown(main("One"), { key: "Escape" });
		moveTo("One", main("Two"));
		release("One");
		fireEvent.click(main("One"));
		await wait(100);
		expect(moves()).toEqual([]);
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(document.querySelector(".is-dragged, .is-drop")).toBeNull();
	});

	it("moves nothing when it is let go outside the list", async () => {
		await start();
		press("One");
		moveTo("One", main("Three"));
		moveTo("One", document.body);
		release("One");
		await wait(100);
		expect(moves()).toEqual([]);
	});
});

describe("small things of a list", () => {
	it("says offline that a folded Done comes with the connection, and reads no more", async () => {
		const entries = Array.from({ length: 130 }, (_, i) =>
			fakeEntry(`t${i}`, {}, `${1000 + i}`),
		);
		await mount({ entries: [...entries, ...seed()] });
		await screen.findByRole("region", { name: /^No date 131/ });
		act(() => api.online(false));
		await screen.findByText("Offline");
		await userEvent.click(screen.getByRole("button", { name: /^Done 1/ }));
		expect(group(/^Done/).textContent).toContain(
			"They are shown when the connection is back.",
		);
		const more = screen.getByRole("button", {
			name: "Load 100 more of No date",
		}) as HTMLButtonElement;
		expect(more.disabled).toBe(true);
	});

	it("keeps the server's clock when it answers from what it remembers", async () => {
		const soon = Date.parse(NOW) + 3_600_000;
		const view = await mount({
			entries: [fakeEntry("Call", { [DUE]: { time: true, start: soon } }, "1")],
			ahead: 2 * 3_600_000,
		});
		const late = () =>
			view.container.querySelector(".db-due")?.classList.contains("db-late");
		await screen.findByText("Call");
		expect(late()).toBe(true);
		await wait(60_000);
		act(() => api.online(false));
		await screen.findByText("Offline");
		await userEvent.click(
			screen.getByRole("button", { name: "Search in this database" }),
		);
		await userEvent.keyboard("Cal");
		await wait(1_000);
		expect(late()).toBe(true);
	});

	it("takes the message before a tick away, whose Undo would take back the tick", async () => {
		await mount();
		await screen.findByRole("region", { name: /^Today/ });
		await userEvent.type(line(), "New one{Enter}");
		await screen.findByText("Entry added");
		api.holding = new Promise(() => {});
		await userEvent.click(box("Put out the bin"));
		expect(screen.queryByText("Entry added")).toBeNull();
	});

	it("has no stray name at its end", async () => {
		const view = await mount();
		await screen.findByRole("region", { name: /^Today/ });
		expect(view.container.querySelector(".db-todo > .sr-only")).toBeNull();
	});

	it("spins only the button that was pressed", async () => {
		const entries = Array.from({ length: 220 }, (_, i) =>
			fakeEntry(
				`t${i}`,
				i < 110 ? { [DUE]: day("2027-01-15") } : {},
				`${1000 + i}`,
			),
		);
		await mount({ entries });
		await screen.findByRole("region", { name: /^No date 110/ });
		const button = (name: string) =>
			screen.getByRole("button", { name: `Load 100 more of ${name}` });
		api.hold("entries");
		await userEvent.click(button("Today"));
		expect(button("Today").className).toContain("is-loading");
		expect(button("No date").className).not.toContain("is-loading");
	});

	it("keeps a new one that the filter does not want, also after tick and untick", async () => {
		const filtered: DbSchema = {
			...schema,
			views: [
				{
					id: VIEW,
					name: "To do",
					kind: "todo",
					filter: {
						match: "all",
						conditions: [{ column: NOTE, op: "notEmpty" }],
					},
				},
			],
		};
		await mount({ schema: filtered });
		await screen.findByRole("region", { name: /^Today/ });
		await userEvent.type(line(), "Fresh{Enter}");
		await screen.findByRole("checkbox", { name: "Done: Fresh" });
		await userEvent.click(box("Fresh"));
		await waitFor(() => expect(value("Fresh", DONE)).toBe(true));
		await userEvent.click(box("Fresh"));
		await waitFor(() => expect(value("Fresh", DONE)).toBeUndefined());
		await wait(LINGER_MS + 500);
		screen.getByRole("checkbox", { name: "Done: Fresh" });
	});
});

describe("ticking by keyboard", () => {
	it("says which one comes next", async () => {
		await mount();
		api.repeats = [
			{
				entryId: "x",
				next: {
					entryId: "y",
					title: "Next",
					due: { time: false, start: "2026-12-31" },
				},
			},
		];
		const line = screen
			.getAllByRole("listitem")[0]
			?.querySelector<HTMLElement>("[data-row-main]") as HTMLElement;
		line.focus();
		await userEvent.keyboard(" ");
		await screen.findByText("Next one: Thu 31 Dec");
	});
});
