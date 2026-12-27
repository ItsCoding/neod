import type { DropItemView, DropSettings } from "@neo/shared";
import { DEFAULT_DROP_SETTINGS } from "@neo/shared";
import {
	act,
	fireEvent,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderNative } from "@/test/render-native";
import { resetDraft } from "./draft";
import { summaryOf } from "./summary";
import { resetTransfers } from "./transfers";
import type { UploadOptions, UploadSource } from "./upload-client";

// Put something in, say who it is for, see what happened.

const api = vi.hoisted(() => ({
	auth: { confirm: { mutate: vi.fn() } },
	drop: {
		me: { mutate: vi.fn() },
		usage: { query: vi.fn() },
		sendTo: { mutate: vi.fn() },
		devices: { list: { query: vi.fn() } },
		items: {
			list: { query: vi.fn() },
			addText: { mutate: vi.fn() },
			keep: { mutate: vi.fn() },
			remove: { mutate: vi.fn() },
			handouts: { query: vi.fn() },
		},
		settings: { get: { query: vi.fn() } },
		rooms: { list: { query: vi.fn() }, create: { mutate: vi.fn() } },
		links: {
			list: { query: vi.fn() },
			create: { mutate: vi.fn() },
			ahead: { mutate: vi.fn() },
			bundle: { mutate: vi.fn() },
			freezeStatus: { query: vi.fn() },
			revoke: { mutate: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

/** The uploads under way: each is ended by its test. */
const up = vi.hoisted(() => ({
	list: [] as {
		source: UploadSource;
		options: UploadOptions;
		resolve: (item: DropItemView) => void;
		reject: (error: Error) => void;
	}[],
}));
vi.mock("./upload-client", async (original) => ({
	...(await original<typeof import("./upload-client")>()),
	uploadToDrop: (source: UploadSource, options: UploadOptions = {}) =>
		new Promise<DropItemView>((resolve, reject) => {
			up.list.push({ source, options, resolve, reject });
			options.onBegun?.(`u${up.list.length}`);
		}),
}));

const NOW = Date.now();
const DAY = 24 * 60 * 60 * 1000;
const item = (over: Partial<DropItemView> = {}): DropItemView => ({
	id: "i1",
	kind: "file",
	name: "photo.jpg",
	size: 3,
	origin: { by: "owner", deviceId: "d1" },
	createdAt: NOW,
	kept: false,
	expiresAt: null,
	...over,
});
const linkView = (over: Record<string, unknown> = {}) => ({
	id: "l1",
	kind: "download",
	title: "photo.jpg",
	itemId: "i1",
	itemName: "photo.jpg",
	createdAt: NOW,
	expiresAt: NOW + 7 * DAY,
	hasPassword: false,
	capBytes: null,
	usedBytes: 0,
	uses: 0,
	lastUsedAt: null,
	revokedAt: null,
	state: "active",
	canCopy: true,
	...over,
});
const URL_1 = "https://drop.example.test/l/SECRET-TOKEN";

let items: DropItemView[] = [];
let settings: DropSettings = DEFAULT_DROP_SETTINGS;

beforeEach(() => {
	vi.resetAllMocks();
	resetTransfers();
	resetDraft();
	up.list.length = 0;
	localStorage.clear();
	items = [];
	settings = { ...DEFAULT_DROP_SETTINGS, publicHostname: "drop.example.test" };
	api.drop.me.mutate.mockResolvedValue({ id: "d1", name: "Mac" });
	api.drop.usage.query.mockResolvedValue({
		usedBytes: 0,
		quotaBytes: 50 * 2 ** 30,
		encrypted: true,
		encryptionNote: null,
		target: "local",
		unknownFolders: 0,
	});
	api.drop.devices.list.query.mockResolvedValue([
		{ id: "d1", name: "Mac", createdAt: NOW, lastSeenAt: NOW, open: true },
		{ id: "d2", name: "iPhone", createdAt: NOW, lastSeenAt: NOW, open: false },
	]);
	api.drop.items.list.query.mockImplementation(async () => ({
		items,
		nextCursor: null,
	}));
	api.drop.items.remove.mutate.mockResolvedValue({ ok: true });
	api.drop.items.handouts.query.mockResolvedValue({
		copies: [],
		links: [],
		rooms: [],
	});
	api.drop.links.revoke.mutate.mockResolvedValue({ ok: true });
	api.drop.settings.get.query.mockImplementation(async () => settings);
	api.drop.rooms.list.query.mockResolvedValue([]);
	api.drop.links.list.query.mockResolvedValue([]);
	api.drop.sendTo.mutate.mockResolvedValue({ ok: true });
});

async function open() {
	const user = userEvent.setup();
	renderNative("/drop", { device: "desktop", features: ["home"] });
	const win = await screen.findByRole("region", { name: "Drop" });
	await within(win).findByText("Nothing sent yet");
	return { user, win };
}

type User = ReturnType<typeof userEvent.setup>;

const put = (user: User, win: HTMLElement, ...names: string[]) =>
	user.upload(
		within(win).getByLabelText("Choose files"),
		names.map((name) => new File(["abc"], name)),
	);

/** Ends upload `n` with the item it made, which the history has from now on. */
async function finish(n: number, over: Partial<DropItemView> = {}) {
	const made = item({
		id: `i${n}`,
		name: up.list[n - 1]?.source.name,
		...over,
	});
	items = [...items, made];
	await act(async () => up.list[n - 1]?.resolve(made));
}

const card = (win: HTMLElement) =>
	within(win).getByRole("region", { name: "Who is it for" });
const choice = (win: HTMLElement, title: string) =>
	within(card(win)).getByRole("button", { name: new RegExp(`^${title}`) });

describe("who is it for", () => {
	it("is asked as soon as something is put in, with three buttons", async () => {
		const { user, win } = await open();
		await put(user, win, "photo.jpg");
		expect(within(card(win)).getByRole("status").textContent).toMatch(
			/^Uploading 0 %\. You can choose already\./,
		);
		for (const title of [
			"One of my devices",
			"Someone else",
			"Several people",
		]) {
			expect(choice(win, title)).toBeTruthy();
		}
		expect(within(card(win)).queryByRole("radio")).toBeNull();
		await finish(1);
		// choose nothing and it stays: it is in the list already
		expect(
			await within(win).findByRole("button", { name: "Share: photo.jpg" }),
		).toBeTruthy();
		expect(api.drop.links.create.mutate).not.toHaveBeenCalled();
		expect(api.drop.sendTo.mutate).not.toHaveBeenCalled();
	});

	it("stops asking when the page is left, and when the file is taken back", async () => {
		const { user, win } = await open();
		await put(user, win, "photo.jpg");
		await finish(1);
		await user.click(
			await within(win).findByRole("button", { name: "Take back: photo.jpg" }),
		);
		items = [];
		await user.click(
			within(await screen.findByRole("dialog")).getByRole("button", {
				name: "Take back",
			}),
		);
		expect(
			await within(win).findByRole("button", { name: "Add files" }),
		).toBeTruthy();

		await put(user, win, "other.jpg");
		await finish(2);
		await user.click(within(win).getByRole("link", { name: "Drop settings" }));
		await user.click(await screen.findByRole("link", { name: "Drop" }));
		const again = await screen.findByRole("region", { name: "Drop" });
		expect(
			await within(again).findByRole("button", { name: "Add files" }),
		).toBeTruthy();
		expect(
			await within(again).findByRole("button", { name: "Share: other.jpg" }),
		).toBeTruthy();
	});

	it("sends to a device in three steps, all my devices first", async () => {
		const { user, win } = await open();
		await put(user, win, "photo.jpg");
		await finish(1);
		await user.click(choice(win, "One of my devices"));
		const list = within(card(win)).getByRole("group", {
			name: "Which device?",
		});
		expect(
			within(list)
				.getAllByRole("button")
				.map((b) => b.querySelector("b")?.textContent),
		).toEqual(["All my devices", "iPhone"]);
		await user.click(within(list).getByRole("button", { name: /^iPhone/ }));
		await waitFor(() =>
			expect(api.drop.sendTo.mutate).toHaveBeenCalledWith({
				deviceId: "d2",
				itemId: "i1",
			}),
		);
		expect(
			await within(win).findByRole("heading", { name: "Waiting for iPhone" }),
		).toBeTruthy();
		await user.click(
			within(win).getByRole("button", { name: "Send something else" }),
		);
		expect(within(win).getByRole("button", { name: "Add files" })).toBeTruthy();
	});

	it("sends what was chosen while it was still uploading when it is there", async () => {
		const { user, win } = await open();
		await put(user, win, "photo.jpg");
		await user.click(choice(win, "One of my devices"));
		await user.click(
			within(card(win)).getByRole("button", { name: /^iPhone/ }),
		);
		expect(
			within(card(win)).getByText(/It goes to iPhone when it is done\./),
		).toBeTruthy();
		expect(api.drop.sendTo.mutate).not.toHaveBeenCalled();
		await finish(1);
		await waitFor(() =>
			expect(api.drop.sendTo.mutate).toHaveBeenCalledWith({
				deviceId: "d2",
				itemId: "i1",
			}),
		);
	});

	it("makes a link for someone else, only once that was chosen", async () => {
		api.drop.links.create.mutate.mockResolvedValue({
			link: linkView(),
			url: URL_1,
		});
		const { user, win } = await open();
		await put(user, win, "photo.jpg");
		await finish(1);
		api.drop.links.list.query.mockResolvedValue([linkView()]);
		await user.click(choice(win, "Someone else"));
		expect(
			await within(win).findByRole("heading", { name: "Link ready" }),
		).toBeTruthy();
		expect(api.drop.links.create.mutate).toHaveBeenCalledWith({
			kind: "download",
			itemId: "i1",
		});
		expect(
			(within(win).getByRole("textbox", { name: "Link" }) as HTMLInputElement)
				.value,
		).toBe(URL_1);
		expect(within(win).getByRole("button", { name: "Copy link" })).toBeTruthy();
		expect(
			within(win).getByRole("img", { name: "QR code of the link" }),
		).toBeTruthy();
		expect(
			await within(win).findByText("Valid for 7 days, no password."),
		).toBeTruthy();
		expect(within(win).getByRole("button", { name: "Change" })).toBeTruthy();
	});

	it("makes the link of a file that is still uploading at once, and says so", async () => {
		api.drop.links.ahead.mutate.mockResolvedValue({
			link: linkView({ itemId: null, itemName: null, uploading: true }),
			url: URL_1,
		});
		const { user, win } = await open();
		await put(user, win, "photo.jpg");
		await user.click(choice(win, "Someone else"));
		expect(
			await within(win).findByText(/The file is still being uploaded\./),
		).toBeTruthy();
		expect(api.drop.links.ahead.mutate).toHaveBeenCalledWith({
			uploadId: "u1",
		});
		expect(
			(within(win).getByRole("textbox", { name: "Link" }) as HTMLInputElement)
				.value,
		).toBe(URL_1);
		// closing the card leaves the upload running
		await user.click(
			within(win).getByRole("button", { name: "Send something else" }),
		);
		expect(up.list[0]?.options.signal?.aborted).toBe(false);
		expect(
			within(win).getByRole("list", { name: "Uploads" }).textContent,
		).toContain("photo.jpg");
	});

	it("says it on the link's card when the upload stops, and offers to go on where it can", async () => {
		api.drop.links.ahead.mutate.mockResolvedValue({
			link: linkView({ itemId: null, itemName: null, uploading: true }),
			url: URL_1,
		});
		const { user, win } = await open();
		await put(user, win, "photo.jpg");
		await user.click(choice(win, "Someone else"));
		await within(win).findByText(/The file is still being uploaded\./);
		// nothing of it is left on the server: a new upload would not be this link's
		await act(async () =>
			up.list[0]?.reject(new Error("There is not enough room left in Drop")),
		);
		const made = within(win).getByRole("region", { name: "Link ready" });
		expect(within(made).getByRole("alert").textContent).toContain(
			"There is not enough room left in Drop",
		);
		expect(
			within(made).getByText(
				"This link will not work. Take it back and put the file in again.",
			),
		).toBeTruthy();
		expect(
			within(made).queryByRole("button", { name: "Try again" }),
		).toBeNull();
	});

	it("makes one link for several files, and shows how far the copy is", async () => {
		api.drop.links.bundle.mutate.mockResolvedValue({
			state: "running",
			jobId: "j1",
			copiedBytes: 0,
			totalBytes: 6,
		});
		let ready = false;
		api.drop.links.freezeStatus.query.mockImplementation(async () =>
			ready
				? {
						state: "done",
						jobId: "j1",
						created: { link: linkView(), url: URL_1 },
					}
				: { state: "running", jobId: "j1", copiedBytes: 3, totalBytes: 6 },
		);
		const { user, win } = await open();
		await put(user, win, "a.txt", "b.txt");
		expect(within(card(win)).getByText("2 files")).toBeTruthy();
		await user.click(choice(win, "Someone else"));
		await user.click(
			within(card(win)).getByRole("button", {
				name: "Make a link for 2 files",
			}),
		);
		expect(
			within(card(win)).getByText(/The link is made when it is done\./),
		).toBeTruthy();
		await finish(1);
		expect(api.drop.links.bundle.mutate).not.toHaveBeenCalled();
		await finish(2);
		await waitFor(() =>
			expect(api.drop.links.bundle.mutate).toHaveBeenCalledWith({
				itemIds: ["i1", "i2"],
			}),
		);
		expect(
			await within(card(win)).findByText(
				"Copying for the link, 50 %.",
				undefined,
				{ timeout: 3000 },
			),
		).toBeTruthy();
		ready = true;
		expect(
			await within(win).findByRole(
				"heading",
				{ name: "Link ready" },
				{ timeout: 3000 },
			),
		).toBeTruthy();
		expect(api.drop.links.create.mutate).not.toHaveBeenCalled();
	});

	it("makes a room with the files for several people, by keyboard", async () => {
		api.drop.rooms.create.mutate.mockResolvedValue({
			room: { id: "r1", title: "photo" },
			url: "https://drop.example.test/r/ROOM-TOKEN",
		});
		const { user, win } = await open();
		await put(user, win, "photo.jpg");
		await finish(1);
		choice(win, "Several people").focus();
		await user.keyboard("{Enter}");
		expect(
			await within(win).findByRole("heading", { name: "Room ready" }),
		).toBeTruthy();
		expect(api.drop.rooms.create.mutate).toHaveBeenCalledWith({
			title: "photo",
			directAllowed: false,
			itemIds: ["i1"],
		});
		expect(
			within(win).getByRole("button", { name: "Open the room" }),
		).toBeTruthy();
	});

	it("stops what is still uploading with the X, and never deletes a finished file", async () => {
		const { user, win } = await open();
		await put(user, win, "a.txt", "b.txt");
		await finish(1);
		await user.click(
			within(card(win)).getByRole("button", { name: "Stop the upload" }),
		);
		expect(up.list[1]?.options.signal?.aborted).toBe(true);
		expect(within(win).getByRole("button", { name: "Add files" })).toBeTruthy();
		expect(
			await within(win).findByRole("button", { name: "Share: a.txt" }),
		).toBeTruthy();
		expect(api.drop.items.remove.mutate).not.toHaveBeenCalled();
	});

	it("closes the card with the X when everything is there, and the file stays", async () => {
		const { user, win } = await open();
		await put(user, win, "a.txt");
		await finish(1);
		await user.click(within(card(win)).getByRole("button", { name: "Close" }));
		expect(within(win).getByRole("button", { name: "Add files" })).toBeTruthy();
		expect(
			await within(win).findByRole("button", { name: "Share: a.txt" }),
		).toBeTruthy();
		expect(api.drop.items.remove.mutate).not.toHaveBeenCalled();
	});

	it("says where an upload stopped, and tries it again", async () => {
		const { user, win } = await open();
		await put(user, win, "photo.jpg");
		await act(async () =>
			up.list[0]?.reject(new Error("Could not reach the server")),
		);
		expect(within(card(win)).getByRole("alert").textContent).toBe(
			"The upload stopped at 0 %. Could not reach the server",
		);
		await user.click(
			within(card(win)).getByRole("button", { name: "Try again" }),
		);
		expect(up.list).toHaveLength(2);
		await finish(2);
		expect(within(card(win)).queryByRole("alert")).toBeNull();
	});

	it("turns the two choices for others off without a public address, and says how to get one", async () => {
		settings = DEFAULT_DROP_SETTINGS;
		const { user, win } = await open();
		await put(user, win, "photo.jpg");
		await finish(1);
		for (const title of ["Someone else", "Several people"]) {
			expect(choice(win, title).getAttribute("aria-disabled")).toBe("true");
			expect(choice(win, title).textContent).toContain(
				"Needs a public address",
			);
			await user.click(choice(win, title));
		}
		expect(api.drop.links.create.mutate).not.toHaveBeenCalled();
		expect(api.drop.rooms.create.mutate).not.toHaveBeenCalled();
		expect(
			within(card(win)).getByRole("link", { name: "Set it up" }),
		).toBeTruthy();
	});

	it("says a text cannot go by link", async () => {
		api.drop.items.addText.mutate.mockImplementation(async () => {
			const made = item({ id: "t1", kind: "text", name: "hello", size: 5 });
			items = [made];
			return made;
		});
		const { user, win } = await open();
		await user.click(within(win).getByRole("button", { name: "Add text" }));
		await user.keyboard("hello");
		await user.click(within(win).getByRole("button", { name: "Continue" }));
		await waitFor(() => expect(card(win)).toBeTruthy());
		expect(choice(win, "Someone else").textContent).toContain(
			"A text cannot go by link",
		);
		expect(choice(win, "Several people").getAttribute("aria-disabled")).toBe(
			null,
		);
	});
});

describe("Share on a row", () => {
	it("asks the same question, and shows the link", async () => {
		items = [item()];
		api.drop.links.create.mutate.mockResolvedValue({
			link: linkView(),
			url: URL_1,
		});
		const user = userEvent.setup();
		renderNative("/drop", { device: "desktop", features: ["home"] });
		const win = await screen.findByRole("region", { name: "Drop" });
		await user.click(
			await within(win).findByRole("button", { name: "Share: photo.jpg" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Who is it for?",
		});
		await user.click(
			within(dialog).getByRole("button", { name: /^Someone else/ }),
		);
		expect(
			await within(win).findByRole("heading", { name: "Link ready" }),
		).toBeTruthy();
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("is on a guest's file once it is kept, and keeps it out of rooms", async () => {
		items = [
			item({
				origin: { by: "guest", label: "Robin" },
				kept: true,
				name: "beach.jpg",
			}),
		];
		const user = userEvent.setup();
		renderNative("/drop", { device: "desktop", features: ["home"] });
		const win = await screen.findByRole("region", { name: "Drop" });
		await user.click(
			await within(win).findByRole("button", { name: "Share: beach.jpg" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(
			within(dialog).getByRole("button", { name: /^Several people/ })
				.textContent,
		).toContain("A guest's file cannot go into a room");
	});
});

/** An answer the server gave, unlike a request that never arrived. */
const refused = (message: string) =>
	Object.assign(new Error(message), { data: { code: "NOT_FOUND" } });

async function shareDialog(name = "photo.jpg") {
	const user = userEvent.setup();
	renderNative("/drop", { device: "desktop", features: ["home"] });
	const win = await screen.findByRole("region", { name: "Drop" });
	await user.click(
		await within(win).findByRole("button", { name: `Share: ${name}` }),
	);
	const dialog = await screen.findByRole("dialog", { name: "Who is it for?" });
	return { user, win, dialog };
}

const more = (user: User, win: HTMLElement, ...names: string[]) =>
	user.upload(
		within(win).getByLabelText("Choose more files"),
		names.map((name) => new File(["abc"], name)),
	);

describe("a Share that did not work", () => {
	it("stays in its dialog with the reason, and tries again", async () => {
		items = [item()];
		api.drop.links.create.mutate
			.mockRejectedValueOnce(refused("No such item"))
			.mockResolvedValue({ link: linkView(), url: URL_1 });
		const { user, win, dialog } = await shareDialog();
		await user.click(
			within(dialog).getByRole("button", { name: /^Someone else/ }),
		);
		expect((await within(dialog).findByRole("alert")).textContent).toContain(
			"No such item",
		);
		await user.click(within(dialog).getByRole("button", { name: "Try again" }));
		expect(
			await within(win).findByRole("heading", { name: "Link ready" }),
		).toBeTruthy();
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(api.drop.links.create.mutate).toHaveBeenCalledTimes(2);
	});

	it("is said even when the dialog was closed meanwhile", async () => {
		items = [item()];
		let fail!: (error: Error) => void;
		api.drop.links.create.mutate.mockReturnValue(
			new Promise((_, reject) => {
				fail = reject;
			}),
		);
		const { user, dialog } = await shareDialog();
		await user.click(
			within(dialog).getByRole("button", { name: /^Someone else/ }),
		);
		await user.click(within(dialog).getByRole("button", { name: "Close" }));
		await act(async () => fail(refused("No such item")));
		expect(await screen.findByText("No such item")).toBeTruthy();
	});

	it("opens on its first choice", async () => {
		items = [item()];
		const { dialog } = await shareDialog();
		await waitFor(() =>
			expect(document.activeElement).toBe(
				within(dialog).getByRole("button", { name: /^One of my devices/ }),
			),
		);
	});
});

describe("one card, one choice", () => {
	it("adds more to the choice that has not run yet", async () => {
		const { user, win } = await open();
		await put(user, win, "a.jpg");
		await user.click(choice(win, "One of my devices"));
		await user.click(
			within(card(win)).getByRole("button", { name: /^iPhone/ }),
		);
		await more(user, win, "b.jpg");
		expect(within(card(win)).getByText("2 files")).toBeTruthy();
		await finish(1);
		expect(api.drop.sendTo.mutate).not.toHaveBeenCalled();
		await finish(2);
		await waitFor(() =>
			expect(api.drop.sendTo.mutate).toHaveBeenCalledTimes(2),
		);
	});

	it("starts a new card once the choice is running, says so, and tells the first one's end", async () => {
		let made!: (value: unknown) => void;
		api.drop.links.bundle.mutate.mockReturnValue(
			new Promise((done) => {
				made = done;
			}),
		);
		const { user, win } = await open();
		await put(user, win, "a.txt", "b.txt");
		await finish(1);
		await finish(2);
		await user.click(choice(win, "Someone else"));
		await user.click(
			within(card(win)).getByRole("button", {
				name: "Make a link for 2 files",
			}),
		);
		await waitFor(() =>
			expect(api.drop.links.bundle.mutate).toHaveBeenCalled(),
		);
		fireEvent.drop(card(win), {
			dataTransfer: {
				files: [new File(["abc"], "c.txt")],
				items: [],
				types: ["Files"],
			},
		});
		expect(
			await within(card(win)).findByText(
				"This is a new card. The one before is still being made.",
			),
		).toBeTruthy();
		expect(within(card(win)).getByText("c.txt")).toBeTruthy();
		expect(within(win).getByText("a.txt, b.txt: Making the link")).toBeTruthy();
		await act(async () =>
			made({
				state: "done",
				jobId: "j1",
				created: { link: linkView(), url: URL_1 },
			}),
		);
		expect(
			await screen.findByText("The link is made. It is in your list."),
		).toBeTruthy();
		expect(within(win).queryByText("a.txt, b.txt: Making the link")).toBeNull();
	});

	it("says what still waits behind a card, and drops it with a word when its upload stops", async () => {
		items = [item({ id: "old", name: "old.pdf" })];
		api.drop.links.create.mutate.mockResolvedValue({
			link: linkView({ itemId: "old" }),
			url: URL_1,
		});
		const user = userEvent.setup();
		renderNative("/drop", { device: "desktop", features: ["home"] });
		const win = await screen.findByRole("region", { name: "Drop" });
		await within(win).findByRole("button", { name: "Share: old.pdf" });
		await put(user, win, "a.jpg");
		await user.click(choice(win, "One of my devices"));
		await user.click(
			within(card(win)).getByRole("button", { name: /^iPhone/ }),
		);
		await user.click(
			within(win).getByRole("button", { name: "Share: old.pdf" }),
		);
		await user.click(
			within(await screen.findByRole("dialog")).getByRole("button", {
				name: /^Someone else/,
			}),
		);
		expect(
			await within(win).findByText("a.jpg: It goes to iPhone when it is done."),
		).toBeTruthy();
		await act(async () => up.list[0]?.reject(new Error("Lost the line")));
		expect(
			await screen.findByText(
				"The upload of a.jpg stopped, so it was not sent to iPhone.",
			),
		).toBeTruthy();
		expect(
			within(win).queryByText(/It goes to iPhone when it is done/),
		).toBeNull();
		// what is left of it is in the list, to be seen and dismissed
		expect(
			within(win).getByRole("list", { name: "Uploads" }).textContent,
		).toContain("Lost the line");
		expect(api.drop.sendTo.mutate).not.toHaveBeenCalled();
	});

	it("undoes the earlier choice when another one is pressed", async () => {
		const { user, win } = await open();
		await put(user, win, "photo.jpg");
		await user.click(choice(win, "Several people"));
		expect(
			within(card(win)).getByText(/The room is made when it is done\./),
		).toBeTruthy();
		await user.click(choice(win, "One of my devices"));
		expect(within(card(win)).queryByText(/The room is made/)).toBeNull();
		await finish(1);
		expect(api.drop.rooms.create.mutate).not.toHaveBeenCalled();
	});
});

describe("what a card holds", () => {
	it("names what it holds: three, and the rest on asking", async () => {
		const { user, win } = await open();
		await put(user, win, "a.jpg", "b.jpg", "c.jpg", "d.jpg", "e.jpg");
		const names = () =>
			within(within(card(win)).getByRole("list", { name: "What is on it" }))
				.getAllByRole("listitem")
				.map((li) => li.textContent);
		expect(names()).toEqual(["a.jpg", "b.jpg", "c.jpg", "and 2 more"]);
		await user.click(
			within(card(win)).getByRole("button", { name: "and 2 more" }),
		);
		expect(names()).toEqual(["a.jpg", "b.jpg", "c.jpg", "d.jpg", "e.jpg"]);
	});

	it("asks with the number before several files get a public address", async () => {
		api.drop.rooms.create.mutate.mockResolvedValue({
			room: { id: "r1", title: "a.jpg and 1 more" },
			url: "https://drop.example.test/r/ROOM-TOKEN",
		});
		const { user, win } = await open();
		await put(user, win, "a.jpg", "b.jpg");
		await finish(1);
		await finish(2);
		await user.click(choice(win, "Several people"));
		expect(api.drop.rooms.create.mutate).not.toHaveBeenCalled();
		await user.click(
			within(card(win)).getByRole("button", {
				name: "Make a room with 2 files",
			}),
		);
		await waitFor(() =>
			expect(api.drop.rooms.create.mutate).toHaveBeenCalled(),
		);
	});

	it("takes no new files onto a card nobody answered on an earlier visit", async () => {
		const { user, win } = await open();
		await put(user, win, "tax.pdf");
		await user.click(within(win).getByRole("link", { name: "Drop settings" }));
		await user.click(await screen.findByRole("link", { name: "Drop" }));
		const again = await screen.findByRole("region", { name: "Drop" });
		await more(user, again, "holiday.jpg");
		expect(within(card(again)).getByText("holiday.jpg")).toBeTruthy();
		expect(within(card(again)).queryByText("2 files")).toBeNull();
		expect(
			within(again).getByRole("list", { name: "Uploads" }).textContent,
		).toContain("tax.pdf");
	});

	it("calls two texts texts, and two folders folders", () => {
		const of = (kind: DropItemView["kind"]) =>
			summaryOf(
				{
					serial: 1,
					uploads: [],
					items: [item({ id: "a", kind }), item({ id: "b", kind })],
					shared: false,
					busy: false,
				},
				[],
			).name;
		expect([of("text"), of("folder"), of("file")]).toEqual([
			"2 texts",
			"2 folders",
			"2 files",
		]);
	});

	it("gives a room of a dot file its whole name", async () => {
		api.drop.rooms.create.mutate.mockResolvedValue({
			room: { id: "r1", title: ".env" },
			url: "https://drop.example.test/r/ROOM-TOKEN",
		});
		const { user, win } = await open();
		await put(user, win, ".env");
		await finish(1);
		await user.click(choice(win, "Several people"));
		await waitFor(() =>
			expect(api.drop.rooms.create.mutate).toHaveBeenCalledWith(
				expect.objectContaining({ title: ".env" }),
			),
		);
	});
});

describe("after the card", () => {
	it("says Taken back instead of showing an address that no longer works", async () => {
		api.drop.links.create.mutate.mockResolvedValue({
			link: linkView(),
			url: URL_1,
		});
		const { user, win } = await open();
		await put(user, win, "photo.jpg");
		await finish(1);
		api.drop.links.list.query.mockResolvedValue([linkView()]);
		await user.click(choice(win, "Someone else"));
		await within(win).findByRole("button", { name: "Change" });
		api.drop.links.list.query.mockResolvedValue([
			linkView({ state: "revoked", revokedAt: NOW }),
		]);
		const [, fromRow] = within(win).getAllByRole("button", {
			name: /^Take back/,
		});
		await user.click(fromRow as HTMLElement);
		await user.click(
			within(await screen.findByRole("dialog")).getByRole("button", {
				name: "Take back",
			}),
		);
		expect(
			await within(win).findByRole("heading", { name: "Taken back" }),
		).toBeTruthy();
		expect(within(win).queryByRole("textbox", { name: "Link" })).toBeNull();
		expect(
			within(win).queryByRole("img", { name: "QR code of the link" }),
		).toBeNull();
	});

	it("asks again when the question about the copy does not arrive", async () => {
		api.drop.links.bundle.mutate.mockResolvedValue({
			state: "running",
			jobId: "j1",
			copiedBytes: 0,
			totalBytes: 6,
		});
		api.drop.links.freezeStatus.query
			.mockRejectedValueOnce(new Error("Failed to fetch"))
			.mockResolvedValue({
				state: "done",
				jobId: "j1",
				created: { link: linkView(), url: URL_1 },
			});
		const { user, win } = await open();
		await put(user, win, "a.txt", "b.txt");
		await finish(1);
		await finish(2);
		await user.click(choice(win, "Someone else"));
		await user.click(
			within(card(win)).getByRole("button", {
				name: "Make a link for 2 files",
			}),
		);
		expect(
			await within(win).findByRole(
				"heading",
				{ name: "Link ready" },
				{ timeout: 5000 },
			),
		).toBeTruthy();
		expect(within(win).queryByText("That did not work")).toBeNull();
		expect(api.drop.links.bundle.mutate).toHaveBeenCalledTimes(1);
	}, 15_000);

	it("says did not work when the server says it", async () => {
		api.drop.links.bundle.mutate.mockResolvedValue({
			state: "running",
			jobId: "j1",
			copiedBytes: 0,
			totalBytes: 6,
		});
		api.drop.links.freezeStatus.query.mockRejectedValue(
			refused("No such copy"),
		);
		const { user, win } = await open();
		await put(user, win, "a.txt", "b.txt");
		await finish(1);
		await finish(2);
		await user.click(choice(win, "Someone else"));
		await user.click(
			within(card(win)).getByRole("button", {
				name: "Make a link for 2 files",
			}),
		);
		expect(
			await within(card(win)).findByText(/No such copy/, undefined, {
				timeout: 5000,
			}),
		).toBeTruthy();
	}, 15_000);
});

describe("Take back of a file that a link still copies", () => {
	const copies = {
		copies: [{ id: "l9", title: "photo.jpg and 1 more" }],
		links: [],
		rooms: [],
	};

	async function ask() {
		items = [item()];
		api.drop.items.handouts.query.mockResolvedValue(copies);
		const user = userEvent.setup();
		renderNative("/drop", { device: "desktop", features: ["home"] });
		const win = await screen.findByRole("region", { name: "Drop" });
		await user.click(
			await within(win).findByRole("button", { name: "Take back: photo.jpg" }),
		);
		const dialog = await screen.findByRole("dialog");
		await within(dialog).findByText(/photo\.jpg and 1 more/);
		return { user, dialog };
	}

	it("names the link and takes it back too, unless that is unticked", async () => {
		const { user, dialog } = await ask();
		const tick = within(dialog).getByRole("checkbox", {
			name: "Take back that link too",
		}) as HTMLInputElement;
		expect(tick.checked).toBe(true);
		expect(dialog.textContent).toContain(
			"Its other files can no longer be opened through it.",
		);
		await user.click(within(dialog).getByRole("button", { name: "Take back" }));
		await waitFor(() =>
			expect(api.drop.items.remove.mutate).toHaveBeenCalledWith({
				id: "i1",
				seen: ["l9"],
				takeBack: ["l9"],
			}),
		);
	});

	it("shows the question again when more hands the file out by now", async () => {
		const { user, dialog } = await ask();
		const more = {
			copies: [...copies.copies, { id: "l10", title: "photo.jpg and 3 more" }],
			links: [],
			rooms: [],
		};
		api.drop.items.remove.mutate.mockResolvedValueOnce({
			ok: false,
			handouts: more,
		});
		await user.click(within(dialog).getByRole("button", { name: "Take back" }));
		expect(
			await within(dialog).findByText(/photo\.jpg and 3 more/),
		).toBeTruthy();
		expect((await within(dialog).findByRole("alert")).textContent).toContain(
			"Something new hands out this file. Look again.",
		);
		await user.click(within(dialog).getByRole("button", { name: "Take back" }));
		await waitFor(() =>
			expect(api.drop.items.remove.mutate).toHaveBeenLastCalledWith({
				id: "i1",
				seen: ["l9", "l10"],
				takeBack: ["l9", "l10"],
			}),
		);
	});

	it("says that the link goes on when it is left", async () => {
		const { user, dialog } = await ask();
		await user.click(
			within(dialog).getByRole("checkbox", {
				name: "Take back that link too",
			}),
		);
		expect(
			within(dialog).getByText(
				"The link goes on and still hands out a copy of this file.",
			),
		).toBeTruthy();
		await user.click(within(dialog).getByRole("button", { name: "Take back" }));
		await waitFor(() =>
			expect(api.drop.items.remove.mutate).toHaveBeenCalledWith({
				id: "i1",
				seen: ["l9"],
				takeBack: [],
			}),
		);
	});
});

const paste = (win: HTMLElement, text: string, files: File[] = []) =>
	fireEvent.paste(win, {
		clipboardData: { getData: () => text, files, items: [] },
	});

describe("what joins a waiting choice for other people", () => {
	it("asks for the room again, with the number", async () => {
		const { user, win } = await open();
		await put(user, win, "video.mp4");
		await user.click(choice(win, "Several people"));
		await more(user, win, "notes.txt");
		expect(within(card(win)).queryByText(/The room is made/)).toBeNull();
		await finish(1);
		await finish(2);
		expect(api.drop.rooms.create.mutate).not.toHaveBeenCalled();
		expect(
			within(card(win)).getByRole("button", {
				name: "Make a room with 2 files",
			}),
		).toBeTruthy();
	});

	it("never is a paste: what is pasted goes to the list", async () => {
		api.drop.items.addText.mutate.mockResolvedValue(
			item({ id: "t1", kind: "text", name: "a password", size: 10 }),
		);
		const { user, win } = await open();
		await put(user, win, "video.mp4");
		await user.click(choice(win, "Several people"));
		paste(win, "a password");
		expect(
			await screen.findByText("Pasted into your list, not onto this card."),
		).toBeTruthy();
		paste(win, "", [new File(["abc"], "shot.png", { type: "image/png" })]);
		await waitFor(() => expect(up.list).toHaveLength(2));
		expect(within(card(win)).queryByText("2 files")).toBeNull();
		expect(within(win).getByRole("list", { name: "Uploads" })).toBeTruthy();
		expect(
			within(card(win)).getByText(/The room is made when it is done\./),
		).toBeTruthy();
	});

	it("shows every name while the choice is open", async () => {
		const { user, win } = await open();
		await put(user, win, "a.jpg", "b.jpg", "c.jpg", "d.jpg");
		await user.click(choice(win, "Someone else"));
		expect(within(card(win)).getByText("d.jpg")).toBeTruthy();
		expect(
			within(card(win)).queryByRole("button", { name: "and 1 more" }),
		).toBeNull();
	});
});

describe("a choice that waits behind the card", () => {
	it("can be called off", async () => {
		items = [item({ id: "old", name: "old.pdf" })];
		api.drop.links.create.mutate.mockResolvedValue({
			link: linkView({ itemId: "old" }),
			url: URL_1,
		});
		const user = userEvent.setup();
		renderNative("/drop", { device: "desktop", features: ["home"] });
		const win = await screen.findByRole("region", { name: "Drop" });
		await within(win).findByRole("button", { name: "Share: old.pdf" });
		await put(user, win, "a.jpg");
		await user.click(choice(win, "One of my devices"));
		await user.click(
			within(card(win)).getByRole("button", { name: /^iPhone/ }),
		);
		await user.click(
			within(win).getByRole("button", { name: "Share: old.pdf" }),
		);
		await user.click(
			within(await screen.findByRole("dialog")).getByRole("button", {
				name: /^Someone else/,
			}),
		);
		await user.click(
			await within(win).findByRole("button", { name: "Call it off" }),
		);
		expect(within(win).queryByText(/It goes to iPhone/)).toBeNull();
		await finish(1);
		expect(api.drop.sendTo.mutate).not.toHaveBeenCalled();
	});
});

describe("a result for the owner's devices", () => {
	it("says Taken back once the history does not have it any more", async () => {
		items = [
			item({
				id: "g1",
				name: "guest.jpg",
				origin: { by: "guest", label: "Robin" },
				createdAt: NOW - DAY,
				expiresAt: NOW + DAY,
			}),
		];
		api.drop.items.keep.mutate.mockResolvedValue({});
		const user = userEvent.setup();
		renderNative("/drop", { device: "desktop", features: ["home"] });
		const win = await screen.findByRole("region", { name: "Drop" });
		await within(win).findByRole("button", { name: "Keep: guest.jpg" });
		await put(user, win, "photo.jpg");
		await finish(1);
		await user.click(choice(win, "One of my devices"));
		await user.click(
			within(card(win)).getByRole("button", { name: /^All my devices/ }),
		);
		await within(win).findByRole("heading", { name: "On all your devices" });
		await within(win).findByRole("button", { name: "Share: photo.jpg" });
		// taken back somewhere else: the next look at the history does not have it
		items = items.filter((one) => one.id !== "i1");
		await user.click(
			within(win).getByRole("button", { name: "Keep: guest.jpg" }),
		);
		expect(
			await within(win).findByRole("heading", { name: "Taken back" }),
		).toBeTruthy();
		expect(within(win).getByText("It is not on your devices any more."));
	});
});

describe("a file taken back while its copy was made", () => {
	it("is named, and the link for the rest is offered", async () => {
		api.drop.links.bundle.mutate.mockResolvedValue({
			state: "failed",
			jobId: "j1",
			error:
				'"b.txt" was taken back while the copy was made. No link was made.',
			gone: ["i2"],
		});
		api.drop.links.create.mutate.mockResolvedValue({
			link: linkView(),
			url: URL_1,
		});
		const { user, win } = await open();
		await put(user, win, "a.txt", "b.txt");
		await finish(1);
		await finish(2);
		await user.click(choice(win, "Someone else"));
		await user.click(
			within(card(win)).getByRole("button", {
				name: "Make a link for 2 files",
			}),
		);
		expect((await within(card(win)).findByRole("alert")).textContent).toContain(
			'"b.txt" was taken back',
		);
		expect(api.drop.links.create.mutate).not.toHaveBeenCalled();
		await user.click(
			within(card(win)).getByRole("button", {
				name: "Make a link for the rest",
			}),
		);
		await waitFor(() =>
			expect(api.drop.links.create.mutate).toHaveBeenCalledWith({
				kind: "download",
				itemId: "i1",
			}),
		);
	});
});

describe("the chips", () => {
	const ended = linkView({
		id: "gone",
		title: "old link",
		itemName: "old link",
		itemId: "x",
		state: "revoked",
		revokedAt: NOW - DAY,
	});

	it("show what the owner put into a room under My devices, and keep ended rows to their kind", async () => {
		items = [
			item({
				name: "plan.pdf",
				origin: { by: "owner", deviceId: "d1", roomId: "r1" },
			}),
		];
		api.drop.rooms.list.query.mockResolvedValue([
			{
				id: "r1",
				title: "Party",
				state: "open",
				createdAt: NOW,
				expiresAt: NOW + DAY,
				closedAt: null,
				hasPassword: false,
				directAllowed: false,
				present: 0,
			},
		]);
		api.drop.links.list.query.mockResolvedValue([ended]);
		const user = userEvent.setup();
		renderNative("/drop", { device: "desktop", features: ["home"] });
		const win = await screen.findByRole("region", { name: "Drop" });
		await within(win).findByRole("button", { name: "Ended (1)" });
		expect(within(win).queryByText("plan.pdf")).toBeNull();
		await user.click(
			within(within(win).getByRole("group", { name: "Show" })).getByRole(
				"button",
				{ name: "My devices" },
			),
		);
		expect(await within(win).findByText("plan.pdf")).toBeTruthy();
		expect(within(win).queryByRole("button", { name: "Ended (1)" })).toBeNull();
		await user.click(
			within(within(win).getByRole("group", { name: "Show" })).getByRole(
				"button",
				{ name: "Links" },
			),
		);
		expect(
			await within(win).findByRole("button", { name: "Ended (1)" }),
		).toBeTruthy();
	});
});

describe("a file that is in a room", () => {
	it("is not offered a second room, and says why", async () => {
		items = [item({ origin: { by: "owner", deviceId: "d1", roomId: "r1" } })];
		api.drop.rooms.list.query.mockResolvedValue([
			{
				id: "r1",
				title: "Party",
				state: "open",
				createdAt: NOW,
				expiresAt: NOW + DAY,
				closedAt: null,
				hasPassword: false,
				directAllowed: false,
				present: 0,
			},
		]);
		const user = userEvent.setup();
		renderNative("/drop", { device: "desktop", features: ["home"] });
		const win = await screen.findByRole("region", { name: "Drop" });
		await user.click(
			await within(within(win).getByRole("group", { name: "Show" })).findByRole(
				"button",
				{ name: "My devices" },
			),
		);
		await user.click(
			await within(win).findByRole("button", { name: "Share: photo.jpg" }),
		);
		const several = within(await screen.findByRole("dialog")).getByRole(
			"button",
			{ name: /^Several people/ },
		);
		expect(several.getAttribute("aria-disabled")).toBe("true");
		expect(several.textContent).toContain("It is in a room already");
	});
});
