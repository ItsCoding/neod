import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderNative } from "@/test/render-native";
import { FakeNotesApi, makeNote } from "./fake-api";
import { type NotesApi, trpcNotesApi } from "./queries";

/**
 * Notes inside the native shell (a window on a desktop, full screen on a phone): where the tree, the page and the
 * navigation live. What the app does on its own is tested in NotesApp.test.tsx.
 */

// The editor is tested on its own (editor/*.test.tsx); here it is a stand-in that says which page is open.
vi.mock("./NoteEditorLazy", () => ({
	LazyNoteEditor: ({
		noteId,
		onState,
	}: {
		noteId: string;
		onState: (s: "synced") => void;
	}) => {
		onState("synced");
		return <div data-testid="editor">editor for {noteId}</div>;
	},
}));

const FEATURES = ["home", "notes", "settings"] as const;

const nodes = () => [
	makeNote("work", { kind: "folder", sort: 0 }),
	makeNote("home", { sort: 1 }),
	makeNote("minutes", { sort: 2, tags: ["team"] }),
];
const idOf = (name: string) => name.padEnd(12, "0").slice(0, 12);

const original = { ...trpcNotesApi };
let api: FakeNotesApi;

beforeEach(() => {
	localStorage.clear();
	api = new FakeNotesApi(nodes());
	for (const name of Object.keys(original) as (keyof NotesApi)[]) {
		// biome-ignore lint/suspicious/noExplicitAny: the fake has the same procedures with the same inputs
		(trpcNotesApi as any)[name] = (input: unknown) => (api as any)[name](input);
	}
});

afterEach(() => {
	Object.assign(trpcNotesApi, original);
});

/** The one Notes frame: the window's content, or the app on the phone. */
async function frameOf(): Promise<HTMLElement> {
	return waitFor(() => {
		const frames = document.querySelectorAll<HTMLElement>(
			'[data-app-frame="notes"]',
		);
		if (frames.length === 0) throw new Error("no Notes frame yet");
		expect(frames).toHaveLength(1);
		return frames[0] as HTMLElement;
	});
}
const treeIn = (el: HTMLElement) => el.querySelector('[role="tree"]');

describe("Notes in a desktop window", () => {
	it("has the tree in the window's sidebar and the page in the main column", async () => {
		const user = userEvent.setup();
		renderNative("/notes", { device: "desktop", features: FEATURES });
		const frame = await frameOf();
		const side = frame.querySelector<HTMLElement>(".nx-side") as HTMLElement;
		const main = frame.querySelector<HTMLElement>(".nx-main") as HTMLElement;
		expect(side).toBeTruthy();
		// the sidebar is the Notes sidebar: search, New page, tag filter, the tree, Views, the gear
		const sidebar = await within(side).findByRole("complementary", {
			name: "Notes sidebar",
		});
		expect(await within(sidebar).findByLabelText("Search notes")).toBeTruthy();
		expect(
			within(sidebar).getByRole("button", { name: "New page" }),
		).toBeTruthy();
		await within(sidebar).findByRole("tree", { name: "Notes" });
		expect(
			within(sidebar).getByRole("navigation", { name: "Views" }),
		).toBeTruthy();
		expect(
			within(sidebar).getByRole("button", { name: "Notes settings" }),
		).toBeTruthy();
		// Trash is a row of the sidebar like those of every app: the shared row style, an icon first
		const views = within(sidebar).getByRole("navigation", { name: "Views" });
		const trash = within(views).getByRole("button", { name: /^Trash/ });
		expect(trash.classList.contains("nv-i")).toBe(true);
		expect(trash.firstElementChild?.className).toBe("nv-l");
		// not twice: the main column has no tree of its own
		expect(treeIn(main)).toBeNull();
		expect(main.querySelector(".nt-side")).toBeNull();

		await user.click(within(sidebar).getByText("home"));
		expect((await within(main).findByTestId("editor")).textContent).toContain(
			idOf("home"),
		);
		expect(treeIn(side)).toBeTruthy();
	});

	it("opens the page of a deep link in the window", async () => {
		renderNative(`/notes/${idOf("minutes")}`, {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		const main = frame.querySelector<HTMLElement>(".nx-main") as HTMLElement;
		expect((await within(main).findByTestId("editor")).textContent).toContain(
			idOf("minutes"),
		);
		expect(treeIn(frame.querySelector(".nx-side") as HTMLElement)).toBeTruthy();
	});

	it("keeps the Notes window one window, whichever page is open", async () => {
		const user = userEvent.setup();
		renderNative("/notes", { device: "desktop", features: FEATURES });
		const frame = await frameOf();
		const side = frame.querySelector<HTMLElement>(".nx-side") as HTMLElement;
		await user.click(await within(side).findByText("home"));
		await user.click(await within(side).findByText("minutes"));
		await waitFor(() =>
			expect(screen.getByTestId("editor").textContent).toContain(
				idOf("minutes"),
			),
		);
		expect(document.querySelectorAll(".wm-win")).toHaveLength(1);
	});
});

describe("Notes in a narrow window", () => {
	it("shows the tree as the root and the page once a note is opened; Back to the list returns to the tree", async () => {
		const user = userEvent.setup();
		renderNative("/notes", {
			device: "desktop",
			width: 600,
			features: FEATURES,
		});
		const frame = await frameOf();
		// compact: no sidebar column; the tree is the root screen
		expect(frame.querySelector(".nx-side")).toBeNull();
		const pane = () => frame.querySelector(".nt")?.getAttribute("data-pane");
		expect(pane()).toBe("tree");
		await user.click(await within(frame).findByText("home"));
		await waitFor(() => expect(pane()).toBe("note"));
		expect(await within(frame).findByTestId("editor")).toBeTruthy();
		await user.click(
			within(frame).getByRole("button", { name: "Back to the list" }),
		);
		await waitFor(() => expect(pane()).toBe("tree"));
	});

	it("a deep link opens the page, not the list", async () => {
		renderNative(`/notes/${idOf("home")}`, {
			device: "desktop",
			width: 600,
			features: FEATURES,
		});
		const frame = await frameOf();
		expect(frame.querySelector(".nt")?.getAttribute("data-pane")).toBe("note");
	});
});

describe("Notes on the phone", () => {
	it("has the tree as the root with the large title, the page pushed on top, and the navigation bar's Back returns", async () => {
		const user = userEvent.setup();
		renderNative("/notes", { device: "phone", features: FEATURES });
		const frame = await frameOf();
		expect(
			await within(frame).findByRole("tree", { name: "Notes" }),
		).toBeTruthy();
		expect(frame.querySelector(".nx-side")).toBeNull();
		expect(document.querySelector(".nx-large")?.textContent).toContain("Notes");
		await user.click(await within(frame).findByText("home"));
		expect(await within(frame).findByTestId("editor")).toBeTruthy();
		// the navigation bar goes up to the list; the page has no back button of its own
		expect(
			within(frame).queryByRole("button", { name: "Back to the list" }),
		).toBeNull();
		// the text always uses the whole width here
		expect(
			within(frame).queryByRole("button", { name: "Full width" }),
		).toBeNull();
		await user.click(
			await screen.findByRole("button", { name: "Back to Notes" }),
		);
		await waitFor(() =>
			expect(frame.querySelector(".nt")?.getAttribute("data-pane")).toBe(
				"tree",
			),
		);
		expect(within(frame).getByRole("tree", { name: "Notes" })).toBeTruthy();
	});
});
