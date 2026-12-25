// A database block in a version of a page: a card with the name, and in a comparison words for what changed.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { installEditorDom } from "../editor/test-dom";
import { FakeNotesApi, makeNote } from "../fake-api";
import { NotesApiContext } from "../queries";
import { VersionPage } from "./VersionPage";

const block = (more: object = {}) => ({
	type: "database",
	neoVoid: true,
	databaseId: "database0001",
	viewId: "tableaaaaaaa",
	children: [{ text: "" }],
	...more,
});
const extra = { match: "all", conditions: [] };

function mount(content: unknown[], now: unknown[] | null = null) {
	const api = new FakeNotesApi([
		makeNote("jobs", {
			id: "database0001",
			title: "House jobs",
			database: true,
		}),
	]);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<NotesApiContext.Provider value={api}>
					<VersionPage changes={now !== null} content={content} pageNow={now} />
				</NotesApiContext.Provider>
			</ToastProvider>
		</QueryClientProvider>,
	);
	return api;
}

beforeEach(() => installEditorDom());

describe("a database block in a version", () => {
	it("is a card with the name, and reads nothing of the database", async () => {
		const api = mount([block()]);
		expect(await screen.findByText("House jobs")).toBeTruthy();
		expect(screen.queryByRole("grid")).toBeNull();
		expect(api.db.calls).toEqual([]);
	});

	it("says in words what changed", async () => {
		mount([block()], [block({ viewId: "allaaaaaaaaa", extra })]);
		expect(await screen.findByText("Shows another view now.")).toBeTruthy();
		expect(screen.getByText("A filter for this place was added.")).toBeTruthy();
	});

	it("says that the filter was removed", async () => {
		mount([block({ extra })], [block()]);
		expect(
			await screen.findByText("The filter for this place was removed."),
		).toBeTruthy();
	});
});
