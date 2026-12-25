// The history of a database (its kept columns and views, its deleted entries) and of one entry (its changes).
import type { DbCommand, DbEntry, DbSchema } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { mockViewport } from "@/test/media";
import { installEditorDom } from "../editor/test-dom";
import { FakeNotesApi } from "../fake-api";
import { NotesApiContext } from "../queries";
import { DatabasePage } from "./DatabasePage";
import { DB_ID, FakeNotesDbApi, fakeEntry } from "./fake-db-api";
import type { HistoryView } from "./HistoryDialog";

const COST = "costaaaaaaaa";
const AREA = "areaaaaaaaaa";
const QUOTE = "quoteaaaaaaa";
const NOTE = "noteaaaaaaaa";

const schema: DbSchema = {
	titleName: "Name",
	columns: [
		{ id: COST, name: "Cost", type: "number" },
		{
			id: AREA,
			name: "Area",
			type: "choice",
			options: [
				{ id: "roofaaaaaaaa", name: "Roof", colour: "orange" },
				{ id: "cellaraaaaaa", name: "Cellar", colour: "gray" },
			],
		},
		{ id: QUOTE, name: "Quote", type: "file" },
		{ id: NOTE, name: "Remark", type: "text" },
	],
	views: [{ id: "viewaaaaaaaa", name: "Table", kind: "table" }],
	roles: {},
};

let api: FakeNotesDbApi;
let entries: DbEntry[];

function Harness({
	readOnly,
	start,
}: {
	readOnly: boolean;
	start: HistoryView | null;
}) {
	const [view, setView] = useState<HistoryView | null>(start);
	return (
		<>
			<button onClick={() => setView("versions")} type="button">
				menu
			</button>
			<DatabasePage
				history={view}
				id={DB_ID}
				name="House jobs"
				onHistory={setView}
				pages={[]}
				readOnly={readOnly}
			/>
		</>
	);
}

async function mount(
	options: { readOnly?: boolean; history?: HistoryView } = {},
	seed: (api: FakeNotesDbApi) => void = () => {},
) {
	entries = [
		fakeEntry("Order tiles", { [COST]: 420, [AREA]: "roofaaaaaaaa" }, "1"),
		fakeEntry("Fix the tap", { [COST]: 30 }, "2"),
	];
	api = new FakeNotesDbApi(schema, entries);
	seed(api);
	const notes = new FakeNotesApi();
	notes.db = api;
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<NotesApiContext.Provider value={notes}>
					<Harness
						readOnly={options.readOnly ?? false}
						start={options.history ?? null}
					/>
				</NotesApiContext.Provider>
			</ToastProvider>
		</QueryClientProvider>,
	);
	// A dialog that is open from the start hides the table from the accessibility tree.
	await screen.findByRole("grid", { hidden: true });
}

const first = () => entries[0] as DbEntry;
const press = (name: string | RegExp, within_?: HTMLElement) =>
	userEvent.click(
		(within_ ? within(within_) : screen).getByRole("button", { name }),
	);
const headers = () =>
	screen
		.getAllByRole("columnheader", { hidden: true })
		.map((h) => h.textContent);
const historyDialog = () =>
	screen.findByRole("dialog", { name: "Columns and views of “House jobs”" });
const deletedDialog = () =>
	screen.findByRole("dialog", { name: "Deleted entries of “House jobs”" });
const without = (id: string): DbCommand => ({
	op: "column.delete",
	column: id,
});
const value = (column: string) =>
	api.state.entries.get(first().id)?.values[column];

beforeEach(() => {
	mockViewport(true);
	installEditorDom();
	localStorage.clear();
});

describe("the kept columns and views", () => {
	const keptCost = (fake: FakeNotesDbApi) => {
		fake.keep("deletion");
		fake.remote([without(COST)]);
		fake.versions.splice(0, fake.versions.length - 1);
	};

	it("say in words what changed since, and come back on a yes; Undo takes that back", async () => {
		await mount({ history: "versions" }, keptCost);
		const dialog = await historyDialog();
		await within(dialog).findByText("Column “Cost” was deleted");
		expect(within(dialog).getByText("Laptop")).toBeTruthy();
		await press(/^Restore/, dialog);
		const question = await screen.findByRole("dialog", {
			name: "Restore these columns and views?",
		});
		expect(question.textContent).toContain("values that are still kept");
		expect(question.textContent).toContain("entries themselves stay");
		expect(question.textContent).toContain(
			"Everyone who has this database open",
		);
		expect(api.called("history.restoreVersion")).toEqual([]);
		await press("Restore", question);
		await waitFor(() => expect(headers()).toContain("Cost"));
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(screen.getByText("420")).toBeTruthy();
		await press("Undo");
		await waitFor(() => expect(headers()).not.toContain("Cost"));
		const calls = api.called<{ versionId: string; expect?: string }>(
			"history.restoreVersion",
		);
		expect(calls[1]?.expect).toBeTruthy();
		expect(calls[1]?.versionId).not.toBe(calls[0]?.versionId);
	});

	it("leaves the columns alone and says why when Undo comes too late", async () => {
		await mount({ history: "versions" }, keptCost);
		const dialog = await historyDialog();
		await within(dialog).findByText("Column “Cost” was deleted");
		await press(/^Restore/, dialog);
		await press(
			"Restore",
			await screen.findByRole("dialog", {
				name: "Restore these columns and views?",
			}),
		);
		await waitFor(() => expect(headers()).toContain("Cost"));
		act(() => api.remote([without(NOTE)]));
		await press("Undo");
		await screen.findByText(/changed meanwhile/);
		expect(headers()).toContain("Cost");
	});

	it("has nothing to restore in a state that is like now", async () => {
		await mount({ history: "versions" }, (fake) => fake.keep());
		const dialog = await historyDialog();
		await within(dialog).findByText("Same columns and views as now");
		expect(
			within(dialog).queryByRole("button", { name: /^Restore/ }),
		).toBeNull();
	});

	it("says so when there is none yet, keeps one now with a name and takes the name away again", async () => {
		await mount({ history: "versions" });
		const dialog = await historyDialog();
		await within(dialog).findByText(/No earlier state is kept yet/);
		await press("Keep this version now", dialog);
		const ask = await screen.findByRole("dialog", {
			name: "Keep this version",
		});
		await userEvent.type(
			within(ask).getByRole("textbox"),
			"Before autumn{Enter}",
		);
		await within(await historyDialog()).findByText("Before autumn");
		await press(/^Stop keeping/, await historyDialog());
		await waitFor(() => expect(screen.queryByText("Before autumn")).toBeNull());
		await press(/^Name/, await historyDialog());
		const again = await screen.findByRole("dialog", {
			name: "Keep this version",
		});
		await userEvent.type(within(again).getByRole("textbox"), "Again{Enter}");
		await within(await historyDialog()).findByText("Again");
		expect(api.versions[0]?.name).toBe("Again");
	});

	it("can be read but not changed by who may only view, and not offline", async () => {
		await mount({ history: "versions", readOnly: true }, keptCost);
		const dialog = await historyDialog();
		await within(dialog).findByText("Column “Cost” was deleted");
		expect(
			within(dialog).queryByRole("button", {
				name: /Restore|Keep|Name|Stop/,
			}),
		).toBeNull();
	});

	it("offers nothing that changes while the connection is away", async () => {
		await mount({ history: "versions" }, keptCost);
		const dialog = await historyDialog();
		await within(dialog).findByText("Column “Cost” was deleted");
		act(() => api.online(false));
		expect(
			within(dialog).queryByRole("button", { name: /Restore|Keep|Name/ }),
		).toBeNull();
		expect(within(dialog).getByText(/You are offline/)).toBeTruthy();
	});

	it("shows names from stored content as text", async () => {
		await mount({ history: "versions" }, (fake) => {
			fake.keep("edit", "<img src=x onerror=alert(1)>");
		});
		const dialog = await historyDialog();
		await within(dialog).findByText("<img src=x onerror=alert(1)>");
		expect(dialog.querySelector("img")).toBeNull();
	});
});

describe("the deleted entries", () => {
	const gone = (fake: FakeNotesDbApi) => {
		fake.remote([{ op: "entry.delete", entry: first().id, at: Date.now() }]);
	};

	it("are listed, also from the history, and come back", async () => {
		await mount({ history: "versions" }, gone);
		await press("Deleted entries", await historyDialog());
		const dialog = await deletedDialog();
		await within(dialog).findByText("Order tiles");
		await press("Bring back Order tiles", dialog);
		await waitFor(() =>
			expect(api.state.entries.get(first().id)?.deletedAt).toBeNull(),
		);
		await within(dialog).findByText("No entry was deleted.");
		await screen.findByText("Entry restored");
	});

	it("are deleted for good only after a question, and that has no Undo", async () => {
		await mount({ history: "deleted" }, gone);
		const dialog = await deletedDialog();
		await within(dialog).findByText("Order tiles");
		await press("Delete Order tiles for good", dialog);
		const question = await screen.findByRole("dialog", {
			name: "Delete for good?",
		});
		expect(within(question).getByText(/cannot be undone/)).toBeTruthy();
		expect(api.state.entries.get(first().id)).toBeDefined();
		await press("Delete for good", question);
		await waitFor(() =>
			expect(api.state.entries.get(first().id)).toBeUndefined(),
		);
		await within(dialog).findByText("No entry was deleted.");
		await screen.findByText("Entry deleted for good");
		expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
		await userEvent.keyboard("{Control>}z{/Control}");
		expect(api.state.entries.get(first().id)).toBeUndefined();
	});

	it("keep the keyboard's place: after the question, and when a row leaves", async () => {
		await mount({ history: "deleted" }, (fake) => {
			for (const entry of entries)
				fake.remote([{ op: "entry.delete", entry: entry.id, at: 1 }]);
		});
		const dialog = await deletedDialog();
		await within(dialog).findByText("Order tiles");
		const trash = within(dialog).getByRole("button", {
			name: "Delete Order tiles for good",
		});
		trash.focus();
		await userEvent.keyboard("{Enter}");
		await screen.findByRole("dialog", { name: "Delete for good?" });
		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(document.activeElement).toBe(trash));
		within(dialog)
			.getByRole("button", { name: "Bring back Order tiles" })
			.focus();
		await userEvent.keyboard("{Enter}");
		await waitFor(() =>
			expect(document.activeElement).toBe(
				within(dialog).getByRole("button", { name: "Bring back Fix the tap" }),
			),
		);
	});

	it("come 100 at a time", async () => {
		await mount({ history: "deleted" }, (fake) => {
			fake.deletedPageSize = 1;
			for (const [i, entry] of entries.entries())
				fake.remote([{ op: "entry.delete", entry: entry.id, at: 9 - i }]);
		});
		const dialog = await deletedDialog();
		await within(dialog).findByText("Order tiles");
		expect(within(dialog).queryByText("Fix the tap")).toBeNull();
		await press("Load 100 more", dialog);
		await within(dialog).findByText("Fix the tap");
	});

	it("are only read by who may only view", async () => {
		await mount({ history: "deleted", readOnly: true }, gone);
		const dialog = await deletedDialog();
		await within(dialog).findByText("Order tiles");
		expect(
			within(dialog).queryByRole("button", { name: /Bring back|for good/ }),
		).toBeNull();
	});
});

describe("the changes of an entry", () => {
	const set = (column: string, value: unknown): DbCommand => ({
		op: "entry.set",
		entry: first().id,
		column,
		value,
	});
	const changes = async (options: { readOnly?: boolean } = {}) => {
		await userEvent.click(
			screen.getByRole("button", { name: "Open Order tiles" }),
		);
		const panel = await screen.findByRole("dialog", {
			name: "Entry in House jobs",
		});
		await userEvent.click(
			await within(panel).findByRole("button", { name: "Changes" }),
		);
		if (options.readOnly === undefined)
			await within(panel).findByRole("list", { name: "Changes of this entry" });
		return panel;
	};
	const rows = (panel: HTMLElement) =>
		within(panel)
			.getAllByRole("listitem")
			.map((li) => li.textContent);

	it("say a reminder in words", async () => {
		await mount({}, (fake) => {
			fake.remote([
				{
					op: "column.add",
					column: { id: "remindaaaaaa", name: "Reminder", type: "reminder" },
				},
			]);
			fake.remote([set("remindaaaaaa", { remind: { before: 10 } })]);
		});
		const panel = await changes();
		expect(rows(panel)[0]).toContain("Reminder: empty → 10 minutes before");
	});

	it("say what was changed from what to what, by which device", async () => {
		await mount({}, (fake) => {
			fake.remote([set(AREA, "cellaraaaaaa")]);
			fake.remote([
				set(QUOTE, [{ fileId: "file00000001", name: "offer.pdf" }]),
			]);
			fake.remote([set(COST, null)]);
		});
		const panel = await changes();
		const [cost, quote, area] = rows(panel);
		expect(cost).toContain("Cost: 420 → empty");
		expect(cost).toContain("Other device");
		expect(quote).toContain("Quote: added offer.pdf");
		expect(area).toContain("Area: Roof → Cellar");
		expect(panel.querySelector(".db-c-orange")?.textContent).toBe("Roof");
		expect(panel.querySelector(".db-fields")).toBeNull();
		await userEvent.click(within(panel).getByRole("button", { name: "Entry" }));
		expect(panel.querySelector(".db-fields")).not.toBeNull();
	});

	it("puts one value back, as a change that can be undone", async () => {
		await mount({}, (fake) => fake.remote([set(COST, 500)]));
		const panel = await changes();
		await press("Put back Cost", panel);
		await waitFor(() => expect(value(COST)).toBe(420));
		await press("Undo");
		await waitFor(() => expect(value(COST)).toBe(500));
	});

	it("does not offer what is there already, what no longer fits or a column that went", async () => {
		await mount({}, (fake) => {
			fake.remote([set(AREA, "cellaraaaaaa")]);
			fake.remote([set(COST, 500)]);
			fake.remote([set(NOTE, "a")]);
			fake.remote([
				{ op: "option.delete", column: AREA, option: "roofaaaaaaaa" },
			]);
			fake.keep("deletion");
			fake.remote([without(COST)]);
		});
		const panel = await changes();
		// The name of the column that went comes from the kept states.
		await within(panel).findByText(/Cost \(deleted column\)/);
		const all = rows(panel);
		expect(
			all.find((r) => r?.startsWith("Today") && r.includes("Area")),
		).toContain("a deleted choice → Cellar");
		expect(
			within(panel)
				.queryAllByRole("button", { name: /Put back/ })
				.map((b) => b.getAttribute("aria-label")),
		).toEqual(["Put back Remark"]);
	});

	it("does not call a column deleted whose type changed", async () => {
		await mount({}, (fake) => {
			fake.remote([set(COST, 500)]);
			fake.keep("deletion");
			fake.remote([
				{
					op: "column.changeType",
					column: COST,
					to: { id: "costtextaaaa", name: "Cost", type: "text" },
				},
			]);
		});
		const panel = await changes();
		await within(panel).findByText(/Cost \(before its type changed\)/);
		expect(panel.textContent).not.toContain("deleted column");
		expect(
			within(panel).queryByRole("button", { name: /Put back/ }),
		).toBeNull();
	});

	it("shortens a long text and shows all of it when asked", async () => {
		const long = `Start ${"word ".repeat(80)}end`;
		await mount({}, (fake) => fake.remote([set(NOTE, long)]));
		const panel = await changes();
		expect(panel.textContent).not.toContain("word end");
		await press("Show all", panel);
		expect(panel.textContent).toContain("word end");
		await press("Show less", panel);
		expect(panel.textContent).not.toContain("word end");
	});

	it("is read only for who may only view, and empty says so", async () => {
		await mount({ readOnly: true }, (fake) => fake.remote([set(COST, 500)]));
		const panel = await changes();
		expect(
			within(panel).queryByRole("button", { name: /Put back/ }),
		).toBeNull();
	});

	it("says so when nothing was changed", async () => {
		await mount();
		const panel = await changes({ readOnly: false });
		await within(panel).findByText("Nothing was changed yet.");
	});

	it("never runs or loads what stands in a value", async () => {
		await mount({}, (fake) =>
			fake.remote([set(NOTE, "<img src=x onerror=alert(1)>")]),
		);
		const panel = await changes();
		expect(panel.textContent).toContain("<img src=x onerror=alert(1)>");
		expect(panel.querySelector("img")).toBeNull();
	});
});

describe("an undo that puts values away", () => {
	it.each([
		[3, "Undone. 3 values typed since are kept in the history."],
		[1, "Undone. 1 value typed since is kept in the history."],
	])("says so with %i, and leads to the history", async (hidden, words) => {
		await mount();
		const change = api.change.bind(api);
		api.change = async (input) => ({
			...(await change(input)),
			...(input.undo ? { hidden } : {}),
		});
		await userEvent.click(
			screen.getAllByRole("button", { name: /New entry/ })[0] as HTMLElement,
		);
		await userEvent.keyboard("{Escape}");
		await press("Undo");
		expect(await screen.findByText(words)).toBeTruthy();
		await press("Show history");
		expect(await screen.findByRole("dialog")).toBeTruthy();
	});
});
