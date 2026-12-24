import type { DbSchema } from "@neo/shared";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { ToastProvider } from "@/components/ui/toast";
import { mockViewport } from "@/test/media";
import { installEditorDom } from "../editor/test-dom";
import { FakeNotesServer } from "../editor/test-socket";
import { FakeNotesApi } from "../fake-api";
import { NotesApiContext } from "../queries";
import type { DbPlace } from "./BlockBar";
import { DatabasePage } from "./DatabasePage";
import { DB_ID, FakeNotesDbApi, fakeEntry } from "./fake-db-api";

const schema: DbSchema = {
	titleName: "Name",
	columns: [],
	views: [{ id: "viewaaaaaaaa", name: "Table", kind: "table" }],
	roles: {},
};
const LINE = "This database also has text of its own";

let api: FakeNotesDbApi;
let server: FakeNotesServer;

/** The text of the database's page as the server has it, made as an older neod would. */
function write(text: string) {
	const content = server.doc.get("content", Y.XmlText);
	const block = new Y.XmlText();
	block.setAttribute("type", "p");
	block.insert(0, text);
	content.insertEmbed(0, block);
}

async function mount(
	options: { hasText?: boolean; readOnly?: boolean; place?: boolean } = {},
) {
	api = new FakeNotesDbApi(schema, [fakeEntry("Order tiles", {}, "1")]);
	api.hasText = options.hasText ?? false;
	const notes = new FakeNotesApi();
	notes.db = api;
	render(
		<ToastProvider>
			<NotesApiContext.Provider value={notes}>
				<DatabasePage
					createSocket={server.createSocket}
					id={DB_ID}
					name="House jobs"
					pages={[]}
					place={options.place ? ({ key: "block1" } as DbPlace) : undefined}
					readOnly={options.readOnly ?? false}
				/>
			</NotesApiContext.Provider>
		</ToastProvider>,
	);
	await screen.findByRole("grid");
}

const show = () =>
	userEvent.click(screen.getByRole("button", { name: "Show" }));
const text = () => screen.findByRole("textbox", { name: "Note text" });

beforeEach(() => {
	mockViewport(true);
	installEditorDom();
	localStorage.clear();
	server = new FakeNotesServer();
});

describe("text of the database's own page", () => {
	it("is not mentioned when there is none", async () => {
		await mount();
		expect(screen.queryByText(LINE)).toBeNull();
	});

	it("is folded away, and looking at it writes nothing", async () => {
		write("Written long ago");
		await mount({ hasText: true });
		expect(screen.getByText(LINE)).toBeTruthy();
		expect(screen.queryByRole("textbox", { name: "Note text" })).toBeNull();
		expect(server.sockets).toHaveLength(0);
		const before = Y.encodeStateVector(server.doc);
		await show();
		const editor = await text();
		await waitFor(() =>
			expect(editor.textContent).toContain("Written long ago"),
		);
		expect(editor.getAttribute("contenteditable")).toBe("true");
		await act(() => new Promise((done) => setTimeout(done, 100)));
		expect(Y.encodeStateVector(server.doc)).toEqual(before);
		await userEvent.click(screen.getByRole("button", { name: "Hide" }));
		expect(screen.queryByRole("textbox", { name: "Note text" })).toBeNull();
	});

	it("can only be read where Notes is view only", async () => {
		write("Written long ago");
		await mount({ hasText: true, readOnly: true });
		await show();
		const editor = await screen.findByText("Written long ago");
		expect(
			editor.closest("[data-slate-editor]")?.getAttribute("contenteditable"),
		).toBe("false");
	});

	it("comes and goes while the database is open", async () => {
		await mount();
		const tell = (has: boolean) => {
			api.hasText = has;
			act(() => {
				for (const watcher of api.watchers) watcher.onEvent({ reset: true });
			});
		};
		tell(true);
		expect(await screen.findByText(LINE)).toBeTruthy();
		tell(false);
		await waitFor(() => expect(screen.queryByText(LINE)).toBeNull());
	});

	it("is not part of a database block in a note", async () => {
		await mount({ hasText: true, place: true });
		expect(screen.queryByText(LINE)).toBeNull();
	});
});
