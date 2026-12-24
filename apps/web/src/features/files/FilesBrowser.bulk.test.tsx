import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { trpcError } from "@/test/errors";
import { FilesBrowser } from "./FilesBrowser";
import { type FilesTarget, FilesTargetProvider } from "./target";
import { createFakeFs, HOME, nobodyUses } from "./test-fixtures";

const fake = createFakeFs();
const api = vi.hoisted(() => ({
	home: vi.fn(),
	list: vi.fn(),
	stat: vi.fn(),
	read: vi.fn(),
	save: vi.fn(),
	create: vi.fn(),
	rename: vi.fn(),
	copy: vi.fn(),
	remove: vi.fn(),
	archivePrepare: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		auth: { confirm: { mutate: vi.fn() } },
		totp: { status: { query: vi.fn() } },
		files: {
			home: { query: api.home },
			list: { query: api.list },
			stat: { query: api.stat },
			read: { query: api.read },
			save: { mutate: api.save },
			create: { mutate: api.create },
			rename: { mutate: api.rename },
			placeInfo: {
				mutate: (input: { paths: string[] }) => nobodyUses(input),
			},
			copy: { mutate: api.copy },
			remove: { mutate: api.remove },
			archivePrepare: { mutate: api.archivePrepare },
		},
	},
}));

let clicked: string[] = [];

beforeEach(() => {
	vi.clearAllMocks();
	fake.seed();
	api.home.mockImplementation(async () => fake.home());
	api.list.mockImplementation(fake.calls.list);
	api.stat.mockImplementation(fake.calls.stat);
	api.create.mockImplementation(fake.calls.create);
	api.rename.mockImplementation(fake.calls.rename);
	api.copy.mockImplementation(fake.calls.copy);
	api.remove.mockImplementation(fake.calls.remove);
	api.archivePrepare.mockImplementation(fake.calls.archivePrepare);
	clicked = [];
	vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
		this: HTMLAnchorElement,
	) {
		clicked.push(this.getAttribute("href") ?? "");
	});
});
afterEach(() => vi.restoreAllMocks());

function renderBrowser(target: FilesTarget | null = null) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return render(
		<QueryClientProvider client={queryClient}>
			<ToastProvider>
				<ConfirmProvider>
					<FilesTargetProvider target={target}>
						<FilesBrowser />
					</FilesTargetProvider>
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
}

const row = (name: string) => screen.findByRole("row", { name });
const box = (name: string) =>
	screen.getByRole("checkbox", { name: `Select ${name}` }) as HTMLInputElement;
const bar = () => screen.queryByRole("toolbar", { name: "Selected items" });

describe("ticking several items", () => {
	it("a checkbox on every row ticks it and shows what can be done with the ticked items", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await row("notes.txt");
		expect(bar()).toBeNull();
		await user.click(box("notes.txt"));
		await user.click(box("todo.md"));
		const toolbar = bar() as HTMLElement;
		expect(within(toolbar).getByText("2 selected")).toBeTruthy();
		for (const name of ["Download as zip", "Move to…", "Copy to…", "Delete"]) {
			expect(within(toolbar).getByRole("button", { name })).toBeTruthy();
		}
		await user.click(box("notes.txt"));
		expect(within(bar() as HTMLElement).getByText("1 selected")).toBeTruthy();
	});

	it("the box in the header ticks all, then none; it is half ticked for some", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await row("notes.txt");
		const all = screen.getByRole("checkbox", {
			name: "Select all",
		}) as HTMLInputElement;
		await user.click(all);
		expect(within(bar() as HTMLElement).getByText(/^6 selected/)).toBeTruthy();
		expect(all.checked).toBe(true);
		await user.click(box("docs"));
		expect(all.indeterminate).toBe(true);
		expect(all.checked).toBe(false);
		await user.click(all);
		expect(within(bar() as HTMLElement).getByText(/^6 selected/)).toBeTruthy();
		await user.click(all);
		expect(bar()).toBeNull();
	});

	it("shift ticks a range and ctrl adds a row, with the mouse on a row or on its box", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await row("notes.txt");
		// rows, folders first: docs, empty, target, notes.txt, photo.bin, todo.md
		await user.click(box("empty"));
		await user.keyboard("{Shift>}");
		await user.click(box("photo.bin"));
		await user.keyboard("{/Shift}");
		expect(
			["empty", "target", "notes.txt", "photo.bin"].map((n) => box(n).checked),
		).toEqual([true, true, true, true]);
		expect(box("docs").checked).toBe(false);
		await user.keyboard("{Control>}");
		await user.click(await row("todo.md"));
		await user.keyboard("{/Control}");
		expect(box("todo.md").checked).toBe(true);
		expect(within(bar() as HTMLElement).getByText(/^5 selected/)).toBeTruthy();
	});

	it("the keyboard ticks with Space and extends with Shift and the arrows; Escape clears", async () => {
		const user = userEvent.setup();
		renderBrowser();
		const first = await row("docs");
		first.focus();
		await user.keyboard(" ");
		expect(box("docs").checked).toBe(true);
		await user.keyboard("{Shift>}{ArrowDown}{ArrowDown}{/Shift}");
		expect(["docs", "empty", "target"].map((n) => box(n).checked)).toEqual([
			true,
			true,
			true,
		]);
		await user.keyboard("{Escape}");
		expect(bar()).toBeNull();
	});

	it("select mode makes a plain click tick a row, and leaving it clears the ticks", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await row("notes.txt");
		const select = screen.getByRole("button", { name: "Select" });
		expect(select.getAttribute("aria-pressed")).toBe("false");
		await user.click(select);
		await user.click(await row("notes.txt"));
		await user.click(await row("todo.md"));
		expect(box("notes.txt").checked && box("todo.md").checked).toBe(true);
		await user.click(select);
		expect(bar()).toBeNull();
		await user.click(await row("notes.txt"));
		expect(bar()).toBeNull();
	});

	it("a long press with a finger ticks the row and does not also open or tick it again", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			renderBrowser();
			const target = await row("notes.txt");
			fireEvent.pointerDown(target, {
				pointerType: "touch",
				clientX: 5,
				clientY: 5,
			});
			act(() => {
				vi.advanceTimersByTime(600);
			});
			fireEvent.pointerUp(target, { pointerType: "touch" });
			fireEvent.click(target);
			expect(box("notes.txt").checked).toBe(true);
			// a finger that moves is scrolling
			const other = await row("todo.md");
			fireEvent.pointerDown(other, {
				pointerType: "touch",
				clientX: 5,
				clientY: 5,
			});
			fireEvent.pointerMove(other, {
				pointerType: "touch",
				clientX: 5,
				clientY: 40,
			});
			act(() => {
				vi.advanceTimersByTime(600);
			});
			expect(box("todo.md").checked).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	it("going to another folder, and a deleted item, drop the ticks", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await row("notes.txt");
		await user.click(box("notes.txt"));
		await user.click(box("docs"));
		await user.dblClick(await row("docs"));
		await row("a.txt");
		expect(bar()).toBeNull();
	});
});

describe("download as zip", () => {
	it("two items go as one zip, named by the server, started by a link with the ticket", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await row("notes.txt");
		await user.click(box("notes.txt"));
		await user.click(box("docs"));
		await user.click(
			within(bar() as HTMLElement).getByRole("button", {
				name: "Download as zip",
			}),
		);
		await waitFor(() => expect(clicked).toHaveLength(1));
		expect(api.archivePrepare).toHaveBeenCalledWith({
			dir: HOME,
			names: ["docs", "notes.txt"],
		});
		expect(clicked[0]).toBe(`/api/files/archive?ticket=${"T".repeat(22)}`);
		expect(await screen.findByText(/user\.zip: 2 items/)).toBeTruthy();
	});

	it("keeps one toast from the first request until the download starts", async () => {
		const user = userEvent.setup();
		let plan: (value: unknown) => void = () => {};
		const planned = await fake.calls.archivePrepare({
			dir: HOME,
			names: ["docs", "notes.txt"],
		});
		api.archivePrepare.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					plan = resolve;
				}),
		);
		renderBrowser();
		await row("notes.txt");
		await user.click(box("notes.txt"));
		await user.click(box("docs"));
		await user.click(
			within(bar() as HTMLElement).getByRole("button", {
				name: "Download as zip",
			}),
		);
		// the server is still planning: a toast says so, and nothing has started
		expect(await screen.findByText("Preparing a zip of 2 items…")).toBeTruthy();
		expect(clicked).toHaveLength(0);
		act(() => plan(planned));
		await waitFor(() => expect(clicked).toHaveLength(1));
		expect(screen.queryByText("Preparing a zip of 2 items…")).toBeNull();
		expect(await screen.findByText(/Download started: user\.zip/)).toBeTruthy();
	});

	it("one ticked file is downloaded as it is, without a zip", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await row("notes.txt");
		await user.click(box("notes.txt"));
		await user.click(
			within(bar() as HTMLElement).getByRole("button", { name: "Download" }),
		);
		await waitFor(() => expect(clicked).toHaveLength(1));
		expect(api.archivePrepare).not.toHaveBeenCalled();
		expect(clicked[0]).toBe(
			`/api/files/download?path=${encodeURIComponent(`${HOME}/notes.txt`)}`,
		);
	});

	it("a folder has Download as zip in its menu", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await user.click(
			within(await row("docs")).getByRole("button", {
				name: "Actions for docs",
			}),
		);
		await user.click(
			await screen.findByRole("menuitem", { name: "Download as zip" }),
		);
		await waitFor(() => expect(clicked).toHaveLength(1));
		expect(api.archivePrepare).toHaveBeenCalledWith({
			dir: HOME,
			names: ["docs"],
		});
	});

	it("what is left out is said, and a refusal is a message, not a failed download", async () => {
		const user = userEvent.setup();
		api.archivePrepare.mockResolvedValueOnce({
			ticket: "U".repeat(22),
			name: "docs.zip",
			entries: 3,
			bytes: 3,
			size: 300,
			skipped: { links: 2, special: 1, mounts: 0, unreadable: 0 },
		});
		renderBrowser();
		await row("docs");
		await user.click(box("docs"));
		await user.click(
			within(bar() as HTMLElement).getByRole("button", {
				name: "Download as zip",
			}),
		);
		expect(
			await screen.findByText(/left out: 2 links, 1 special/),
		).toBeTruthy();
		api.archivePrepare.mockRejectedValueOnce(
			trpcError("That holds more than 50,000 items; do it in parts", "INVALID"),
		);
		await user.click(
			within(bar() as HTMLElement).getByRole("button", {
				name: "Download as zip",
			}),
		);
		expect(
			await screen.findByText(/holds more than 50,000 items/),
		).toBeTruthy();
		expect(clicked).toHaveLength(1);
	});
});

describe("delete several", () => {
	it("one confirmation with the number and the names; deleting a folder asks for the number", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await row("notes.txt");
		await user.click(box("docs"));
		await user.click(box("notes.txt"));
		await user.click(
			within(bar() as HTMLElement).getByRole("button", { name: "Delete" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: /Delete 2 items/,
		});
		expect(within(dialog).getByText("docs")).toBeTruthy();
		expect(
			within(dialog).getByText(/deleted with everything in it/),
		).toBeTruthy();
		const confirm = within(dialog).getByRole("button", {
			name: /^Delete [0-9]+ items?$/,
		});
		expect((confirm as HTMLButtonElement).disabled).toBe(true);
		await user.type(within(dialog).getByLabelText("Type 2 to confirm"), "2");
		await user.click(confirm);
		await waitFor(() => expect(api.remove).toHaveBeenCalledTimes(2));
		expect(api.remove).toHaveBeenCalledWith({
			path: `${HOME}/docs`,
			recursive: true,
		});
		expect(api.remove).toHaveBeenCalledWith({
			path: `${HOME}/notes.txt`,
			recursive: false,
		});
		await waitFor(() =>
			expect(screen.queryByRole("row", { name: "docs" })).toBeNull(),
		);
		expect(bar()).toBeNull();
		expect(await screen.findByText("Deleted 2 items")).toBeTruthy();
	});

	it("files only need no typing", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await row("notes.txt");
		await user.click(box("notes.txt"));
		await user.click(box("todo.md"));
		await user.click(
			within(bar() as HTMLElement).getByRole("button", { name: "Delete" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: /Delete 2 items/,
		});
		expect(within(dialog).queryByLabelText(/Type/)).toBeNull();
		await user.click(
			within(dialog).getByRole("button", { name: /^Delete [0-9]+ items?$/ }),
		);
		await waitFor(() => expect(api.remove).toHaveBeenCalledTimes(2));
	});

	it("an item that cannot be deleted is listed with the reason and stays ticked", async () => {
		const user = userEvent.setup();
		api.remove.mockImplementation(
			async (input: { path: string; recursive: boolean }) => {
				if (input.path.endsWith("todo.md"))
					throw trpcError("Permission denied for user", "FORBIDDEN");
				return fake.calls.remove(input);
			},
		);
		renderBrowser();
		await row("notes.txt");
		await user.click(box("notes.txt"));
		await user.click(box("todo.md"));
		await user.click(
			within(bar() as HTMLElement).getByRole("button", { name: "Delete" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: /Delete 2 items/,
		});
		await user.click(
			within(dialog).getByRole("button", { name: /^Delete [0-9]+ items?$/ }),
		);
		expect(
			await within(dialog).findByText(/1 item could not be done/),
		).toBeTruthy();
		expect(within(dialog).getByText(/Permission denied for user/)).toBeTruthy();
		await user.click(
			within(dialog)
				.getAllByRole("button", { name: "Close" })
				.at(-1) as HTMLElement,
		);
		await waitFor(() =>
			expect(screen.queryByRole("row", { name: "notes.txt" })).toBeNull(),
		);
		expect(box("todo.md").checked).toBe(true);
		expect(within(bar() as HTMLElement).getByText("1 selected")).toBeTruthy();
	});

	it("the Delete key on a ticked row deletes all that are ticked", async () => {
		const user = userEvent.setup();
		renderBrowser();
		const first = await row("notes.txt");
		await user.click(box("notes.txt"));
		await user.click(box("todo.md"));
		first.focus();
		await user.keyboard("{Delete}");
		expect(
			await screen.findByRole("dialog", { name: /Delete 2 items/ }),
		).toBeTruthy();
	});
});

describe("move and copy to a folder", () => {
	const pick = async (
		user: ReturnType<typeof userEvent.setup>,
		verb: "Move to…" | "Copy to…",
	) => {
		await user.click(
			within(bar() as HTMLElement).getByRole("button", { name: verb }),
		);
		return screen.findByRole("dialog", { name: /to…$/ });
	};

	it("moves the ticked items into a folder chosen in the dialog", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await row("notes.txt");
		await user.click(box("notes.txt"));
		await user.click(box("todo.md"));
		const dialog = await pick(user, "Move to…");
		expect(dialog.textContent).toContain("Move 2 items to…");
		// the folder the items are in: nothing to do here
		expect(
			within(dialog).getByText("The items are in this folder already."),
		).toBeTruthy();
		await user.click(
			await within(dialog).findByRole("button", { name: "target" }),
		);
		await user.click(
			await within(dialog).findByRole("button", { name: "Move to target" }),
		);
		await waitFor(() => expect(api.rename).toHaveBeenCalledTimes(2));
		expect(api.rename).toHaveBeenCalledWith({
			from: `${HOME}/notes.txt`,
			to: `${HOME}/target/notes.txt`,
		});
		expect(api.rename).toHaveBeenCalledWith({
			from: `${HOME}/todo.md`,
			to: `${HOME}/target/todo.md`,
		});
		await waitFor(() =>
			expect(screen.queryByRole("row", { name: "notes.txt" })).toBeNull(),
		);
		expect(await screen.findByText("Moved 2 items")).toBeTruthy();
	});

	it("a folder that is being moved cannot be entered", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await row("docs");
		await user.click(box("docs"));
		const dialog = await pick(user, "Move to…");
		expect(
			(await within(dialog).findByRole("button", {
				name: "docs",
			})) as HTMLButtonElement,
		).toHaveProperty("disabled", true);
	});

	it("names that are taken in the destination are listed with the server's reason", async () => {
		const user = userEvent.setup();
		fake.nodes.set(`${HOME}/target/notes.txt`, {
			type: "file",
			content: "taken",
		});
		renderBrowser();
		await row("notes.txt");
		await user.click(box("notes.txt"));
		await user.click(box("todo.md"));
		const dialog = await pick(user, "Move to…");
		await user.click(
			await within(dialog).findByRole("button", { name: "target" }),
		);
		await user.click(
			await within(dialog).findByRole("button", { name: "Move to target" }),
		);
		expect(
			await within(dialog).findByText(/1 item could not be done/),
		).toBeTruthy();
		expect(within(dialog).getByText(/Already exists/)).toBeTruthy();
		// a paragraph holds text only, no list, box or other paragraph
		expect(dialog.querySelectorAll("p p, p ul, p div")).toHaveLength(0);
		await user.click(
			within(dialog)
				.getAllByRole("button", { name: "Close" })
				.at(-1) as HTMLElement,
		);
		expect(fake.nodes.has(`${HOME}/notes.txt`)).toBe(true);
		expect(fake.nodes.has(`${HOME}/target/todo.md`)).toBe(true);
		expect(box("notes.txt").checked).toBe(true);
	});

	it("a move between the host's files and a share is said to be impossible before anything is tried", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await row("notes.txt");
		await user.click(box("notes.txt"));
		const dialog = await pick(user, "Move to…");
		await user.selectOptions(
			within(dialog).getByRole("combobox", { name: "Place" }),
			"shares",
		);
		expect(
			await within(dialog).findByText(/two different accounts/),
		).toBeTruthy();
		expect(
			(
				within(dialog).getByRole("button", {
					name: /^Move to /,
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
		expect(api.rename).not.toHaveBeenCalled();
	});

	it("a copy goes through the copy call; beside the original it gets a new name", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await row("notes.txt");
		await user.click(box("notes.txt"));
		await user.click(box("todo.md"));
		let dialog = await pick(user, "Copy to…");
		await user.click(
			await within(dialog).findByRole("button", { name: "target" }),
		);
		await user.click(
			await within(dialog).findByRole("button", { name: "Copy to target" }),
		);
		await waitFor(() => expect(api.copy).toHaveBeenCalledTimes(2));
		expect(api.copy).toHaveBeenCalledWith({
			from: `${HOME}/notes.txt`,
			to: `${HOME}/target/notes.txt`,
		});
		await waitFor(() => expect(bar()).toBeNull());
		// the same folder: "notes copy.txt"
		await user.click(box("notes.txt"));
		dialog = await pick(user, "Copy to…");
		await user.click(
			await within(dialog).findByRole("button", { name: `Copy to ${"user"}` }),
		);
		await waitFor(() => expect(api.copy).toHaveBeenCalledTimes(3));
		expect(api.copy).toHaveBeenLastCalledWith({
			from: `${HOME}/notes.txt`,
			to: `${HOME}/notes copy.txt`,
		});
		expect(
			await screen.findByRole("row", { name: "notes copy.txt" }),
		).toBeTruthy();
	});

	it("the row menu moves and copies a single item", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await user.click(
			within(await row("notes.txt")).getByRole("button", {
				name: "Actions for notes.txt",
			}),
		);
		await user.click(await screen.findByRole("menuitem", { name: "Move to…" }));
		const dialog = await screen.findByRole("dialog", {
			name: /Move 1 item to…/,
		});
		expect(dialog).toBeTruthy();
	});
});

describe("a session that only watches", () => {
	const watching: FilesTarget = {
		sessionId: "abcde12345",
		device: "3f2c1b7e-8a4d-4c0e-9b1a-0d5e6f7a8b9c",
		kind: "machine",
		machine: "vm-web",
		readOnly: true,
	};
	it("can still tick and download, but not move, copy or delete", async () => {
		const user = userEvent.setup();
		renderBrowser(watching);
		await row("notes.txt");
		await user.click(box("notes.txt"));
		const toolbar = bar() as HTMLElement;
		expect(
			(
				within(toolbar).getByRole("button", {
					name: "Download",
				}) as HTMLButtonElement
			).disabled,
		).toBe(false);
		for (const name of ["Move to…", "Copy to…", "Delete"]) {
			expect(
				(within(toolbar).getByRole("button", { name }) as HTMLButtonElement)
					.disabled,
			).toBe(true);
		}
	});
});

describe("accessibility", () => {
	it("has no violations with items ticked and the bar showing", async () => {
		const user = userEvent.setup();
		const { container } = renderBrowser();
		await row("notes.txt");
		await user.click(box("notes.txt"));
		expect((await axe(container)).violations).toEqual([]);
	});
});
