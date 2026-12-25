// Days and times are those of the server, also on a device in another zone.
import { type DbSchema, instantOf } from "@neo/shared";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { formatTime } from "@/lib/format";
import { mockViewport } from "@/test/media";
import { FakeNotesApi } from "../fake-api";
import { NotesApiContext } from "../queries";
import { DatabasePage } from "./DatabasePage";
import { DB_ID, FakeNotesDbApi, fakeEntry } from "./fake-db-api";

const DUE = "dueaaaaaaaaa";
const STATE = "stateaaaaaaa";
const OPEN = "openaaaaaaaa";
const SERVER = "Europe/Berlin";
/** 00:30 on 16 January in Berlin, the evening of the 15th in New York. */
const AT = Date.parse("2027-01-15T23:30:00Z");
const NOTE = "Times are those of neo-host (Europe/Berlin).";

const columns: DbSchema["columns"] = [
	{ id: DUE, name: "Due", type: "date" },
	{
		id: STATE,
		name: "State",
		type: "choice",
		options: [{ id: OPEN, name: "Open", colour: "blue" }],
	},
];
const table: DbSchema = {
	titleName: "Name",
	columns,
	views: [{ id: "viewaaaaaaaa", name: "All", kind: "table" }],
	roles: {},
};
const board: DbSchema = {
	...table,
	views: [{ id: "viewaaaaaaaa", name: "All", kind: "board", groupBy: STATE }],
};

let api: FakeNotesDbApi;
const zoneBefore = process.env.TZ;

async function mount(schema = table, at = AT) {
	api = new FakeNotesDbApi(schema, [
		fakeEntry("Call", { [DUE]: { time: true, start: at } }, "1"),
	]);
	api.zone = SERVER;
	const notes = new FakeNotesApi();
	notes.db = api;
	render(
		<ToastProvider>
			<NotesApiContext.Provider value={notes}>
				<DatabasePage id={DB_ID} pages={[]} readOnly={false} />
			</NotesApiContext.Provider>
		</ToastProvider>,
	);
	await screen.findByRole("tab", { name: "All" });
}

const value = () => api.entryList()[0]?.values[DUE];
const openEditor = async () => {
	const cell = (await screen.findByText(/Jan 16|16 Jan|Oct 25|25 Oct/)).closest(
		"td",
	) as HTMLElement;
	await userEvent.click(cell);
	return (await screen.findByLabelText("Start time")) as HTMLInputElement;
};
const marked = (name: string) =>
	screen.getByRole("button", { name }).getAttribute("aria-pressed");

beforeEach(() => {
	mockViewport(true);
	vi.useFakeTimers({ shouldAdvanceTime: true });
	vi.setSystemTime(new Date("2027-01-10T12:00:00Z"));
});
afterEach(() => {
	vi.useRealTimers();
	process.env.TZ = zoneBefore;
});

describe.each(["America/New_York", "Asia/Kolkata", "UTC"])(
	"the server in Berlin, the device in %s",
	(device) => {
		beforeEach(() => {
			process.env.TZ = device;
		});

		it("shows, marks and takes the server's day and time, and says so", async () => {
			const name = new Intl.DateTimeFormat("en-US", { timeZone: device });
			expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(
				name.resolvedOptions().timeZone,
			);
			await mount();
			await screen.findByText(new RegExp(formatTime(AT, SERVER)));
			const time = await openEditor();
			expect(time.value).toBe("00:30");
			expect(marked("16 January 2027")).toBe("true");
			screen.getByText(NOTE);
			await userEvent.click(
				screen.getByRole("button", { name: "20 January 2027" }),
			);
			await waitFor(() =>
				expect(value()).toEqual({
					time: true,
					start: instantOf("2027-01-20", "00:30", SERVER),
				}),
			);
			await userEvent.clear(time);
			await userEvent.type(time, "09:15{Enter}");
			await waitFor(() =>
				expect(value()).toEqual({
					time: true,
					start: instantOf("2027-01-20", "09:15", SERVER),
				}),
			);
			// The field, which still has the keyboard, keeps what was typed.
			expect(document.activeElement).toBe(time);
			expect(time.value).toBe("09:15");
		});

		it("shows the same on a board card", async () => {
			await mount(board);
			await screen.findByText(new RegExp(formatTime(AT, SERVER)));
			expect(document.body.textContent).toMatch(/Jan 16|16 Jan/);
		});

		it("asks neod for entries with the server's zone", async () => {
			await mount();
			await screen.findByText("Call");
			expect(api.called<{ timeZone: string }>("entries")[0]?.timeZone).toBe(
				SERVER,
			);
		});
	},
);

describe("on a device in the server's zone", () => {
	it("says nothing about zones", async () => {
		process.env.TZ = SERVER;
		await mount();
		await openEditor();
		expect(screen.queryByText(NOTE)).toBeNull();
	});
});

describe("an hour that is there twice", () => {
	it("stays the one it was when only something else changes", async () => {
		process.env.TZ = "UTC";
		// The second 02:30 of 25 October 2026.
		const second = Date.parse("2026-10-25T01:30:00Z");
		await mount(table, second);
		await openEditor();
		await userEvent.click(screen.getByRole("checkbox", { name: "End date" }));
		await waitFor(() => expect(value()).toHaveProperty("end"));
		expect(value()).toMatchObject({ start: second });
		expect(within(document.body).queryByRole("alert")).toBeNull();
	});
});
