import type { NoteVersionContent } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { mockViewport } from "@/test/media";
import { FakeNotesApi, makeNote } from "../fake-api";
import { NotesApp, type NotesAppProps } from "../NotesApp";
import type { PageNow } from "./model";

// The live editor and the viewer have tests of their own; here they are stand-ins that show what they were given.
const live = vi.hoisted(() => ({
	value: [] as unknown[],
	listeners: new Set<() => void>(),
}));
vi.mock("../NoteEditorLazy", async () => {
	const { useEffect } = await import("react");
	return {
		LazyNoteEditor: ({
			noteId,
			onPage,
		}: {
			noteId: string;
			onPage?: (page: PageNow | null) => void;
		}) => {
			useEffect(() => {
				onPage?.({
					read: () => live.value,
					subscribe: (listener) => {
						live.listeners.add(listener);
						return () => live.listeners.delete(listener);
					},
				});
				return () => onPage?.(null);
			}, [onPage]);
			return <div data-testid="editor">editor for {noteId}</div>;
		},
	};
});
vi.mock("./VersionPageLazy", () => ({
	LazyVersionPage: ({
		content,
		changes,
		pageNow,
	}: {
		content: unknown[];
		changes: boolean;
		pageNow: unknown[] | null;
	}) => (
		<div data-changes={String(changes)} data-testid="version-page">
			{JSON.stringify({ content, pageNow })}
		</div>
	),
}));

const access = vi.hoisted(() => ({ notes: "full" }));
vi.mock("@/features/access/useAccess", () => ({
	useAccess: () => ({ levels: { notes: access.notes }, network: "lan" }),
}));

vi.mock("@/features/auth/ConfirmDialog", () => ({
	useRetryAfterConfirm: () => (run: () => unknown) => run(),
}));

const id = (name: string) => name.padEnd(12, "0").slice(0, 12);
const at = (day: number, hour: number, minute = 0) =>
	new Date(2026, 11, day, hour, minute).getTime();
const NOW = at(24, 14, 20);
const p = (text: string) => ({ type: "p", children: [{ text }] });

const version = (
	name: string,
	over: Partial<NoteVersionContent> = {},
): NoteVersionContent => ({
	id: id(name),
	noteId: id("spring"),
	at: at(24, 13, 40),
	device: "Phone",
	reason: "edit",
	name: null,
	size: 10,
	content: [p(`text of ${name}`)],
	...over,
});

const rows = () => [
	version("new", { at: at(24, 14, 10), device: "Laptop" }),
	version("old", { at: at(24, 13, 40), reason: "deletion" }),
	version("kept", { at: at(12, 9), name: "Plan before the frost" }),
];

const nodes = () => [
	makeNote("spring", { title: "Spring plan" }),
	makeNote("other", { title: "Other", sort: 1 }),
];

let api: FakeNotesApi;
let client: QueryClient;

function mount(
	versions = rows(),
	props: Partial<NotesAppProps> = {},
	tree = nodes(),
) {
	api = new FakeNotesApi(tree);
	api.versionRows = versions;
	client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	return render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<NotesApp api={api} noteId={id("spring")} now={() => NOW} {...props} />
			</ToastProvider>
		</QueryClientProvider>,
	);
}

/** As in the app: `/notes` and `/notes/<id>` are two routes, and the address changes a moment after it is asked for. */
function Routed() {
	const [route, setRoute] = useState<string | null>(null);
	return (
		<NotesApp
			api={api}
			key={route ?? "list"}
			noteId={route ?? undefined}
			now={() => NOW}
			onOpenNote={(next) => setTimeout(() => setRoute(next), 20)}
		/>
	);
}

const user = () => userEvent.setup();

async function openHistory() {
	await userEvent.click(
		await screen.findByRole("button", { name: "Page actions" }),
	);
	await userEvent.click(await screen.findByText("Version history"));
	return screen.findByRole("region", { name: "History" });
}
const panel = () => screen.getByRole("region", { name: "History" });
const shown = () => screen.getByTestId("version-page");
const rowButton = (text: string | RegExp) =>
	within(panel()).getByText(text).closest("button") as HTMLButtonElement;
const refresh = () =>
	act(() => client.invalidateQueries({ queryKey: ["notes", "versions"] }));

beforeEach(() => {
	mockViewport(true);
	access.notes = "full";
	live.value = [p("text of now")];
	live.listeners.clear();
});

describe("the history of a page", () => {
	it("opens from the page menu, lists by day and shows the newest", async () => {
		mount();
		await openHistory();
		await within(panel()).findByText("Today");
		expect(within(panel()).getByText("Kept by you")).toBeTruthy();
		expect(
			within(panel()).getByText("Phone · Before a large deletion"),
		).toBeTruthy();
		await waitFor(() => expect(shown().textContent).toContain("text of new"));
		expect(shown().dataset.changes).toBe("false");
		// The live page stays mounted (it keeps syncing), out of sight.
		expect(screen.getByTestId("editor").closest("[hidden]")).not.toBeNull();
	});

	it("shows the version that is chosen, and its changes against the page now", async () => {
		mount();
		await openHistory();
		await within(panel()).findByText("Today");
		await userEvent.click(rowButton(/Before a large deletion/));
		expect(rowButton(/Before a large deletion/).ariaCurrent).toBe("true");
		await waitFor(() => expect(shown().textContent).toContain("text of old"));
		await userEvent.click(screen.getByRole("button", { name: "Changes" }));
		await waitFor(() => expect(shown().dataset.changes).toBe("true"));
		expect(shown().textContent).toContain("text of now");
	});

	it("compares again when the page changes, and reads the list again", async () => {
		mount();
		await openHistory();
		await within(panel()).findByText("Today");
		await userEvent.click(screen.getByRole("button", { name: "Changes" }));
		await screen.findByTestId("version-page");
		const lists = api.called("versions.list").length;
		api.versionRows.push(version("later", { at: at(24, 14, 19) }));
		live.value = [p("typed on the phone")];
		act(() => {
			for (const listener of live.listeners) listener();
		});
		await waitFor(() => expect(shown().textContent).toContain("typed"), {
			timeout: 3000,
		});
		await waitFor(() =>
			expect(api.called("versions.list").length).toBeGreaterThan(lists),
		);
	});

	it("says so when there is no version yet, and keeps the page in sight", async () => {
		mount([]);
		await openHistory();
		expect(
			await within(panel()).findByText(
				"No versions yet. neod keeps one while you edit.",
			),
		).toBeTruthy();
		expect(screen.getByTestId("editor").closest("[hidden]")).toBeNull();
	});

	it("offers another try when the list cannot be read", async () => {
		mount();
		await screen.findByRole("button", { name: "Page actions" });
		api.failNext.set("versions.list", new Error("no connection"));
		await openHistory();
		await within(panel()).findByText("Could not load the versions");
		await userEvent.click(
			within(panel()).getByRole("button", { name: "Try again" }),
		);
		expect(await within(panel()).findByText("Today")).toBeTruthy();
	});

	it("offers another try when the version cannot be read", async () => {
		mount();
		await screen.findByRole("button", { name: "Page actions" });
		api.failNext.set("versions.get", new Error("no connection"));
		await openHistory();
		await screen.findByText("Could not load this version");
		await userEvent.click(screen.getByRole("button", { name: "Try again" }));
		await waitFor(() => expect(shown().textContent).toContain("text of new"));
	});

	it("says so when the version that is open was thinned out", async () => {
		mount();
		await openHistory();
		await within(panel()).findByText("Today");
		await userEvent.click(rowButton(/Before a large deletion/));
		await screen.findByTestId("version-page");
		api.versionRows = api.versionRows.filter((v) => v.id !== id("old"));
		await refresh();
		expect(
			await screen.findByText("This version is no longer kept"),
		).toBeTruthy();
		expect(screen.queryByTestId("version-page")).toBeNull();
		expect(screen.queryByRole("button", { name: "Restore" })).toBeNull();
	});

	it("closes with Escape and gives the focus back to the menu button", async () => {
		mount();
		await openHistory();
		await within(panel()).findByText("Today");
		await waitFor(() =>
			expect(document.activeElement?.closest("[aria-label=History]")).not.toBe(
				null,
			),
		);
		await userEvent.keyboard("{Escape}");
		expect(screen.queryByRole("region", { name: "History" })).toBeNull();
		await waitFor(() =>
			expect(document.activeElement).toBe(
				screen.getByRole("button", { name: "Page actions" }),
			),
		);
	});

	it("moves the page to the trash from the menu", async () => {
		mount();
		await userEvent.click(
			await screen.findByRole("button", { name: "Page actions" }),
		);
		await userEvent.click(await screen.findByText("Move to trash"));
		await waitFor(() => expect(api.called("trash")).toHaveLength(1));
	});

	it("has no accessibility violations", async () => {
		mount();
		await openHistory();
		await screen.findByTestId("version-page");
		const results = await axe(panel().parentElement as HTMLElement, {
			rules: {
				"color-contrast": { enabled: false },
				region: { enabled: false },
			},
		});
		expect(results.violations).toEqual([]);
	});
});

describe("on a narrow screen", () => {
	beforeEach(() => mockViewport(false));

	it("shows the list, then one version, and steps back the same way", async () => {
		mount();
		await openHistory();
		await within(panel()).findByText("Today");
		expect(screen.queryByTestId("version-page")).toBeNull();
		await userEvent.click(rowButton(/Before a large deletion/));
		await screen.findByTestId("version-page");
		expect(screen.queryByRole("region", { name: "History" })).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "All versions" }));
		await waitFor(() =>
			expect(document.activeElement).toBe(rowButton(/Before a large deletion/)),
		);
		// The arrow of the header steps back too: from the list to the page.
		await userEvent.click(
			screen.getByRole("button", { name: "Back to the page" }),
		);
		expect(screen.queryByRole("region", { name: "History" })).toBeNull();
		expect(screen.getByTestId("editor").closest("[hidden]")).toBeNull();
	});
});

describe("keeping and restoring", () => {
	const openOld = async () => {
		await openHistory();
		await within(panel()).findByText("Today");
		await userEvent.click(rowButton(/Before a large deletion/));
		await screen.findByTestId("version-page");
	};

	it("keeps a version under a name, and gives the name up again", async () => {
		mount();
		await openOld();
		await userEvent.click(
			screen.getByRole("button", { name: "Keep this version" }),
		);
		const dialog = await screen.findByRole("dialog");
		await userEvent.type(
			within(dialog).getByLabelText("Name"),
			"Before spring",
		);
		await userEvent.click(within(dialog).getByRole("button", { name: "Keep" }));
		expect(await within(panel()).findByText("Before spring")).toBeTruthy();
		expect(api.called("versions.keep")).toEqual([
			{ id: id("old"), name: "Before spring" },
		]);
		await userEvent.click(
			await screen.findByRole("button", { name: "Stop keeping" }),
		);
		await waitFor(() =>
			expect(within(panel()).queryByText("Before spring")).toBeNull(),
		);
	});

	it("offers no Undo when there was nothing on the page to keep", async () => {
		const u = user();
		mount();
		await openOld();
		vi.spyOn(api.versions, "restore").mockResolvedValue({ keptId: null });
		await u.click(screen.getByRole("button", { name: "Restore" }));
		const dialog = await screen.findByRole("dialog");
		await u.click(within(dialog).getByRole("button", { name: "Restore" }));
		await screen.findByText(/^Restored the version of today, /);
		expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
	});

	it("says that no version can be kept of a page nested too deeply", async () => {
		let node: unknown = { text: "deep" };
		for (let i = 0; i < 70; i += 1) node = { type: "p", children: [node] };
		live.value = [node];
		mount([]);
		await openHistory();
		expect(panel().textContent).toContain(
			"This page is nested too deeply, so no version of it can be kept.",
		);
		expect(panel().textContent).not.toContain("neod keeps one while you edit");
	});

	it("copies a version with its pictures, for other programs", async () => {
		const url = "/api/notes/files/abcdefghij12";
		const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(
			async () =>
				({
					ok: true,
					headers: new Headers(),
					blob: async () => new Blob(["png"], { type: "image/png" }),
				}) as unknown as Response,
		);
		const data: Record<string, string> = {};
		document.execCommand = vi.fn(() => {
			const event = new Event("copy", { bubbles: true, cancelable: true });
			const setData = (type: string, value: string) => {
				data[type] = value;
			};
			Object.assign(event, { clipboardData: { setData } });
			document.body.dispatchEvent(event);
			return true;
		});
		const picture = { type: "img", url, children: [{ text: "" }] };
		mount([version("new", { content: [p("see"), picture] })]);
		await openHistory();
		await waitFor(() => expect(fetched).toHaveBeenCalledWith(url));
		await waitFor(async () => {
			await userEvent.click(screen.getByRole("button", { name: "Copy" }));
			expect(data["text/html"]).toContain('src="data:image/png');
		});
		expect(data["text/plain"]).toBe("see\n[Image: picture]");
		fetched.mockRestore();
	});

	it("restores after a question, and undoes it from the message", async () => {
		const u = user();
		mount();
		await openOld();
		await u.click(screen.getByRole("button", { name: "Restore" }));
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain("The page goes back to today, ");
		expect(dialog.textContent).toContain("is kept as a version first");
		expect(api.called("versions.restore")).toHaveLength(0);
		await u.click(within(dialog).getByRole("button", { name: "Restore" }));
		await screen.findByText(/^Restored the version of today, /);
		expect(screen.queryByRole("region", { name: "History" })).toBeNull();
		const keptId = api.versionRows.at(-1)?.id;
		await u.click(screen.getByRole("button", { name: "Undo" }));
		await waitFor(() =>
			expect(api.called("versions.restore")).toEqual([
				{ id: id("old") },
				{ id: keptId },
			]),
		);
		expect(await screen.findByText("Restore undone")).toBeTruthy();
	});

	it("does not promise an undo when nothing is on the page", async () => {
		live.value = [p("")];
		mount();
		await openOld();
		await userEvent.click(screen.getByRole("button", { name: "Restore" }));
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain("The page goes back to today, ");
		expect(dialog.textContent).toContain("Your other devices get the change");
		expect(dialog.textContent).not.toContain("undo");
		expect(dialog.textContent).not.toContain("is kept as a version first");
	});

	it("keeps the question open and says why when the restore fails", async () => {
		mount();
		await openOld();
		await userEvent.click(screen.getByRole("button", { name: "Restore" }));
		const dialog = await screen.findByRole("dialog");
		api.failNext.set("versions.restore", new Error("No such version"));
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Restore" }),
		);
		expect(await within(dialog).findByText("No such version")).toBeTruthy();
	});

	it("offers only looking to someone who may only view", async () => {
		access.notes = "view";
		mount();
		await openOld();
		expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Restore" })).toBeNull();
		expect(
			screen.queryByRole("button", { name: "Keep this version" }),
		).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "Page actions" }));
		expect(screen.queryByText("Move to trash")).toBeNull();
	});
});

describe("a page in the trash", () => {
	const trashed = () => [
		makeNote("spring", { title: "Spring plan", trashedAt: 5 }),
	];

	it("shows its versions to look at only", async () => {
		mount(rows(), {}, trashed());
		await userEvent.click(
			await screen.findByRole("button", { name: "Version history" }),
		);
		await screen.findByTestId("version-page");
		expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();
		for (const name of ["Restore", "Keep this version", "Changes"])
			expect(
				within(screen.getByRole("group", { name: "This version" })).queryByRole(
					"button",
					{ name },
				),
			).toBeNull();
	});

	it("is reached from the trash list", async () => {
		mount(rows(), { noteId: undefined }, trashed());
		await userEvent.click(
			await screen.findByRole("button", { name: /^Trash/ }),
		);
		await userEvent.click(
			screen.getByRole("button", { name: "Version history of Spring plan" }),
		);
		expect(await screen.findByRole("region", { name: "History" })).toBeTruthy();
	});

	it("is reached from the trash also when the address mounts the app again", async () => {
		api = new FakeNotesApi(trashed());
		api.versionRows = rows();
		client = new QueryClient({
			defaultOptions: { queries: { retry: false, gcTime: 0 } },
		});
		render(
			<QueryClientProvider client={client}>
				<ToastProvider>
					<Routed />
				</ToastProvider>
			</QueryClientProvider>,
		);
		await userEvent.click(
			await screen.findByRole("button", { name: /^Trash/ }),
		);
		await userEvent.click(
			screen.getByRole("button", { name: "Version history of Spring plan" }),
		);
		// Past the change of the address.
		await act(() => new Promise((done) => setTimeout(done, 100)));
		expect(await screen.findByRole("region", { name: "History" })).toBeTruthy();
	});

	it("says how many versions go when it is deleted for good", async () => {
		mount(rows(), { noteId: undefined }, trashed());
		await userEvent.click(
			await screen.findByRole("button", { name: /^Trash/ }),
		);
		await userEvent.click(
			screen.getByRole("button", { name: "Delete Spring plan forever" }),
		);
		const dialog = await screen.findByRole("dialog");
		await waitFor(() =>
			expect(dialog.textContent).toContain(
				"tags and 3 kept versions (1 of them named), will be removed",
			),
		);
	});

	it("counts everything below a folder", async () => {
		mount(rows(), { noteId: undefined }, [
			makeNote("box", { kind: "folder", title: "Box", trashedAt: 5 }),
			makeNote("spring", { parentId: id("box"), trashedAt: 5 }),
		]);
		await userEvent.click(
			await screen.findByRole("button", { name: /^Trash/ }),
		);
		await userEvent.click(
			screen.getByRole("button", { name: "Delete Box forever" }),
		);
		const dialog = await screen.findByRole("dialog");
		await waitFor(() =>
			expect(dialog.textContent).toContain("3 kept versions (1 of them named)"),
		);
	});
});

describe("the settings of versions", () => {
	const openSettings = async () => {
		await userEvent.click(
			await screen.findByRole("button", { name: "Notes settings" }),
		);
		return screen.findByRole("group", { name: "Versions" });
	};

	it("shows them with what they use, and says what lowering one does", async () => {
		mount();
		const group = await openSettings();
		const days = within(group).getByLabelText("Then one per day for");
		expect((days as HTMLInputElement).value).toBe("30");
		expect(group.textContent).toContain("38 MB");
		expect(group.textContent).toContain("1,214 versions of 86 pages");
		expect(group.textContent).toContain(
			"2 versions kept by name are never removed",
		);
		await userEvent.clear(days);
		await userEvent.type(days, "7");
		expect(
			within(group).getByText(/Older versions are removed within the hour/),
		).toBeTruthy();
		await userEvent.click(within(group).getByRole("button", { name: "Save" }));
		await waitFor(() => expect(api.versionSettings.dailyDays).toBe(7));
	});

	it("speaks of one version kept by name as one", async () => {
		mount();
		const state = await api.versions.settings();
		vi.spyOn(api.versions, "settings").mockResolvedValue({
			...state,
			named: 1,
		});
		const group = await openSettings();
		expect(group.textContent).toContain(
			"1 version kept by name is never removed",
		);
	});

	it("does not save a number out of range", async () => {
		mount();
		const group = await openSettings();
		const every = within(group).getByLabelText(
			"While you edit, keep one every",
		);
		await userEvent.clear(every);
		await userEvent.type(every, "500");
		expect(
			(within(group).getByRole("button", { name: "Save" }) as HTMLButtonElement)
				.disabled,
		).toBe(true);
		expect(within(group).getByRole("alert").textContent).toContain("1");
	});

	it("cannot be changed by someone who may only view", async () => {
		access.notes = "view";
		mount();
		const group = await openSettings();
		expect(
			(within(group).getByLabelText("Keep all of them for") as HTMLInputElement)
				.disabled,
		).toBe(true);
		expect(within(group).queryByRole("button", { name: "Save" })).toBeNull();
	});
});
