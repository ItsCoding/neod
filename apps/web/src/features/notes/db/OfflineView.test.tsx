import type { DbSchema } from "@neo/shared";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TRPCClientError } from "@trpc/client";
import { beforeEach, describe, expect, it } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { mockViewport } from "@/test/media";
import { FakeNotesApi } from "../fake-api";
import { NotesApiContext } from "../queries";
import { DatabasePage } from "./DatabasePage";
import { DB_ID, FakeNotesDbApi, fakeEntry } from "./fake-db-api";

const view = (id: string, name: string) => ({
	id,
	name,
	kind: "table" as const,
	sums: {},
});
const schema: DbSchema = {
	titleName: "Name",
	columns: [],
	views: [view("viewaaaaaaaa", "Table"), view("viewbbbbbbbb", "Other")],
	roles: {},
};
const WORDS = "The entries of this view cannot be read without a connection";

beforeEach(() => mockViewport(true));

describe("a view that was not read, without a connection", () => {
	it("says so instead of an empty table", async () => {
		const api = new FakeNotesDbApi(schema, [
			fakeEntry("Order tiles", {}, "1"),
			fakeEntry("Fix the tap", {}, "2"),
		]);
		api.pageSize = 1;
		const notes = new FakeNotesApi();
		notes.db = api;
		render(
			<ToastProvider>
				<NotesApiContext.Provider value={notes}>
					<DatabasePage id={DB_ID} pages={[]} readOnly={false} />
				</NotesApiContext.Provider>
			</ToastProvider>,
		);
		await screen.findByRole("button", { name: "Open Order tiles" });
		api.entries = () => Promise.reject(new TRPCClientError("Failed to fetch"));
		act(() => api.online(false));
		await userEvent.click(screen.getByRole("tab", { name: "Other" }));
		expect(await screen.findByText(WORDS)).toBeTruthy();
		expect(screen.queryByText("No entries yet")).toBeNull();
		await userEvent.click(screen.getByRole("tab", { name: "Table" }));
		expect(screen.queryByText(WORDS)).toBeNull();
		expect(
			screen.getByRole("button", { name: "Open Order tiles" }),
		).toBeTruthy();
	});
});
