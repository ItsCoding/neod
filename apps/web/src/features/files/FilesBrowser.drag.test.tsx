import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createEvent,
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
import { encodeMove, MOVE_TYPE, startDrag } from "./drag";
import { FilesBrowser } from "./FilesBrowser";
import { type FilesTarget, FilesTargetProvider } from "./target";
import { createFakeFs, HOME, nobodyUses } from "./test-fixtures";

const VM_UUID = "1f0e9b2a-4c3d-4e5f-8a9b-0c1d2e3f4a5b";
const VM: FilesTarget & { kind: "machine" } = {
	kind: "machine",
	machineId: VM_UUID,
	machine: "vm",
	account: "user",
};
/** What a drag of its rows says about them. */
const VM_MARK = `machine:${VM_UUID}`;

const fake = createFakeFs();
const api = vi.hoisted(() => ({
	home: vi.fn(),
	list: vi.fn(),
	stat: vi.fn(),
	rename: vi.fn(),
	copy: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		auth: { confirm: { mutate: vi.fn() } },
		totp: { status: { query: vi.fn() } },
		files: {
			home: { query: api.home },
			list: { query: api.list },
			stat: { query: api.stat },
			rename: { mutate: api.rename },
			placeInfo: {
				mutate: (input: { paths: string[] }) => nobodyUses(input),
			},
			copy: { mutate: api.copy },
		},
	},
}));

beforeEach(() => {
	vi.clearAllMocks();
	fake.seed();
	api.home.mockImplementation(async () => fake.home());
	api.list.mockImplementation(fake.calls.list);
	api.stat.mockImplementation(fake.calls.stat);
	api.rename.mockImplementation(fake.calls.rename);
	api.copy.mockImplementation(fake.calls.copy);
});
afterEach(() => vi.restoreAllMocks());

function renderBrowser(target: FilesTarget | null = null, path?: string) {
	return renderPanes(target, [path]);
}

/** Browsers side by side on one query cache, as the panes of a split window or two windows have it. */
function renderPanes(
	target: FilesTarget | null,
	paths: (string | undefined)[],
) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return render(
		<QueryClientProvider client={queryClient}>
			<ToastProvider>
				<ConfirmProvider>
					<FilesTargetProvider target={target}>
						{paths.map((path, index) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: a fixed list of panes
							<FilesBrowser key={index} initialPath={path} />
						))}
					</FilesTargetProvider>
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
}

/** A DataTransfer that remembers what was put on it, as one drag does across its events. */
const transfer = (data: Record<string, string> = {}) => {
	const types: string[] = [];
	const held = new Map<string, string>();
	const put = (type: string, value: string) => {
		if (!held.has(type)) types.push(type);
		held.set(type, value);
	};
	for (const [type, value] of Object.entries(data)) put(type, value);
	return {
		types,
		effectAllowed: "",
		dropEffect: "",
		setData: put,
		getData: (type: string) => held.get(type) ?? "",
		items: [],
		files: [],
	};
};
const row = (name: string) => screen.findByRole("row", { name });
const crumb = (name: string) => screen.getByRole("button", { name });

async function drag(from: string, onto: HTMLElement) {
	const dataTransfer = transfer();
	fireEvent.dragStart(await row(from), { dataTransfer });
	fireEvent.dragOver(onto, { dataTransfer });
	fireEvent.drop(onto, { dataTransfer });
}

describe("dragging items to move them", () => {
	it("a row dropped on a folder row moves into that folder", async () => {
		renderBrowser();
		await drag("notes.txt", await row("target"));
		await waitFor(() =>
			expect(api.rename).toHaveBeenCalledWith({
				from: `${HOME}/notes.txt`,
				to: `${HOME}/target/notes.txt`,
			}),
		);
		expect(await screen.findByText("Moved 1 item")).toBeTruthy();
		await waitFor(() =>
			expect(screen.queryByRole("row", { name: "notes.txt" })).toBeNull(),
		);
	});

	it("highlights the folder row under the drag, and nothing for a file row", async () => {
		renderBrowser();
		const dataTransfer = transfer();
		fireEvent.dragStart(await row("notes.txt"), { dataTransfer });
		fireEvent.dragOver(await row("target"), { dataTransfer });
		expect((await row("target")).className).toMatch(/is-drop/);
		fireEvent.dragOver(await row("todo.md"), { dataTransfer });
		expect((await row("todo.md")).className).not.toMatch(/is-drop/);
		fireEvent.drop(await row("todo.md"), { dataTransfer });
		expect(api.rename).not.toHaveBeenCalled();
	});

	it("a ticked row takes all ticked rows with it; an unticked row goes alone", async () => {
		const user = userEvent.setup();
		renderBrowser();
		await row("notes.txt");
		await user.click(
			screen.getByRole("checkbox", { name: "Select notes.txt" }),
		);
		await user.click(screen.getByRole("checkbox", { name: "Select todo.md" }));
		await drag("todo.md", await row("target"));
		await waitFor(() => expect(api.rename).toHaveBeenCalledTimes(2));
		expect(api.rename.mock.calls.map((c) => c[0].from).sort()).toEqual([
			`${HOME}/notes.txt`,
			`${HOME}/todo.md`,
		]);
		await screen.findByText("Moved 2 items");
		api.rename.mockClear();
		await drag("photo.bin", await row("empty"));
		await waitFor(() => expect(api.rename).toHaveBeenCalledTimes(1));
	});

	it("a folder cannot be dropped on itself", async () => {
		renderBrowser();
		await drag("target", await row("target"));
		expect(api.rename).not.toHaveBeenCalled();
	});

	it("a row dropped on a crumb moves up to that folder, but not onto the folder it is in", async () => {
		renderBrowser(null, `${HOME}/docs`);
		await row("a.txt");
		await drag("a.txt", crumb("user"));
		await waitFor(() =>
			expect(api.rename).toHaveBeenCalledWith({
				from: `${HOME}/docs/a.txt`,
				to: `${HOME}/a.txt`,
			}),
		);
		api.rename.mockClear();
		await drag("deep", crumb("docs"));
		expect(api.rename).not.toHaveBeenCalled();
	});

	it("says why when a name is taken, and keeps the refused row ticked", async () => {
		fake.nodes.set(`${HOME}/target/notes.txt`, { type: "file", content: "x" });
		renderBrowser();
		await drag("notes.txt", await row("target"));
		const text = await screen.findByText(
			/Moved 0 of 1 item; 1 failed\. notes\.txt: /,
		);
		expect(text.textContent).toMatch(/exists/i);
		expect(
			(
				screen.getByRole("checkbox", {
					name: "Select notes.txt",
				}) as HTMLInputElement
			).checked,
		).toBe(true);
	});

	it("refuses to move between the host's files and the shares, with the reason, and calls nothing", async () => {
		// /mnt/neo/nas is a share (the neo account); its crumb /mnt is the host's (the login account)
		renderBrowser(null, "/mnt/neo/nas");
		await row("song.mp3");
		await drag("song.mp3", crumb("mnt"));
		expect(await screen.findByText(/two different accounts/)).toBeTruthy();
		expect(api.rename).not.toHaveBeenCalled();
		// inside the shares it works
		await drag("song.mp3", crumb("neo"));
		await waitFor(() =>
			expect(api.rename).toHaveBeenCalledWith({
				from: "/mnt/neo/nas/song.mp3",
				to: "/mnt/neo/song.mp3",
			}),
		);
	});

	it("drags that carry files from outside are not mistaken for a move, and a move is not an upload", async () => {
		renderBrowser();
		const target = await row("target");
		fireEvent.dragOver(target, {
			dataTransfer: { types: ["Files"], items: [], files: [] },
		});
		expect(target.className).not.toMatch(/is-drop/);
		const dataTransfer = transfer();
		fireEvent.dragStart(await row("notes.txt"), { dataTransfer });
		fireEvent.dragEnter(screen.getByRole("region", { name: "Files" }), {
			dataTransfer,
		});
		expect(screen.queryByText(/Drop files or folders to upload/)).toBeNull();
	});

	it("rows cannot be dragged in a session that only watches", async () => {
		renderBrowser({ ...VM, readOnly: true });
		const notes = await row("notes.txt");
		expect(notes.getAttribute("draggable")).not.toBe("true");
	});

	it("has no accessibility violations while a row is over a folder", async () => {
		const { container } = renderBrowser();
		const dataTransfer = transfer();
		fireEvent.dragStart(await row("notes.txt"), { dataTransfer });
		fireEvent.dragOver(await row("target"), { dataTransfer });
		expect((await axe(container)).violations).toEqual([]);
	});
});

/**
 * The drag of rows another pane or window started: what its dragstart put on the transfer, and the page's note that a drag
 * is going on (a drop needs both).
 */
const fromElsewhere = (
	dir: string,
	names: string[],
	over: { target?: string; session?: string } = {},
) => {
	startDrag({ pane: "elsewhere", dir, names });
	return forgery(dir, names, over);
};
/** The same data without the drag having started in this page: all a page of another site could make of it, token or not. */
const forgery = (
	dir: string,
	names: string[],
	over: { target?: string; session?: string } = {},
) =>
	transfer({
		[MOVE_TYPE]: encodeMove({
			target: over.target ?? "host",
			dir,
			names,
			...over,
		}),
	});
const panes = () => screen.getAllByRole("region", { name: "Files" });
const inPane = (index: number) => within(panes()[index] as HTMLElement);
/** jsdom has no DragEvent, so the Alt key is put on the event by hand. */
const send = (
	type: "dragOver" | "drop",
	onto: HTMLElement,
	dataTransfer: object,
	altKey = false,
) => {
	const event = createEvent[type](onto, { dataTransfer });
	Object.defineProperty(event, "altKey", { value: altKey });
	fireEvent(onto, event);
};
const drop = (onto: HTMLElement, dataTransfer: object, altKey = false) => {
	send("dragOver", onto, dataTransfer, altKey);
	send("drop", onto, dataTransfer, altKey);
};

describe("dropping rows that another pane or window dragged", () => {
	it("the payload says where the rows come from: a drag start puts it on the transfer", async () => {
		renderBrowser(null, `${HOME}/docs`);
		const dataTransfer = transfer();
		fireEvent.dragStart(await row("a.txt"), { dataTransfer });
		expect(dataTransfer.effectAllowed).toBe("copyMove");
		expect(JSON.parse(dataTransfer.getData(MOVE_TYPE))).toEqual({
			v: 1,
			page: expect.stringMatching(/^[0-9a-f]{32}$/),
			target: "host",
			dir: `${HOME}/docs`,
			names: ["a.txt"],
		});
	});

	it("rows of another folder dropped on the list move into the folder shown, and both lists read again", async () => {
		renderPanes(null, [HOME, `${HOME}/docs`]);
		await inPane(0).findByRole("row", { name: "notes.txt" });
		await inPane(1).findByRole("row", { name: "a.txt" });
		// pane B's rows are dragged onto pane A's list
		drop(panes()[0] as HTMLElement, fromElsewhere(`${HOME}/docs`, ["a.txt"]));
		await waitFor(() =>
			expect(api.rename).toHaveBeenCalledWith({
				from: `${HOME}/docs/a.txt`,
				to: `${HOME}/a.txt`,
			}),
		);
		expect(await screen.findByText("Moved 1 item")).toBeTruthy();
		await inPane(0).findByRole("row", { name: "a.txt" });
		await waitFor(() =>
			expect(inPane(1).queryByRole("row", { name: "a.txt" })).toBeNull(),
		);
	});

	it("highlights the list while rows are over it, and not while they are over a folder row", async () => {
		renderBrowser();
		await row("notes.txt");
		const list = screen.getByRole("region", { name: "Files" });
		const dataTransfer = fromElsewhere(`${HOME}/docs`, ["a.txt"]);
		fireEvent.dragOver(list, { dataTransfer });
		expect(list.className).toMatch(/is-over/);
		fireEvent.dragOver(await row("target"), { dataTransfer });
		expect((await row("target")).className).toMatch(/is-drop/);
		expect(list.className).not.toMatch(/is-over/);
		fireEvent.dragLeave(list, { relatedTarget: document.body });
		expect(list.className).not.toMatch(/is-over/);
	});

	it("with Alt held at the drop the rows are copied; the cursor says so", async () => {
		renderPanes(null, [HOME, `${HOME}/docs`]);
		await inPane(0).findByRole("row", { name: "notes.txt" });
		const dataTransfer = fromElsewhere(`${HOME}/docs`, ["a.txt"]);
		send("dragOver", panes()[0] as HTMLElement, dataTransfer, true);
		expect(dataTransfer.dropEffect).toBe("copy");
		send("drop", panes()[0] as HTMLElement, dataTransfer, true);
		await waitFor(() =>
			expect(api.copy).toHaveBeenCalledWith({
				from: `${HOME}/docs/a.txt`,
				to: `${HOME}/a.txt`,
			}),
		);
		expect(api.rename).not.toHaveBeenCalled();
		expect(await screen.findByText("Copied 1 item")).toBeTruthy();
		// a copy leaves the original where it is
		expect(inPane(1).getByRole("row", { name: "a.txt" })).toBeTruthy();
		await inPane(0).findByRole("row", { name: "a.txt" });
		const plain = fromElsewhere(`${HOME}/docs`, ["a.txt"]);
		fireEvent.dragOver(panes()[0] as HTMLElement, { dataTransfer: plain });
		expect(plain.dropEffect).toBe("move");
	});

	it("Alt inside one pane copies beside the original under a new name", async () => {
		renderBrowser();
		await row("notes.txt");
		drop(
			screen.getByRole("region", { name: "Files" }),
			fromElsewhere(HOME, ["notes.txt"]),
			true,
		);
		await waitFor(() =>
			expect(api.copy).toHaveBeenCalledWith({
				from: `${HOME}/notes.txt`,
				to: `${HOME}/notes copy.txt`,
			}),
		);
		await row("notes copy.txt");
	});

	it("a drop on the folder the rows are already in does nothing", async () => {
		renderBrowser();
		await row("notes.txt");
		drop(
			screen.getByRole("region", { name: "Files" }),
			fromElsewhere(HOME, ["notes.txt"]),
		);
		await new Promise((r) => setTimeout(r, 20));
		expect(api.rename).not.toHaveBeenCalled();
		expect(api.copy).not.toHaveBeenCalled();
	});

	it("rows of another pane dropped on a folder row go into that folder", async () => {
		renderPanes(null, [HOME, `${HOME}/docs`]);
		await inPane(0).findByRole("row", { name: "target" });
		drop(
			await inPane(0).findByRole("row", { name: "target" }),
			fromElsewhere(`${HOME}/docs`, ["a.txt"]),
		);
		await waitFor(() =>
			expect(api.rename).toHaveBeenCalledWith({
				from: `${HOME}/docs/a.txt`,
				to: `${HOME}/target/a.txt`,
			}),
		);
	});

	it("rows of another pane dropped on a crumb go into that folder", async () => {
		renderPanes(null, [`${HOME}/docs`, `${HOME}/empty`]);
		await inPane(0).findByRole("row", { name: "a.txt" });
		await inPane(1).findByText("This folder is empty");
		drop(
			within(
				document.querySelectorAll(".fb-crumbs")[1] as HTMLElement,
			).getByRole("button", { name: "user" }),
			fromElsewhere(`${HOME}/docs`, ["a.txt"]),
		);
		await waitFor(() =>
			expect(api.rename).toHaveBeenCalledWith({
				from: `${HOME}/docs/a.txt`,
				to: `${HOME}/a.txt`,
			}),
		);
	});

	it("refuses rows of another machine, or of the host, with the reason, and calls nothing", async () => {
		renderBrowser();
		await row("notes.txt");
		const list = screen.getByRole("region", { name: "Files" });
		drop(
			list,
			fromElsewhere("/home/dev", ["x.sh"], {
				target: "vm-web",
				session: "k3j2h1a9b0",
			}),
		);
		expect(
			await screen.findByText(
				"Items can only be moved between folders of the same machine.",
			),
		).toBeTruthy();
		expect(api.rename).not.toHaveBeenCalled();
		expect(api.copy).not.toHaveBeenCalled();
	});

	it("refuses a folder dropped into itself or its own subfolder, and calls nothing", async () => {
		renderBrowser(null, `${HOME}/docs/deep`);
		await screen.findByText("This folder is empty");
		drop(
			screen.getByRole("region", { name: "Files" }),
			fromElsewhere(HOME, ["docs"]),
		);
		expect(
			await screen.findByText("A folder cannot go into itself."),
		).toBeTruthy();
		expect(api.rename).not.toHaveBeenCalled();
	});

	it("refuses to move between the host's files and the shares, as before", async () => {
		renderBrowser(null, "/mnt/neo/nas");
		await row("song.mp3");
		drop(
			screen.getByRole("region", { name: "Files" }),
			fromElsewhere(HOME, ["notes.txt"]),
		);
		expect(await screen.findByText(/two different accounts/)).toBeTruthy();
		expect(api.rename).not.toHaveBeenCalled();
	});

	it("refuses a drop into a read-only pane, with its message", async () => {
		renderBrowser({ ...VM, readOnly: true });
		await row("notes.txt");
		drop(
			screen.getByRole("region", { name: "Files" }),
			fromElsewhere(HOME, ["notes.txt"], { target: VM_MARK }),
		);
		expect(
			await screen.findByText(/only watches the terminal session/),
		).toBeTruthy();
		expect(api.rename).not.toHaveBeenCalled();
	});

	it("ignores a drop whose data is not ours: nothing moves, nothing uploads", async () => {
		renderBrowser();
		await row("notes.txt");
		for (const data of ["", "notes.txt", "{}", '{"v":2}']) {
			drop(
				screen.getByRole("region", { name: "Files" }),
				transfer({ [MOVE_TYPE]: data }),
			);
		}
		await new Promise((r) => setTimeout(r, 20));
		expect(api.rename).not.toHaveBeenCalled();
		expect(api.copy).not.toHaveBeenCalled();
		expect(screen.queryByText(/Moved|Copied/)).toBeNull();
	});

	it("rows from a drag that is not one of ours are not taken, and files from outside still show the upload target", async () => {
		renderBrowser();
		await row("notes.txt");
		const list = screen.getByRole("region", { name: "Files" });
		fireEvent.dragEnter(list, {
			dataTransfer: { types: ["Files"], items: [], files: [] },
		});
		expect(
			await screen.findByText(/Drop files or folders to upload to/),
		).toBeTruthy();
		expect(list.className).not.toMatch(/is-over/);
	});

	it("the rows that stay after a refusal stay ticked in the pane they came from", async () => {
		fake.nodes.set(`${HOME}/docs/notes.txt`, { type: "file", content: "x" });
		const user = userEvent.setup();
		renderPanes(null, [HOME, `${HOME}/docs`]);
		await inPane(0).findByRole("row", { name: "notes.txt" });
		await user.click(
			inPane(0).getByRole("checkbox", { name: "Select notes.txt" }),
		);
		// pane A's ticked row is dragged onto pane B's list, where the name is taken
		const dataTransfer = transfer();
		fireEvent.dragStart(
			await inPane(0).findByRole("row", { name: "notes.txt" }),
			{
				dataTransfer,
			},
		);
		drop(panes()[1] as HTMLElement, dataTransfer);
		await screen.findByText(/Moved 0 of 1 item; 1 failed\. notes\.txt: /);
		expect(
			(
				inPane(0).getByRole("checkbox", {
					name: "Select notes.txt",
				}) as HTMLInputElement
			).checked,
		).toBe(true);
	});

	it("rows that moved away are no longer ticked in the pane they came from", async () => {
		const user = userEvent.setup();
		renderPanes(null, [HOME, `${HOME}/docs`]);
		await inPane(0).findByRole("row", { name: "notes.txt" });
		await user.click(
			inPane(0).getByRole("checkbox", { name: "Select notes.txt" }),
		);
		const dataTransfer = transfer();
		fireEvent.dragStart(
			await inPane(0).findByRole("row", { name: "notes.txt" }),
			{
				dataTransfer,
			},
		);
		drop(panes()[1] as HTMLElement, dataTransfer);
		await inPane(1).findByRole("row", { name: "notes.txt" });
		await waitFor(() =>
			expect(inPane(0).queryByRole("row", { name: "notes.txt" })).toBeNull(),
		);
		expect(screen.queryByText(/selected|ticked/i)).toBeNull();
	});

	it("a drag that did not start in this page is ignored, even when it is well formed: nothing moves", async () => {
		renderBrowser();
		await row("notes.txt");
		// what a page of another site can put on a drag: our type, a plausible payload, no token of ours
		const foreign = transfer({
			[MOVE_TYPE]: JSON.stringify({
				v: 1,
				target: "host",
				dir: `${HOME}/docs`,
				names: ["a.txt"],
			}),
		});
		drop(screen.getByRole("region", { name: "Files" }), foreign);
		drop(await row("target"), foreign);
		await new Promise((r) => setTimeout(r, 20));
		expect(api.rename).not.toHaveBeenCalled();
		expect(api.copy).not.toHaveBeenCalled();
	});

	it("a payload with this page's token is not enough: a drag has to have started in this page, from that folder and with those names", async () => {
		renderBrowser();
		await row("notes.txt");
		const list = screen.getByRole("region", { name: "Files" });
		// the token leaked (a neo row was dropped on another site), no drag going on here
		drop(list, forgery(`${HOME}/docs`, ["a.txt"]));
		// a drag going on, but not the one the payload describes
		startDrag({ pane: "elsewhere", dir: `${HOME}/docs`, names: ["a.txt"] });
		drop(list, forgery(`${HOME}/docs`, ["deep"]));
		startDrag({ pane: "elsewhere", dir: `${HOME}/docs`, names: ["a.txt"] });
		drop(list, forgery(HOME, ["a.txt"]));
		await new Promise((r) => setTimeout(r, 20));
		expect(api.rename).not.toHaveBeenCalled();
		expect(api.copy).not.toHaveBeenCalled();
		// the real thing still works
		drop(list, fromElsewhere(`${HOME}/docs`, ["a.txt"]));
		await waitFor(() => expect(api.rename).toHaveBeenCalledTimes(1));
	});

	// the rows of a window opened from a terminal session and of one opened from the sidebar say the same machine
	it("a pane of a machine renames by its UUID when the rows come from the same machine", async () => {
		renderBrowser(VM);
		await row("notes.txt");
		drop(
			screen.getByRole("region", { name: "Files" }),
			fromElsewhere(`${HOME}/docs`, ["a.txt"], { target: VM_MARK }),
		);
		await waitFor(() =>
			expect(api.rename).toHaveBeenCalledWith({
				from: `${HOME}/docs/a.txt`,
				to: `${HOME}/a.txt`,
				machine: VM_UUID,
			}),
		);
	});

	it("a read-only pane takes the drop (to say no) but lights up nothing", async () => {
		renderBrowser({ ...VM, readOnly: true });
		await row("notes.txt");
		const list = screen.getByRole("region", { name: "Files" });
		const dataTransfer = fromElsewhere(HOME, ["notes.txt"], {
			target: VM_MARK,
		});
		fireEvent.dragOver(list, { dataTransfer });
		fireEvent.dragOver(await row("target"), { dataTransfer });
		expect(list.className).not.toMatch(/is-over/);
		expect((await row("target")).className).not.toMatch(/is-drop/);
		fireEvent.dragOver(crumb("user"), { dataTransfer });
		expect(crumb("user").className).not.toMatch(/is-drop/);
	});

	it("a folder row that is one of the rows being dragged does not light up, another folder row does", async () => {
		renderBrowser();
		const dataTransfer = transfer();
		fireEvent.dragStart(await row("target"), { dataTransfer });
		fireEvent.dragOver(await row("target"), { dataTransfer });
		expect((await row("target")).className).not.toMatch(/is-drop/);
		fireEvent.dragOver(await row("empty"), { dataTransfer });
		expect((await row("empty")).className).toMatch(/is-drop/);
		fireEvent.dragEnd(await row("target"), { dataTransfer });
	});

	it("after a drop into another pane, the ticks that are cleared are those of the pane the rows came from", async () => {
		const user = userEvent.setup();
		// both panes show the same folder
		renderPanes(null, [HOME, HOME]);
		await inPane(0).findByRole("row", { name: "notes.txt" });
		await inPane(1).findByRole("row", { name: "todo.md" });
		await user.click(
			inPane(0).getByRole("checkbox", { name: "Select notes.txt" }),
		);
		await user.click(
			inPane(1).getByRole("checkbox", { name: "Select todo.md" }),
		);
		const dataTransfer = transfer();
		fireEvent.dragStart(
			await inPane(0).findByRole("row", { name: "notes.txt" }),
			{
				dataTransfer,
			},
		);
		drop(await inPane(1).findByRole("row", { name: "target" }), dataTransfer);
		await screen.findByText("Moved 1 item");
		await waitFor(() =>
			expect(inPane(0).queryByRole("row", { name: "notes.txt" })).toBeNull(),
		);
		// the other pane's own ticks are left alone
		expect(
			(
				inPane(1).getByRole("checkbox", {
					name: "Select todo.md",
				}) as HTMLInputElement
			).checked,
		).toBe(true);
	});
});
