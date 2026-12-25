// What a board and a to-do list share on the screen: next and previous in the entry panel, and which values are said.
import {
	type DbEntry,
	type DbSchema,
	type DbView,
	orderBetween,
} from "@neo/shared";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { mockViewport } from "@/test/media";
import { FakeNotesApi } from "../../fake-api";
import { NotesApiContext } from "../../queries";
import { DatabasePage } from "../DatabasePage";
import { DB_ID, FakeNotesDbApi, fakeEntry } from "../fake-db-api";

const STATUS = "status000001";
const DONE = "donecol00001";
const DUE = "duecol000001";
const AREA = "area00000001";
const NOTE = "note00000001";
const IDEA = "idea00000001";
const LATER = "later0000001";

const columns: DbSchema["columns"] = [
	{
		id: STATUS,
		name: "Status",
		type: "choice",
		options: [
			{ id: IDEA, name: "Idea", colour: "gray" },
			{ id: LATER, name: "Later", colour: "blue" },
		],
	},
	{ id: DONE, name: "Done", type: "checkbox" },
	{ id: DUE, name: "Due", type: "date" },
	{
		id: AREA,
		name: "Area",
		type: "choices",
		options: [{ id: "roof00000001", name: "Roof", colour: "orange" }],
	},
	{ id: NOTE, name: "Note", type: "text" },
];
const board: DbView = {
	id: "board0000001",
	name: "Board",
	kind: "board",
	groupBy: STATUS,
};
const todo: DbView = { id: "todo00000001", name: "To do", kind: "todo" };

const many = (count: number, values: (i: number) => DbEntry["values"]) => {
	let sort: string | null = null;
	return Array.from({ length: count }, (_, i) => {
		sort = orderBetween(sort, null);
		return fakeEntry(`Job-${i + 1}.`, values(i + 1), sort);
	});
};

async function mount(view: DbView, entries: DbEntry[]) {
	const api = new FakeNotesDbApi(
		{
			titleName: "Name",
			columns,
			views: [view],
			roles: { done: { column: DONE }, due: { column: DUE } },
		},
		entries,
	);
	const notes = new FakeNotesApi();
	notes.db = api;
	render(
		<ToastProvider>
			<NotesApiContext.Provider value={notes}>
				<DatabasePage id={DB_ID} name="Jobs" pages={[]} readOnly={false} />
			</NotesApiContext.Provider>
		</ToastProvider>,
	);
	await screen.findByRole("tab", { name: view.name });
}

beforeEach(() => mockViewport(true));

describe("the values of a line", () => {
	it("say nothing for an empty list or an empty text, as on a card", async () => {
		await mount(
			todo,
			many(1, () => ({ [AREA]: [], [NOTE]: "" })),
		);
		const title = await screen.findByRole("button", { name: "Job-1." });
		const line = title.closest("li") as HTMLElement;
		expect(line.querySelector(".db-tmeta")).toBeNull();
	});
});
