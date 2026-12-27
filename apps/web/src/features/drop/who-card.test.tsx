import type { DropItemView, DropSettings } from "@neo/shared";
import { DEFAULT_DROP_SETTINGS } from "@neo/shared";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderNative } from "@/test/render-native";
import { resetDraft } from "./draft";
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

	it("takes away what was put in with Remove and start again", async () => {
		const { user, win } = await open();
		await put(user, win, "a.txt", "b.txt");
		await finish(1);
		await user.click(
			within(card(win)).getByRole("button", {
				name: "Remove and start again",
			}),
		);
		expect(up.list[1]?.options.signal?.aborted).toBe(true);
		await waitFor(() =>
			expect(api.drop.items.remove.mutate).toHaveBeenCalledWith({ id: "i1" }),
		);
		expect(within(win).getByRole("button", { name: "Add files" })).toBeTruthy();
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
