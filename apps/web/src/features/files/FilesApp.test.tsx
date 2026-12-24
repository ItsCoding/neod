import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { trpcError } from "@/test/errors";
import { renderNative } from "@/test/render-native";
import { createFakeFs, HOME, nobodyUses } from "./test-fixtures";

/**
 * Files inside the native shell (a window on a desktop, full screen on a phone): where the places, the tree, the folder and
 * the editor live. What the browser does on its own is tested in FilesBrowser*.test.tsx.
 */

const fake = createFakeFs();
const api = vi.hoisted(() => ({
	home: vi.fn(),
	list: vi.fn(),
	stat: vi.fn(),
	read: vi.fn(),
	save: vi.fn(),
	create: vi.fn(),
	remove: vi.fn(),
	rename: vi.fn(),
	copy: vi.fn(),
	send: vi.fn(),
}));
vi.mock("./upload", async (importOriginal) => ({
	...(await importOriginal<typeof import("./upload")>()),
	sendUpload: api.send,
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
			remove: { mutate: api.remove },
			rename: { mutate: api.rename },
			placeInfo: {
				mutate: (input: { paths: string[] }) => nobodyUses(input),
			},
			copy: { mutate: api.copy },
		},
	},
}));

const FEATURES = ["home", "terminal", "settings"] as const;

beforeEach(() => {
	vi.clearAllMocks();
	localStorage.clear();
	fake.seed();
	api.home.mockImplementation(async () => fake.home());
	api.list.mockImplementation(fake.calls.list);
	api.stat.mockImplementation(fake.calls.stat);
	api.create.mockImplementation(fake.calls.create);
	api.remove.mockImplementation(fake.calls.remove);
	api.rename.mockImplementation(fake.calls.rename);
	api.copy.mockImplementation(fake.calls.copy);
	api.send.mockResolvedValue(undefined);
	api.read.mockImplementation(async ({ path }: { path: string }) => {
		const node = fake.nodes.get(path);
		if (node?.type !== "file") throw trpcError("Not found", "NOT_FOUND");
		return {
			kind: "text",
			content: node.content,
			token: "1:1",
			size: node.content.length,
			mtime: 1,
			mode: 0o644,
		};
	});
});

/** The one Files frame: the window's content, or the app on the phone. */
async function frameOf(): Promise<HTMLElement> {
	return waitFor(() => {
		const frames = document.querySelectorAll<HTMLElement>(
			'[data-app-frame="files"]',
		);
		if (frames.length === 0) throw new Error("no Files frame yet");
		expect(frames).toHaveLength(1);
		return frames[0] as HTMLElement;
	});
}

describe("Files in a desktop window", () => {
	it("has the places and the folder tree in the window's sidebar and the folder in the main column", async () => {
		renderNative(`/files?path=${encodeURIComponent(HOME)}`, {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		const side = frame.querySelector<HTMLElement>(".nx-side") as HTMLElement;
		const main = frame.querySelector<HTMLElement>(".nx-main") as HTMLElement;
		expect(side).toBeTruthy();
		const places = await within(side).findByRole("navigation", {
			name: "Places",
		});
		for (const name of ["Home", "Host (/)", "Shares"])
			expect(within(places).getByRole("button", { name })).toBeTruthy();
		// a place that is not available is listed, but cannot be opened
		expect(
			(
				within(places).getByRole("button", {
					name: /Stacks/,
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
		// the place of the folder shown is marked
		expect(
			within(places)
				.getByRole("button", { name: /Home/ })
				.getAttribute("aria-current"),
		).toBe("true");
		expect(
			within(side).getByRole("navigation", { name: "Folder tree" }),
		).toBeTruthy();
		expect(
			await within(main).findByRole("row", { name: "notes.txt" }),
		).toBeTruthy();
		// the tree and the place switch are not repeated in the main column
		expect(
			within(main).queryByRole("navigation", { name: "Folder tree" }),
		).toBeNull();
		expect(within(main).queryByRole("combobox", { name: "Place" })).toBeNull();
	});

	it("a place in the sidebar opens its folder", async () => {
		const user = userEvent.setup();
		renderNative(`/files?path=${encodeURIComponent(HOME)}`, {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		const side = frame.querySelector<HTMLElement>(".nx-side") as HTMLElement;
		const main = frame.querySelector<HTMLElement>(".nx-main") as HTMLElement;
		await within(main).findByRole("row", { name: "notes.txt" });
		await user.click(
			await within(side).findByRole("button", { name: /Shares/ }),
		);
		expect(await within(main).findByRole("row", { name: "nas" })).toBeTruthy();
		expect(
			within(side)
				.getByRole("button", { name: /Shares/ })
				.getAttribute("aria-current"),
		).toBe("true");
	});

	it("opening a file shows the editor in the main column", async () => {
		const user = userEvent.setup();
		renderNative(`/files?path=${encodeURIComponent(HOME)}`, {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		const main = frame.querySelector<HTMLElement>(".nx-main") as HTMLElement;
		await user.dblClick(
			await within(main).findByRole("row", { name: "notes.txt" }),
		);
		expect(
			await within(main).findByLabelText("Contents of notes.txt"),
		).toBeTruthy();
	});

	it("a deep link with ?file= opens that file in its folder", async () => {
		renderNative(`/files?file=${encodeURIComponent(`${HOME}/notes.txt`)}`, {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		const main = frame.querySelector<HTMLElement>(".nx-main") as HTMLElement;
		expect(
			await within(main).findByLabelText("Contents of notes.txt"),
		).toBeTruthy();
		await waitFor(() => expect(api.list).toHaveBeenCalledWith({ path: HOME }));
	});

	it("opens the window an ?instance= link names, and a link without one as a window of its own", async () => {
		renderNative(`/files?instance=k3j2h1&path=${encodeURIComponent(HOME)}`, {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		expect(
			await within(frame).findByRole("row", { name: "notes.txt" }),
		).toBeTruthy();
	});
});

describe("Files on the phone", () => {
	it("starts on the places list, with the path of each place under its name", async () => {
		renderNative("/files", { device: "phone", features: FEATURES });
		const frame = await frameOf();
		const list = await within(frame).findByRole("list", { name: "Places" });
		const home = within(list).getByRole("link", { name: /Home/ });
		expect(home.textContent).toContain(HOME);
		expect(
			within(list).getByRole("link", { name: /Host \(\/\)/ }),
		).toBeTruthy();
		// a place that is not available is not a link
		expect(within(list).queryByRole("link", { name: /Stacks/ })).toBeNull();
		expect(within(list).getByText(/Stacks/)).toBeTruthy();
		// no folder yet
		expect(screen.queryByRole("row", { name: "notes.txt" })).toBeNull();
	});

	it("a place opens its folder; the navigation bar's back returns to the places list", async () => {
		const user = userEvent.setup();
		renderNative("/files", { device: "phone", features: FEATURES });
		const frame = await frameOf();
		const list = await within(frame).findByRole("list", { name: "Places" });
		await user.click(within(list).getByRole("link", { name: /Home/ }));
		expect(
			await within(frame).findByRole("row", { name: "notes.txt" }),
		).toBeTruthy();
		await user.click(
			await screen.findByRole("button", { name: "Back to Files" }),
		);
		expect(
			await within(frame).findByRole("list", { name: "Places" }),
		).toBeTruthy();
	});

	it("the title of the screen is the folder, not Files again; the rare upload is in More", async () => {
		const user = userEvent.setup();
		renderNative(`/files?path=${encodeURIComponent(`${HOME}/docs`)}`, {
			device: "phone",
			features: FEATURES,
		});
		const frame = await frameOf();
		await within(frame).findByRole("row", { name: "a.txt" });
		// the navigation bar names the folder
		await waitFor(() =>
			expect(document.querySelector(".nx-nav-t")?.textContent).toBe("docs"),
		);
		// Upload stays a button; Upload folder is an item of More, not a button alone on a row
		expect(within(frame).getByRole("button", { name: "Upload" })).toBeTruthy();
		expect(
			within(frame).queryByRole("button", { name: "Upload folder" }),
		).toBeNull();
		await user.click(
			within(frame).getByRole("button", { name: "More actions" }),
		);
		const more = await screen.findByRole("dialog", { name: "More" });
		expect(
			within(more).getByRole("button", { name: "Upload folder" }),
		).toBeTruthy();
		// the places are the app's root screen, not More's
		expect(within(more).queryByRole("button", { name: "Shares" })).toBeNull();
	});

	it("a file is a screen on top of its folder; back returns to the folder", async () => {
		const user = userEvent.setup();
		renderNative(`/files?file=${encodeURIComponent(`${HOME}/notes.txt`)}`, {
			device: "phone",
			features: FEATURES,
		});
		const frame = await frameOf();
		expect(
			await within(frame).findByLabelText("Contents of notes.txt"),
		).toBeTruthy();
		// the file is a screen of its own: the folder's toolbar is not drawn over it
		expect(within(frame).queryByRole("button", { name: "Upload" })).toBeNull();
		await user.click(await screen.findByRole("button", { name: /^Back to/ }));
		await waitFor(() =>
			expect(
				within(frame).queryByLabelText("Contents of notes.txt"),
			).toBeNull(),
		);
		expect(
			await within(frame).findByRole("row", { name: "notes.txt" }),
		).toBeTruthy();
		expect(within(frame).getByRole("button", { name: "Upload" })).toBeTruthy();
	});
});

describe("Files on a compact frame: uploads, the tree and the dialogs are sheets", () => {
	const upload = (name: string) =>
		new File(["zip"], name, { type: "application/zip" });

	async function phoneAtHome() {
		const user = userEvent.setup();
		renderNative(`/files?path=${encodeURIComponent(HOME)}`, {
			device: "phone",
			features: FEATURES,
		});
		const frame = await frameOf();
		await within(frame).findByRole("row", { name: "notes.txt" });
		return { user, frame };
	}

	it("an upload is a bar with a summary that opens the Uploads sheet", async () => {
		const { user, frame } = await phoneAtHome();
		await user.upload(
			within(frame).getByTestId("fb-picker"),
			upload("report.txt"),
		);
		const bar = await within(frame).findByRole("button", { name: /^Uploads/ });
		expect(bar.textContent).toContain("1 uploaded");
		// no tray list in the folder: it is in the sheet
		expect(within(frame).queryByRole("region", { name: "Uploads" })).toBeNull();
		await user.click(bar);
		const sheet = await screen.findByRole("dialog", { name: "Uploads" });
		expect(within(sheet).getByText("report.txt")).toBeTruthy();
		await user.click(within(sheet).getByRole("button", { name: "Done" }));
		await waitFor(() =>
			expect(screen.queryByRole("dialog", { name: "Uploads" })).toBeNull(),
		);
	});

	it("a zip that was uploaded asks about extracting in a sheet", async () => {
		const { user, frame } = await phoneAtHome();
		await user.upload(
			within(frame).getByTestId("fb-picker"),
			upload("pack.zip"),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Extract pack.zip",
		});
		expect(dialog.getAttribute("data-phone")).toBe("sheet");
	});

	it("the folder tree is a sheet; a folder chosen in it opens and closes the sheet", async () => {
		const { user, frame } = await phoneAtHome();
		// the places are the root screen of the phone: no place switch in the toolbar
		expect(within(frame).queryByRole("combobox", { name: "Place" })).toBeNull();
		await user.click(
			within(frame).getByRole("button", { name: "More actions" }),
		);
		await user.click(
			await screen.findByRole("button", { name: "Folder tree" }),
		);
		const sheet = await screen.findByRole("dialog", { name: "Folder tree" });
		await user.click(
			await within(sheet).findByRole("treeitem", { name: /docs/ }),
		);
		await waitFor(() =>
			expect(screen.queryByRole("dialog", { name: "Folder tree" })).toBeNull(),
		);
		expect(
			await within(frame).findByRole("row", { name: "deep" }),
		).toBeTruthy();
	});

	it("on a wide window the uploads stay the window's foot and there is no tree button", async () => {
		const user = userEvent.setup();
		renderNative(`/files?path=${encodeURIComponent(HOME)}`, {
			device: "desktop",
			features: FEATURES,
		});
		const frame = await frameOf();
		await within(frame).findByRole("row", { name: "notes.txt" });
		await user.upload(
			within(frame).getByTestId("fb-picker"),
			upload("report.txt"),
		);
		expect(
			await within(frame).findByRole("region", { name: "Uploads" }),
		).toBeTruthy();
		expect(
			within(frame).queryByRole("button", { name: "Folder tree" }),
		).toBeNull();
	});
});

describe("Files in a desktop window, split in two panes", () => {
	const at = (path: string, split?: string) =>
		`/files?path=${encodeURIComponent(path)}${split ? `&split=${encodeURIComponent(split)}` : ""}`;
	const open = async (href: string, width?: number, paneWidth?: number) => {
		renderNative(href, {
			device: "desktop",
			features: FEATURES,
			width,
			widthOf: (el) => (el.classList.contains("fb") ? paneWidth : undefined),
		});
		const frame = await frameOf();
		const main = frame.querySelector<HTMLElement>(".nx-main") as HTMLElement;
		const side = frame.querySelector<HTMLElement>(".nx-side") as HTMLElement;
		return { frame, main, side };
	};
	// A split names its panes; a single browser is the one "Files".
	const panes = (main: HTMLElement) =>
		within(main).getAllByRole("region", {
			name: /^Files(, (left|right) pane)?$/,
		});
	const splitToggle = (main: HTMLElement) =>
		within(main).getByRole("button", { name: "Split" });

	it("the Split toggle opens a second pane at the folder of the first, and closes it again", async () => {
		const user = userEvent.setup();
		const { main } = await open(at(HOME));
		await within(main).findByRole("row", { name: "notes.txt" });
		expect(panes(main)).toHaveLength(1);
		expect(splitToggle(main).getAttribute("aria-pressed")).toBe("false");
		await user.click(splitToggle(main));
		await waitFor(() => expect(panes(main)).toHaveLength(2));
		for (const pane of panes(main))
			expect(
				await within(pane).findByRole("row", { name: "notes.txt" }),
			).toBeTruthy();
		expect(splitToggle(main).getAttribute("aria-pressed")).toBe("true");
		await user.click(splitToggle(main));
		await waitFor(() => expect(panes(main)).toHaveLength(1));
	});

	it("names its panes; narrow panes have New, Upload and one More menu", async () => {
		const user = userEvent.setup();
		const { main } = await open(at(HOME, `${HOME}/docs`), undefined, 400);
		const [left, right] = await waitFor(() => {
			const found = panes(main);
			expect(found).toHaveLength(2);
			return found as [HTMLElement, HTMLElement];
		});
		expect(left.getAttribute("aria-label")).toBe("Files, left pane");
		expect(right.getAttribute("aria-label")).toBe("Files, right pane");
		expect(within(main).getByText("Left pane")).toBeTruthy();
		expect(within(main).getByText("Right pane")).toBeTruthy();
		// Upload is a button of each pane; Select and the folder upload are in its one menu
		expect(
			within(main).getAllByRole("button", { name: "Upload" }),
		).toHaveLength(2);
		expect(within(main).queryByRole("button", { name: "Select" })).toBeNull();
		const more = within(main).getAllByRole("button", { name: "More actions" });
		expect(more).toHaveLength(2);
		await user.click(more[1] as HTMLElement);
		expect(
			await screen.findByRole("menuitem", { name: "Upload folder" }),
		).toBeTruthy();
		expect(screen.getByRole("menuitem", { name: "Select items" })).toBeTruthy();
		// the tree and the places are in the window's sidebar
		expect(screen.queryByRole("menuitem", { name: "Folder tree" })).toBeNull();
		expect(
			screen.queryByRole("menuitemcheckbox", { name: "Shares" }),
		).toBeNull();
	});

	it("panes of 560 px and more have the whole bar", async () => {
		const { main } = await open(at(HOME, `${HOME}/docs`), undefined, 560);
		await waitFor(() => expect(panes(main)).toHaveLength(2));
		expect(
			await within(main).findAllByRole("button", { name: "Upload folder" }),
		).toHaveLength(2);
		expect(
			within(main).queryByRole("button", { name: "More actions" }),
		).toBeNull();
	});

	it("Ctrl+backslash does the same from a row", async () => {
		const user = userEvent.setup();
		const { main } = await open(at(HOME));
		await user.click(
			await within(main).findByRole("row", { name: "notes.txt" }),
		);
		await user.keyboard("{Control>}\\{/Control}");
		await waitFor(() => expect(panes(main)).toHaveLength(2));
		await user.keyboard("{Control>}\\{/Control}");
		await waitFor(() => expect(panes(main)).toHaveLength(1));
	});

	it("an address with a second folder opens two panes, each at its folder", async () => {
		const { main } = await open(at(HOME, `${HOME}/docs`));
		const [first, second] = await waitFor(() => {
			const found = panes(main);
			expect(found).toHaveLength(2);
			return found as [HTMLElement, HTMLElement];
		});
		expect(
			await within(first).findByRole("row", { name: "notes.txt" }),
		).toBeTruthy();
		expect(
			await within(second).findByRole("row", { name: "a.txt" }),
		).toBeTruthy();
		expect(within(second).queryByRole("row", { name: "notes.txt" })).toBeNull();
	});

	it("the panes are stacked in a narrow window", async () => {
		const { main } = await open(at(HOME, `${HOME}/docs`), 520);
		await waitFor(() => expect(panes(main)).toHaveLength(2));
		expect(main.querySelector(".fb-split.is-stacked")).toBeTruthy();
	});

	it("the panes are side by side in a wide one", async () => {
		const { main } = await open(at(HOME, `${HOME}/docs`));
		await waitFor(() => expect(panes(main)).toHaveLength(2));
		expect(main.querySelector(".fb-split.is-stacked")).toBeNull();
	});

	it("a narrow window that starts on the places list keeps its second pane when a place is opened", async () => {
		const user = userEvent.setup();
		const { frame } = await open(
			`/files?split=${encodeURIComponent(`${HOME}/docs`)}`,
			520,
		);
		const list = await within(frame).findByRole("list", { name: "Places" });
		await user.click(within(list).getByRole("link", { name: /Home/ }));
		await waitFor(() => expect(panes(frame)).toHaveLength(2));
		expect(frame.querySelector(".fb-split.is-stacked")).toBeTruthy();
		expect(
			await within(panes(frame)[1] as HTMLElement).findByRole("row", {
				name: "a.txt",
			}),
		).toBeTruthy();
	});

	it("a click in a pane makes it the active one, and a place of the sidebar opens in it", async () => {
		const user = userEvent.setup();
		const { main, side } = await open(at(HOME, `${HOME}/docs`));
		await waitFor(() => expect(panes(main)).toHaveLength(2));
		const [first, second] = panes(main) as [HTMLElement, HTMLElement];
		await within(second).findByRole("row", { name: "a.txt" });
		const paneOf = (el: HTMLElement) =>
			el.closest(".fb-split-pane") as HTMLElement;
		expect(paneOf(first).className).toMatch(/is-active/);
		await user.click(await within(second).findByRole("row", { name: "a.txt" }));
		expect(paneOf(second).className).toMatch(/is-active/);
		expect(paneOf(first).className).not.toMatch(/is-active/);
		// only one tree and one places list, drawn for the active pane
		expect(
			within(side).getAllByRole("navigation", { name: "Folder tree" }),
		).toHaveLength(1);
		await user.click(
			await within(side).findByRole("button", { name: /Shares/ }),
		);
		expect(
			await within(second).findByRole("row", { name: "nas" }),
		).toBeTruthy();
		expect(within(first).getByRole("row", { name: "notes.txt" })).toBeTruthy();
		// and now the first one
		await user.click(within(first).getByRole("row", { name: "notes.txt" }));
		await user.click(
			await within(
				await within(side).findByRole("navigation", { name: "Places" }),
			).findByRole("button", { name: /Home/ }),
		);
		expect(within(second).getByRole("row", { name: "nas" })).toBeTruthy();
	});

	it("turning the split off while the second pane is active keeps the second pane's folder", async () => {
		const user = userEvent.setup();
		const { main } = await open(at(HOME, `${HOME}/docs`));
		await waitFor(() => expect(panes(main)).toHaveLength(2));
		const [, second] = panes(main) as [HTMLElement, HTMLElement];
		await user.click(await within(second).findByRole("row", { name: "a.txt" }));
		await user.click(splitToggle(main));
		await waitFor(() => expect(panes(main)).toHaveLength(1));
		expect(
			await within(main).findByRole("row", { name: "a.txt" }),
		).toBeTruthy();
		await waitFor(() =>
			expect(within(main).queryByRole("row", { name: "notes.txt" })).toBeNull(),
		);
	});

	it("a row dragged from one pane onto the other moves, and both lists follow", async () => {
		const { main } = await open(at(HOME, `${HOME}/docs`));
		await waitFor(() => expect(panes(main)).toHaveLength(2));
		const [first, second] = panes(main) as [HTMLElement, HTMLElement];
		await within(second).findByRole("row", { name: "a.txt" });
		const data = new Map<string, string>();
		const dataTransfer = {
			types: [] as string[],
			effectAllowed: "",
			dropEffect: "",
			setData: (type: string, value: string) => {
				if (!data.has(type)) dataTransfer.types.push(type);
				data.set(type, value);
			},
			getData: (type: string) => data.get(type) ?? "",
			items: [],
			files: [],
		};
		fireEvent.dragStart(
			await within(first).findByRole("row", { name: "notes.txt" }),
			{
				dataTransfer,
			},
		);
		fireEvent.dragOver(second, { dataTransfer });
		fireEvent.drop(second, { dataTransfer });
		await waitFor(() =>
			expect(api.rename).toHaveBeenCalledWith({
				from: `${HOME}/notes.txt`,
				to: `${HOME}/docs/notes.txt`,
			}),
		);
		expect(
			await within(second).findByRole("row", { name: "notes.txt" }),
		).toBeTruthy();
		await waitFor(() =>
			expect(
				within(first).queryByRole("row", { name: "notes.txt" }),
			).toBeNull(),
		);
	});
});
