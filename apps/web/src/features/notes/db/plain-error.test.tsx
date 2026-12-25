import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TRPCClientError } from "@trpc/client";
import { describe, expect, it } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { mockViewport } from "@/test/media";
import { FakeNotesApi } from "../fake-api";
import { NotesApiContext } from "../queries";
import { DatabasePage } from "./DatabasePage";
import { DB_ID, FakeNotesDbApi, fakeEntry } from "./fake-db-api";
import { NewDatabaseDialog } from "./NewDatabaseDialog";
import { plainError } from "./plain-error";

const lost = () => TRPCClientError.from(new TypeError("Failed to fetch"));
const PLAIN = "neod did not answer. Check the connection and try again.";

describe("why something failed", () => {
	it("is said in plain words when neod gave no answer", () => {
		expect(plainError(lost())).toBe(PLAIN);
		expect(plainError(new TypeError("Load failed"))).toBe(PLAIN);
		expect(plainError(new Error("This database is full."))).toBe(
			"This database is full.",
		);
	});

	it("is so on a database that cannot be loaded, and in its dialogs", async () => {
		mockViewport(true);
		const notes = new FakeNotesApi();
		notes.db = new FakeNotesDbApi(
			{ titleName: "Name", columns: [], views: [], roles: {} },
			[fakeEntry("Order tiles")],
		);
		notes.db.failNext.set("get", lost());
		render(
			<ToastProvider>
				<NotesApiContext.Provider value={notes}>
					<DatabasePage id={DB_ID} pages={[]} readOnly={false} />
					<NewDatabaseDialog
						folder={null}
						onClose={() => {}}
						onSubmit={() => Promise.reject(lost())}
					/>
				</NotesApiContext.Provider>
			</ToastProvider>,
		);
		await userEvent.type(
			screen.getByRole("textbox", { name: "Name" }),
			"Seeds",
		);
		await userEvent.click(screen.getByRole("button", { name: /Empty table/ }));
		expect(await screen.findAllByText(PLAIN)).toHaveLength(2);
		expect(screen.queryByText(/Failed to fetch/)).toBeNull();
	});
});
