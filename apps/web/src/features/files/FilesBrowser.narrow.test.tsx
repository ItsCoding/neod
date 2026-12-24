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
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { Button } from "@/components/ui/button";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { FilesBrowser, type FilesBrowserProps } from "./FilesBrowser";
import { createFakeFs, HOME } from "./test-fixtures";

/**
 * The narrow toolbar, which follows the browser's own width: what it holds, and that nothing is lost when the width crosses
 * 560 px. The frame here is wide throughout (no app host): only the browser's box changes.
 */

const fake = createFakeFs();
const api = vi.hoisted(() => ({
	home: vi.fn(),
	list: vi.fn(),
	stat: vi.fn(),
	read: vi.fn(),
	send: vi.fn(),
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
		},
	},
}));
vi.mock("./upload", async (importOriginal) => ({
	...(await importOriginal<typeof import("./upload")>()),
	sendUpload: api.send,
}));

/** The browser's own width, and a way to change it under a mounted browser. */
let width = 400;
const observers = new Set<() => void>();
const resize = (to: number) =>
	act(() => {
		width = to;
		for (const fire of observers) fire();
	});

beforeEach(() => {
	vi.clearAllMocks();
	localStorage.clear();
	fake.seed();
	width = 400;
	observers.clear();
	vi.stubGlobal(
		"ResizeObserver",
		class {
			private fire: (() => void) | undefined;
			constructor(private readonly cb: ResizeObserverCallback) {}
			observe(target: Element) {
				if (!target.classList.contains("fb")) return;
				this.fire = () =>
					this.cb(
						[
							{
								target,
								contentRect: { width, height: 0 },
							} as ResizeObserverEntry,
						],
						this as unknown as ResizeObserver,
					);
				observers.add(this.fire);
				this.fire();
			}
			unobserve() {}
			disconnect() {
				if (this.fire) observers.delete(this.fire);
			}
		},
	);
	onTestFinished(() => {
		vi.unstubAllGlobals();
	});
	api.home.mockImplementation(async () => fake.home());
	api.list.mockImplementation(fake.calls.list);
	api.stat.mockImplementation(fake.calls.stat);
	api.send.mockResolvedValue(undefined);
	api.read.mockResolvedValue({
		kind: "text",
		content: "line one\n",
		token: "1:9",
		size: 9,
		mtime: 1,
		mode: 0o644,
	});
});

function mount(props: FilesBrowserProps = {}) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	render(
		<QueryClientProvider client={queryClient}>
			<ToastProvider>
				<ConfirmProvider>
					<FilesBrowser {...props} />
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
	return userEvent.setup();
}

const row = (name: string) => screen.findByRole("row", { name });
const bar = () => document.querySelector(".fb-bar") as HTMLElement;
const inBar = () => within(bar());
const button = (name: string) => inBar().getByRole("button", { name });
const queryButton = (name: string) => inBar().queryByRole("button", { name });
/** What the bar's controls are called, in the order the keyboard meets them (the crumbs left out). */
const barNames = () =>
	[...bar().querySelectorAll<HTMLElement>("button, select")]
		.filter((el) => !el.closest(".fb-crumbs"))
		.map((el) => el.getAttribute("aria-label") ?? el.textContent ?? "");
const openMore = async (user: ReturnType<typeof userEvent.setup>) => {
	await user.click(button("More actions"));
	return screen.findByRole("menu");
};
/** The items in their order, the on-or-off one (`menuitemcheckbox`) among them. */
const itemNames = (menu: HTMLElement) =>
	[...menu.querySelectorAll('[role^="menuitem"]')].map(
		(item) => item.textContent,
	);

const PROPS: FilesBrowserProps = {
	onOpenInTerminal: () => {},
	barExtra: <Button size="sm">Split</Button>,
};

describe("the narrow toolbar", () => {
	it("is Up, Refresh, the path, then Split, New, Upload, More, and none of them is primary", async () => {
		mount(PROPS);
		await row("notes.txt");
		expect(barNames()).toEqual([
			"Parent folder",
			"Refresh",
			// beside the path, as it is on the wide bar
			"Copy path",
			"Split",
			"New",
			"Upload",
			"More actions",
		]);
		expect(button("More actions").textContent).toBe("More");
		expect(bar().querySelector(".btn-primary")).toBeNull();
		// the path is on the first row, the buttons on the second
		const crumbs = inBar().getByRole("navigation", { name: "Path" });
		const line = bar().querySelector(".fb-bar-break") as HTMLElement;
		expect(
			crumbs.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
		expect(
			line.compareDocumentPosition(button("New")) &
				Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
	});

	it("New holds the two new items; More holds the rest, with the places at its end", async () => {
		const user = mount(PROPS);
		await row("notes.txt");
		await user.click(button("New"));
		expect(itemNames(await screen.findByRole("menu"))).toEqual([
			"New file",
			"New folder",
		]);
		await user.keyboard("{Escape}");
		expect(itemNames(await openMore(user))).toEqual([
			"Select items",
			"Show hidden files",
			"Folder tree",
			"Go to folder…",
			"Upload folder",
			"Open this folder in the terminal",
			"Home",
			"Host (/)",
			"Shares",
			"Stacks",
		]);
		await user.click(screen.getByRole("menuitemcheckbox", { name: "Shares" }));
		expect(await row("nas")).toBeTruthy();
	});

	it("says which place is the open one", async () => {
		const user = mount();
		await row("notes.txt");
		const menu = await openMore(user);
		const checked = (name: string) =>
			within(menu)
				.getByRole("menuitemcheckbox", { name })
				.getAttribute("aria-checked");
		expect(checked("Home")).toBe("true");
		expect(checked("Host (/)")).toBe("false");
		expect(checked("Shares")).toBe("false");
	});

	it("shows select mode on the More button, which the Select button showed", async () => {
		const user = mount();
		await row("notes.txt");
		const more = button("More actions");
		expect(more.classList.contains("btn-primary")).toBe(false);
		await openMore(user);
		await user.click(screen.getByRole("menuitem", { name: "Select items" }));
		expect(button("More actions, selecting items")).toBe(more);
		expect(more.classList.contains("btn-primary")).toBe(true);
		expect(more.textContent).toBe("More");
		// not while a file is open: nothing is selected there
		await user.dblClick(await row("notes.txt"));
		await screen.findByLabelText("Contents of notes.txt");
		expect(button("More actions")).toBe(more);
		expect(more.classList.contains("btn-primary")).toBe(false);
		await user.click(screen.getByRole("button", { name: "Close the editor" }));
		await row("notes.txt");
		expect(button("More actions, selecting items")).toBe(more);
		await user.click(more);
		await user.click(
			await screen.findByRole("menuitem", { name: "Stop selecting" }),
		);
		expect(button("More actions")).toBe(more);
		expect(more.classList.contains("btn-primary")).toBe(false);
	});

	it("offers no places where the host offers no switch between them", async () => {
		const user = mount({ placeSwitch: false });
		await row("notes.txt");
		expect(itemNames(await openMore(user))).not.toContain("Shares");
		await user.keyboard("{Escape}");
		await resize(900);
		expect(inBar().queryByRole("combobox", { name: "Place" })).toBeNull();
	});

	it("reaches every control of the wide bar", async () => {
		width = 900;
		const user = mount(PROPS);
		await row("notes.txt");
		const wide = barNames();
		// read off the wide bar itself: a control added there and forgotten here fails this test
		expect(wide.length).toBeGreaterThan(8);
		await resize(400);
		const narrow = [...barNames(), ...itemNames(await openMore(user))];
		/** Where the narrow bar calls a control something else. */
		const renamed: Record<string, string[]> = {
			Place: ["Home", "Host (/)", "Shares", "Stacks"],
			Select: ["Select items"],
		};
		for (const name of wide)
			for (const expected of renamed[name] ?? [name])
				expect(narrow, name).toContain(expected);
	});

	it("'Show hidden files' is a checked item", async () => {
		const user = mount();
		await row("notes.txt");
		let menu = await openMore(user);
		const item = () =>
			within(menu).getByRole("menuitemcheckbox", {
				name: "Show hidden files",
			});
		expect(item().getAttribute("aria-checked")).toBe("false");
		expect(item().querySelector(".menu-check")).toBeNull();
		await user.click(item());
		expect(await row(".profile")).toBeTruthy();
		menu = await openMore(user);
		expect(item().getAttribute("aria-checked")).toBe("true");
		expect(item().querySelector(".menu-check")).toBeTruthy();
	});

	it("'Folder tree' opens the sheet, and a folder chosen in it closes it", async () => {
		const user = mount();
		await row("notes.txt");
		// the tree is not beside the list as well
		expect(
			screen.queryByRole("navigation", { name: "Folder tree" }),
		).toBeNull();
		await openMore(user);
		await user.click(screen.getByRole("menuitem", { name: "Folder tree" }));
		const sheet = await screen.findByRole("dialog", { name: "Folder tree" });
		await user.click(
			await within(sheet).findByRole("treeitem", { name: /docs/ }),
		);
		await waitFor(() =>
			expect(screen.queryByRole("dialog", { name: "Folder tree" })).toBeNull(),
		);
		expect(await row("a.txt")).toBeTruthy();
	});

	it("'Go to folder…' leaves the field open with the focus in it", async () => {
		const user = mount();
		await row("notes.txt");
		await openMore(user);
		await user.click(screen.getByRole("menuitem", { name: "Go to folder…" }));
		const field = await inBar().findByRole("combobox", {
			name: "Go to folder",
		});
		// past the menu handing the focus back to its trigger
		await act(() => new Promise((done) => setTimeout(done, 20)));
		expect(document.activeElement).toBe(field);
		await user.clear(field);
		await user.type(field, `${HOME}/docs{Enter}`);
		expect(await row("a.txt")).toBeTruthy();
	});

	it("'Upload folder' opens the folder picker", async () => {
		const user = mount();
		await row("notes.txt");
		const picker = screen.getByTestId("fb-folder-picker");
		const opened = vi.fn();
		picker.addEventListener("click", opened);
		await openMore(user);
		await user.click(screen.getByRole("menuitem", { name: "Upload folder" }));
		expect(opened).toHaveBeenCalled();
	});
});

describe("the width crossing 560 px", () => {
	it("keeps the folder, the ticked items and a running upload", async () => {
		api.send.mockReturnValue(new Promise(() => {}));
		width = 900;
		const user = mount();
		await user.dblClick(await row("docs"));
		await user.click(
			await screen.findByRole("checkbox", { name: "Select a.txt" }),
		);
		await user.upload(
			screen.getByTestId("fb-picker"),
			new File(["x"], "big.iso"),
		);
		const tray = await screen.findByRole("region", { name: "Uploads" });
		for (const to of [559, 560, 320]) {
			await resize(to);
			expect(queryButton("More actions") === null).toBe(to >= 560);
			expect(
				(
					screen.getByRole("checkbox", {
						name: "Select a.txt",
					}) as HTMLInputElement
				).checked,
			).toBe(true);
			expect(screen.getByRole("region", { name: "Uploads" })).toBe(tray);
			expect(tray.textContent).toContain("big.iso");
		}
	});

	it("keeps unsaved text in the editor", async () => {
		width = 900;
		const user = mount();
		await user.dblClick(await row("notes.txt"));
		const editor = await screen.findByLabelText("Contents of notes.txt");
		await user.type(editor, "more");
		await resize(400);
		expect(screen.getByLabelText("Contents of notes.txt")).toBe(editor);
		expect((editor as HTMLTextAreaElement).value).toContain("more");
		// while a file is open the folder's actions are not offered, in More either
		const menu = await openMore(user);
		expect(itemNames(menu)).not.toContain("Select items");
		expect(itemNames(menu)).not.toContain("Upload folder");
		expect(queryButton("Upload")).toBeNull();
	});

	it("leaves the focus on a control both bars have", async () => {
		width = 900;
		mount();
		await row("notes.txt");
		const refresh = button("Refresh");
		act(() => refresh.focus());
		await resize(400);
		expect(document.activeElement).toBe(refresh);
		await resize(900);
		expect(document.activeElement).toBe(refresh);
	});

	it("moves the focus to the control's new place when it moved", async () => {
		width = 900;
		mount();
		await row("notes.txt");
		act(() => button("Go to folder…").focus());
		await resize(400);
		expect(document.activeElement).toBe(button("More actions"));
		await resize(900);
		expect(document.activeElement).toBe(button("Select"));
	});

	it("does not take the focus when it was elsewhere", async () => {
		width = 900;
		mount();
		const target = await row("notes.txt");
		act(() => button("Go to folder…").focus());
		act(() => target.focus());
		await resize(400);
		expect(document.activeElement).toBe(target);
	});

	it("does not take the focus later, after a click on empty space removed the control", async () => {
		width = 900;
		const user = mount();
		await row("notes.txt");
		await user.click(button("Go to folder…"));
		const field = inBar().getByRole("combobox", { name: "Go to folder" });
		expect(document.activeElement).toBe(field);
		// a click on empty space: the field loses the focus to nothing, and goes
		act(() => field.blur());
		expect(
			inBar().queryByRole("combobox", { name: "Go to folder" }),
		).toBeNull();
		await resize(400);
		expect(document.activeElement).toBe(document.body);
	});

	it("closes an open More menu when the bar widens", async () => {
		const user = mount();
		await row("notes.txt");
		await openMore(user);
		await resize(900);
		await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
		expect(document.body.style.pointerEvents).not.toBe("none");
		// and it does not come back open
		await resize(400);
		expect(screen.queryByRole("menu")).toBeNull();
	});

	it("closes the folder tree sheet when the bar widens, for good", async () => {
		const user = mount();
		await row("notes.txt");
		await openMore(user);
		await user.click(screen.getByRole("menuitem", { name: "Folder tree" }));
		await screen.findByRole("dialog", { name: "Folder tree" });
		await resize(900);
		await waitFor(() =>
			expect(screen.queryByRole("dialog", { name: "Folder tree" })).toBeNull(),
		);
		await resize(400);
		expect(screen.queryByRole("dialog", { name: "Folder tree" })).toBeNull();
	});

	it("a box without a width (hidden) keeps the form it had", async () => {
		mount();
		await row("notes.txt");
		await resize(0);
		expect(button("More actions")).toBeTruthy();
		fireEvent(window, new Event("resize"));
		expect(queryButton("Select")).toBeNull();
	});
});
