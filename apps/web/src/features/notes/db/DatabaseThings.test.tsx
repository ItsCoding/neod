import type { DbEntry, DbSchema } from "@neo/shared";
import {
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { mockViewport } from "@/test/media";
import { FakeNotesApi } from "../fake-api";
import { NotesApiContext } from "../queries";
import { DatabasePage } from "./DatabasePage";
import { DB_ID, FakeNotesDbApi, fakeEntry } from "./fake-db-api";

const MACHINE = "machineaaaaa";
const STACK = "stackaaaaaaa";
const STATUS = "statusaaaaaa";

const schema: DbSchema = {
	titleName: "Name",
	columns: [
		{ id: MACHINE, name: "Machine", type: "thing", kinds: ["machine"] },
		{ id: STACK, name: "Stack", type: "thing", kinds: ["stack"] },
		{ id: STATUS, name: "State", type: "status", from: [] },
	],
	views: [{ id: "viewaaaaaaaa", name: "Table", kind: "table" }],
	roles: {},
};

let api: FakeNotesDbApi;
let notes: FakeNotesApi;
let entries: DbEntry[];
const go = vi.fn();
vi.mock("@/components/shell/nav", async (original) => ({
	...(await original<typeof import("@/components/shell/nav")>()),
	useGo: () => go,
}));

async function mount(options: { readOnly?: boolean } = {}) {
	entries = [
		fakeEntry(
			"Photos",
			{
				[MACHINE]: { kind: "machine", id: "m1", name: "old-name" },
				[STACK]: { kind: "stack", id: "s1", name: "photos" },
			},
			"1",
		),
		fakeEntry(
			"Old test",
			{ [MACHINE]: { kind: "machine", id: "m9", name: "old-test-vm" } },
			"2",
		),
	];
	api = new FakeNotesDbApi(schema, entries);
	notes = new FakeNotesApi();
	notes.db = api;
	notes.things.add("machine", "m1", {
		name: "new-name",
		state: "stopped",
		word: "Stopped",
		href: "/machines/new-name",
	});
	notes.things.add("machine", "m2", { name: "build-vm" });
	notes.things.add("stack", "s1", {
		name: "photos",
		state: "problem",
		word: "Partly running",
		href: "/docker/photos",
	});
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
	await screen.findByRole("grid");
	return view;
}

const cell = (row: number, column: number) =>
	screen.getAllByRole("row")[row + 1]?.querySelectorAll("td")[
		column
	] as HTMLElement;
const values = (title: string) =>
	[...api.state.entries.values()].find((e) => e.title === title)?.values;
const statusCalls = () => notes.things.calls.filter((c) => c.name === "status");

beforeEach(() => {
	mockViewport(true);
	go.mockClear();
});

describe("neod things in a database", () => {
	it("shows the name a thing has now with its state, and the status of the stack else the machine", async () => {
		await mount();
		await waitFor(() => expect(cell(0, 1).textContent).toContain("new-name"));
		expect(cell(0, 1).textContent).toContain("Stopped");
		expect(cell(0, 3).textContent).toBe("Partly running");
		// one request for all the cells on the screen
		expect(statusCalls()).toHaveLength(1);
		// the stored value is as it was
		expect(values("Photos")?.[MACHINE]).toMatchObject({ name: "old-name" });
	});

	it("says that a deleted thing is gone, under the stored name", async () => {
		await mount();
		await waitFor(() =>
			expect(cell(1, 1).textContent).toContain("no longer there"),
		);
		expect(cell(1, 1).textContent).toContain("old-test-vm");
		expect(cell(1, 3).textContent).toBe("No longer there");
	});

	it("shows the stored name for what is not visible from here", async () => {
		await mount();
		notes.things.hidden = ["machine"];
		notes.things.things = [];
		await waitFor(() =>
			expect(cell(0, 1).textContent).toContain("not visible here"),
		);
		expect(cell(0, 1).textContent).toContain("old-name");
	});

	it("chooses a thing from a searched list narrowed to the column, and empties the cell", async () => {
		await mount();
		await userEvent.click(cell(1, 2));
		const list = await screen.findByRole("listbox");
		await within(list).findByRole("option", { name: /photos/ });
		expect(within(list).queryByRole("option", { name: /build-vm/ })).toBeNull();
		expect(screen.getByText("Choose a stack")).toBeTruthy();
		await userEvent.click(within(list).getByRole("option", { name: /photos/ }));
		expect(values("Old test")?.[STACK]).toEqual({
			kind: "stack",
			id: "s1",
			name: "photos",
		});
		await userEvent.click(cell(1, 2));
		await userEvent.click(
			await screen.findByRole("button", { name: "Empty the cell" }),
		);
		expect(values("Old test")?.[STACK]).toBeUndefined();
	});

	it("opens a thing from its card, also when the database can only be read", async () => {
		await mount({ readOnly: true });
		await waitFor(() => expect(cell(0, 1).textContent).toContain("new-name"));
		await userEvent.click(cell(0, 1));
		const card = await screen.findByRole("group", { name: "new-name" });
		expect(within(card).getByText("Stopped")).toBeTruthy();
		expect(screen.queryByRole("listbox")).toBeNull();
		await userEvent.click(within(card).getByRole("button", { name: "Open" }));
		expect(go).toHaveBeenCalledWith("/machines/new-name");
	});

	it("a status cell is read only and has the card of what it follows", async () => {
		await mount();
		await waitFor(() => expect(cell(0, 3).textContent).toBe("Partly running"));
		expect(cell(0, 3).getAttribute("aria-readonly")).toBe("true");
		await userEvent.click(cell(0, 3));
		const card = await screen.findByRole("group", { name: "photos" });
		expect(within(card).getByRole("button", { name: "Open" })).toBeTruthy();
	});

	it("chooses in the status column's menu which thing it follows, with nothing to sort or filter", async () => {
		await mount();
		await userEvent.click(screen.getByRole("button", { name: "State" }));
		expect(screen.getByText("Shows the status of")).toBeTruthy();
		expect(screen.queryByRole("button", { name: /Sort first/ })).toBeNull();
		expect(screen.queryByRole("button", { name: /Filter by/ })).toBeNull();
		await userEvent.click(
			within(screen.getByRole("dialog")).getByRole("button", {
				name: "Machine",
			}),
		);
		expect(api.schema.columns[2]?.from).toEqual([MACHINE]);
		await waitFor(() => expect(cell(0, 3).textContent).toBe("Stopped"));
	});

	it("narrows what a thing column can hold", async () => {
		await mount();
		await userEvent.click(screen.getByRole("button", { name: "Stack" }));
		await userEvent.click(
			screen.getByRole("button", { name: /What it can hold/ }),
		);
		await userEvent.click(screen.getByRole("button", { name: "Containers" }));
		expect(api.schema.columns[1]?.kinds).toEqual(["stack", "container"]);
	});

	it("adds both types of column", async () => {
		await mount();
		await userEvent.click(screen.getByRole("button", { name: "Add a column" }));
		await userEvent.click(
			await screen.findByRole("menuitem", { name: "neod thing" }),
		);
		await waitFor(() =>
			expect(api.schema.columns[3]).toMatchObject({
				type: "thing",
				name: "neod thing",
			}),
		);
	});

	it("has no accessibility violations with the picker open", async () => {
		await mount();
		await userEvent.click(cell(0, 1));
		await screen.findByRole("option", { name: /build-vm/ });
		expect((await axe(screen.getByRole("dialog"))).violations).toEqual([]);
	});

	it("copies the name of a thing and the word of a status", async () => {
		await mount();
		await waitFor(() => expect(cell(0, 3).textContent).toBe("Partly running"));
		const copied = (at: HTMLElement) => {
			const setData = vi.fn();
			fireEvent.copy(at, { clipboardData: { setData } });
			return setData.mock.calls[0]?.[1];
		};
		expect(copied(cell(0, 1))).toBe("new-name");
		expect(copied(cell(0, 3))).toBe("Partly running");
	});

	it("changes a thing column to text and says what is lost", async () => {
		await mount();
		await userEvent.click(screen.getByRole("button", { name: "Stack" }));
		await userEvent.click(screen.getByRole("button", { name: /Change type/ }));
		await userEvent.click(screen.getByRole("button", { name: "Text" }));
		const dialog = await screen.findByRole("dialog", {
			name: "Change “Stack” from neod thing to Text?",
		});
		await userEvent.click(
			await within(dialog).findByRole("button", { name: /Change and/ }),
		);
		await waitFor(() => expect(api.schema.columns[1]?.type).toBe("text"));
		const id = api.schema.columns[1]?.id as string;
		expect(values("Photos")?.[id]).toBe("photos");
	});

	it("says how old the status is while offline, and asks nothing", async () => {
		await mount();
		await waitFor(() => expect(cell(0, 3).textContent).toBe("Partly running"));
		const before = statusCalls().length;
		fireEvent(window, new Event("offline"));
		expect(await screen.findByText(/Status as of \d\d:\d\d/)).toBeTruthy();
		expect(cell(0, 3).textContent).toBe("Partly running");
		expect(statusCalls()).toHaveLength(before);
		// the entry's panel covers the database's notice, so it says it too
		await userEvent.click(screen.getByRole("button", { name: "Open Photos" }));
		const panel = await screen.findByRole("dialog");
		expect(within(panel).getByText(/Status as of/)).toBeTruthy();
	});
});
