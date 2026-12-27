import type {
	DropItemView,
	DropRoomCreated,
	DropRoomView,
	RoomEvent,
	RoomItem,
} from "@neo/shared";
import { DEFAULT_DROP_SETTINGS } from "@neo/shared";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderNative } from "@/test/render-native";
import { checkRoom } from "./CreateRoomDialog";
import { resetDraft } from "./draft";
import { initialChoices } from "./link-options";
import { QrCode } from "./QrCode";
import { qrModel } from "./qr";
import { INITIAL_ROOM, roomReducer } from "./room-feed";
import { resetTransfers } from "./transfers";

const api = vi.hoisted(() => ({
	auth: { confirm: { mutate: vi.fn() } },
	storage: { mounts: { list: { query: vi.fn() } } },
	apiTokens: { list: { query: vi.fn() } },
	drop: {
		me: { mutate: vi.fn() },
		usage: { query: vi.fn() },
		devices: { list: { query: vi.fn() } },
		items: {
			list: { query: vi.fn() },
			addText: { mutate: vi.fn() },
			keep: { mutate: vi.fn() },
			remove: { mutate: vi.fn() },
		},
		settings: { get: { query: vi.fn() } },
		links: { list: { query: vi.fn() } },
		rooms: {
			list: { query: vi.fn() },
			create: { mutate: vi.fn() },
			close: { mutate: vi.fn() },
			update: { mutate: vi.fn() },
			forget: { mutate: vi.fn() },
			address: { mutate: vi.fn() },
			post: { mutate: vi.fn() },
			watch: { subscribe: vi.fn() },
			signal: { mutate: vi.fn() },
			direct: { mutate: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));
const level = vi.hoisted(() => ({ now: "full" as "full" | "view" }));
vi.mock("@/features/access/FullAccessOnly", async (original) => ({
	...(await original<typeof import("@/features/access/FullAccessOnly")>()),
	useViewLevel: () => level.now === "view",
}));

const NOW = Date.now();
const DAY = 86_400_000;
const FEATURES = ["home", "settings", "settings.storage"] as const;

const room = (over: Partial<DropRoomView> = {}): DropRoomView => ({
	id: "r1",
	title: "Holiday photos",
	createdAt: NOW - 60_000,
	expiresAt: NOW + 3 * DAY,
	hasPassword: false,
	capBytes: 2_000_000_000,
	usedBytes: 0,
	directAllowed: false,
	closedAt: null,
	state: "open",
	present: 0,
	...over,
});
const roomItem = (over: Partial<RoomItem> = {}): RoomItem => ({
	id: "i1",
	kind: "file",
	name: "beach.jpg",
	size: 4096,
	by: "guest",
	label: "Anna",
	createdAt: NOW - 30_000,
	expiresAt: NOW + 7 * DAY,
	kept: false,
	...over,
});

/** The handlers `rooms.watch.subscribe` was given, so a test can say what the server sends. */
let watch: {
	onData: (event: RoomEvent) => void;
	onError: (error: unknown) => void;
	unsubscribe: ReturnType<typeof vi.fn>;
}[] = [];
const send = (event: RoomEvent) => act(() => watch.at(-1)?.onData(event));
const snapshot = (
	over: Partial<Extract<RoomEvent, { type: "snapshot" }>> = {},
): RoomEvent => ({
	type: "snapshot",
	items: [],
	directs: [],
	members: [{ id: "owner", label: "Owner" }],
	self: "owner",
	...over,
});

let rooms: DropRoomView[] = [];
let historyItems: DropItemView[] = [];

beforeEach(() => {
	vi.resetAllMocks();
	resetTransfers();
	resetDraft();
	localStorage.clear();
	level.now = "full";
	watch = [];
	rooms = [];
	historyItems = [];
	api.auth.confirm.mutate.mockResolvedValue({ csrfToken: "t" });
	api.storage.mounts.list.query.mockResolvedValue([]);
	api.apiTokens.list.query.mockResolvedValue([]);
	api.drop.me.mutate.mockResolvedValue({ id: "d1", name: "Mac" });
	api.drop.usage.query.mockResolvedValue({
		usedBytes: 0,
		quotaBytes: 50 * 2 ** 30,
		encrypted: false,
		encryptionNote: "",
		target: "local",
		unknownFolders: 0,
	});
	api.drop.devices.list.query.mockResolvedValue([]);
	api.drop.items.list.query.mockImplementation(async () => ({
		items: historyItems,
		nextCursor: null,
	}));
	api.drop.settings.get.query.mockResolvedValue({
		...DEFAULT_DROP_SETTINGS,
		publicHostname: "drop.example.org",
	});
	api.drop.rooms.list.query.mockImplementation(async () => rooms);
	api.drop.links.list.query.mockResolvedValue([]);
	api.drop.rooms.signal.mutate.mockResolvedValue({ ok: true });
	api.drop.rooms.direct.mutate.mockResolvedValue({ ok: true });
	api.drop.rooms.watch.subscribe.mockImplementation(
		(
			_input: unknown,
			handlers: {
				onData: (event: RoomEvent) => void;
				onError: (error: unknown) => void;
			},
		) => {
			const unsubscribe = vi.fn();
			watch.push({ ...handlers, unsubscribe });
			return { unsubscribe };
		},
	);
});

describe("the QR code", () => {
	it("is a QR symbol of the address: finder patterns at three corners, timing between them, nothing sent anywhere", () => {
		const url = "https://drop.example.org/r/AbCdEfGhIjKlMnOpQrStUv";
		const { size, path } = qrModel(url);
		// a version 3 symbol (29 modules) holds this address at level M; every version is 21 + 4 (v - 1)
		expect((size - 21) % 4).toBe(0);
		expect(size).toBeGreaterThanOrEqual(25);
		const dark = new Set(
			[...path.matchAll(/M(\d+) (\d+)h1v1h-1z/g)].map((m) => `${m[1]},${m[2]}`),
		);
		// the 7x7 finder pattern: a dark ring, a light ring, a dark 3x3 centre; at the top left, top right and bottom left
		for (const [ox, oy] of [
			[0, 0],
			[size - 7, 0],
			[0, size - 7],
		] as const) {
			for (let y = 0; y < 7; y++) {
				for (let x = 0; x < 7; x++) {
					const ring = Math.max(Math.abs(x - 3), Math.abs(y - 3));
					const expected = ring !== 2; // dark on rings 3, 1 and 0
					expect(dark.has(`${ox + x},${oy + y}`), `${ox},${oy} ${x},${y}`).toBe(
						expected,
					);
				}
			}
		}
		// the timing pattern along row 6 alternates dark and light between the finders
		for (let x = 8; x < size - 8; x++) {
			expect(dark.has(`${x},6`), `timing ${x}`).toBe(x % 2 === 0);
		}
	});

	it("is the same for the same text and different for another", () => {
		expect(qrModel("https://a.example/r/1").path).toBe(
			qrModel("https://a.example/r/1").path,
		);
		expect(qrModel("https://a.example/r/1").path).not.toBe(
			qrModel("https://a.example/r/2").path,
		);
	});

	it("is drawn as one SVG with a label and a white square under it, and no markup is built from the text", () => {
		const text = 'https://x.example/"><script>alert(1)</script>';
		const { container } = render(
			<QrCode value={text} label="QR code of the room link" />,
		);
		const svg = screen.getByRole("img", { name: "QR code of the room link" });
		expect(svg.tagName.toLowerCase()).toBe("svg");
		expect(container.querySelectorAll("path")).toHaveLength(1);
		expect(
			container.querySelector("path")?.getAttribute("d")?.length,
		).toBeGreaterThan(100);
		expect(container.querySelector("rect")?.getAttribute("fill")).toBe("white");
		expect(container.innerHTML).not.toContain("<script");
	});
});

describe("the create form", () => {
	const form = (over: Partial<Parameters<typeof checkRoom>[0]> = {}) => ({
		title: "Holiday",
		choices: initialChoices(undefined),
		capGB: "",
		directAllowed: false,
		...over,
	});

	it("turns a good form into the input of the call", () => {
		expect(checkRoom(form())).toEqual({
			ok: true,
			input: { title: "Holiday", expiresDays: 7, directAllowed: false },
		});
		expect(
			checkRoom(
				form({
					title: "  Trip  ",
					choices: { expiresDays: "30", password: "long enough pass" },
					capGB: "1.5",
					directAllowed: true,
				}),
			),
		).toEqual({
			ok: true,
			input: {
				title: "Trip",
				expiresDays: 30,
				password: "long enough pass",
				capBytes: 1_500_000_000,
				directAllowed: true,
			},
		});
	});

	it("says what is wrong, field by field", () => {
		const errors = (over: Parameters<typeof form>[0]) => {
			const checked = checkRoom(form(over));
			return checked.ok ? undefined : checked.errors;
		};
		expect(errors({ title: "   " })?.title).toMatch(/what the room is for/);
		expect(errors({ title: "x".repeat(81) })?.title).toMatch(/80 characters/);
		expect(
			errors({ choices: { expiresDays: "31", password: "" } })?.options,
		).toMatch(/A room lasts 1 to 30 days/);
		expect(
			errors({ choices: { expiresDays: "7", password: "short" } })?.options,
		).toMatch(/12 to 512 characters/);
		expect(errors({ capGB: "0" })?.cap).toMatch(/above 0/);
		expect(errors({ capGB: "lots" })?.cap).toMatch(/above 0/);
		expect(errors({ capGB: "-2" })?.cap).toMatch(/above 0/);
		expect(errors({ title: "", capGB: "x" })).toMatchObject({
			title: expect.any(String),
			cap: expect.any(String),
		});
	});
});

describe("the feed reducer", () => {
	it("a snapshot replaces everything; items are replaced by id; removal, presence, direct and closed apply", () => {
		let state = roomReducer(INITIAL_ROOM, snapshot({ items: [roomItem()] }));
		expect(state.status).toBe("live");
		expect(state.items.map((i) => i.id)).toEqual(["i1"]);
		state = roomReducer(state, {
			type: "item",
			item: roomItem({ kept: true, expiresAt: null }),
		});
		expect(state.items).toHaveLength(1);
		expect(state.items[0]?.kept).toBe(true);
		state = roomReducer(state, {
			type: "item",
			item: roomItem({ id: "i2", name: "b.jpg" }),
		});
		expect(state.items.map((i) => i.id)).toEqual(["i1", "i2"]);
		state = roomReducer(state, { type: "removed", id: "i1" });
		expect(state.items.map((i) => i.id)).toEqual(["i2"]);
		state = roomReducer(state, {
			type: "presence",
			members: [{ id: "m1", label: "Anna" }],
		});
		expect(state.members).toEqual([{ id: "m1", label: "Anna" }]);
		state = roomReducer(state, {
			type: "direct",
			direct: { id: "d1", name: "f", size: 1, from: "A", to: "B", at: 1 },
		});
		expect(state.directs).toHaveLength(1);
		state = roomReducer(state, { type: "closed" });
		expect(state.status).toBe("closed");
		// a snapshot after a reconnect starts again
		state = roomReducer(INITIAL_ROOM, snapshot());
		expect(state.items).toEqual([]);
	});
});

describe("rooms in the list", () => {
	it("lists each open room with who is in it and what it holds, and folds the ended ones away", async () => {
		rooms = [
			room({
				present: 2,
				usedBytes: 500_000_000,
				files: 4,
				hasPassword: true,
			}),
			room({
				id: "r2",
				title: "Old trip",
				state: "closed",
				closedAt: NOW - 1000,
			}),
			room({
				id: "r3",
				title: "Gone",
				state: "expired",
				expiresAt: NOW - 1000,
			}),
		];
		const user = userEvent.setup();
		renderNative("/drop/rooms", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Drop/ });
		const first = (await within(win).findByText("Holiday photos")).closest(
			"li",
		) as HTMLElement;
		expect(first.textContent).toMatch(/with a password/);
		expect(first.textContent).toMatch(/2 people in it/);
		expect(first.textContent).toMatch(/Room · 4 files, 500 MB of 2 GB/);
		expect(
			within(first).getByRole("button", { name: "Open: Holiday photos" }),
		).toBeTruthy();
		expect(within(win).queryByText("Old trip")).toBeNull();

		await user.click(within(win).getByRole("button", { name: /Ended \(2\)/ }));
		const closed = within(win).getByText("Old trip").closest("li");
		expect(closed?.textContent).toMatch(/Closed/);
		expect(
			within(closed as HTMLElement).queryByRole("button", { name: /^Open/ }),
		).toBeNull();
		expect(within(win).getByText("Gone").closest("li")?.textContent).toMatch(
			/Expired/,
		);
	});

	it("removes an ended room at once, and asks first when guests' files would go with it", async () => {
		rooms = [
			room({ state: "closed", closedAt: NOW - 1000, files: 2 }),
			room({
				id: "r2",
				title: "Empty one",
				state: "closed",
				closedAt: NOW - 2000,
				files: 0,
			}),
		];
		api.drop.rooms.forget.mutate.mockResolvedValue({ ok: true });
		const user = userEvent.setup();
		renderNative("/drop", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Drop/ });
		await user.click(
			await within(win).findByRole("button", { name: /Ended \(2\)/ }),
		);
		await user.click(
			within(win).getByRole("button", { name: "Remove now: Empty one" }),
		);
		await waitFor(() =>
			expect(api.drop.rooms.forget.mutate).toHaveBeenCalledWith({ id: "r2" }),
		);
		await user.click(
			within(win).getByRole("button", { name: "Remove now: Holiday photos" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toMatch(/did not keep is deleted for good/);
		expect(api.drop.rooms.forget.mutate).toHaveBeenCalledTimes(1);
		await user.click(
			within(dialog).getByRole("button", { name: "Remove now" }),
		);
		await waitFor(() =>
			expect(api.drop.rooms.forget.mutate).toHaveBeenCalledWith({ id: "r1" }),
		);
	});

	it("changes a room: the name guests see, and whether they send straight to each other", async () => {
		rooms = [room()];
		api.drop.rooms.update.mutate.mockResolvedValue(room());
		const user = userEvent.setup();
		renderNative("/drop", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Drop/ });
		await user.click(
			await within(win).findByRole("button", {
				name: "Change: Holiday photos",
			}),
		);
		const dialog = await screen.findByRole("dialog");
		const name = within(dialog).getByLabelText("Name");
		await user.clear(name);
		await user.type(name, "Summer photos");
		await user.click(
			within(dialog).getByRole("switch", {
				name: /Send straight to each other/,
			}),
		);
		await user.click(within(dialog).getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(api.drop.rooms.update.mutate).toHaveBeenCalledWith({
				id: "r1",
				title: "Summer photos",
				directAllowed: true,
			}),
		);
	});

	it("says what to do when there is nothing yet, and that a hostname is needed first", async () => {
		api.drop.settings.get.query.mockResolvedValue(DEFAULT_DROP_SETTINGS);
		renderNative("/drop/rooms", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Drop/ });
		expect(await within(win).findByText("Nothing sent yet")).toBeTruthy();
		expect(
			await within(win).findByText("Set up a public address first"),
		).toBeTruthy();
	});

	it("makes a room: the form calls rooms.create, then shows the link with Copy and a QR code of it", async () => {
		const user = userEvent.setup();
		const created: DropRoomCreated = {
			room: room({ id: "r9", title: "New one", directAllowed: true }),
			url: "https://drop.example.org/r/SECRET-ROOM-TOKEN",
		};
		api.drop.rooms.create.mutate.mockResolvedValue(created);
		renderNative("/drop/rooms", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Drop/ });
		await user.click(
			await within(win).findByRole("button", { name: /New room/ }),
		);
		const dialog = await screen.findByRole("dialog");
		// a form with no title is refused before anything is sent
		await user.click(within(dialog).getByRole("button", { name: "Make room" }));
		expect(
			await within(dialog).findByText(/what the room is for/),
		).toBeTruthy();
		expect(api.drop.rooms.create.mutate).not.toHaveBeenCalled();
		await user.type(within(dialog).getByLabelText(/Name/), "New one");
		expect(dialog.textContent).toContain(
			"The other person sees your internet address.",
		);
		await user.click(
			within(dialog).getByRole("switch", { name: "Allow direct transfers" }),
		);
		await user.click(within(dialog).getByRole("button", { name: "Make room" }));
		await waitFor(() =>
			expect(api.drop.rooms.create.mutate).toHaveBeenCalledWith({
				title: "New one",
				expiresDays: 7,
				directAllowed: true,
			}),
		);
		expect(await within(dialog).findByDisplayValue(created.url)).toBeTruthy();
		expect(
			within(dialog).getByRole("button", { name: /Copy Room link/ }),
		).toBeTruthy();
		expect(
			within(dialog).getByRole("img", { name: "QR code of the room link" }),
		).toBeTruthy();
		expect(dialog.textContent).toMatch(/copy the link again/);
		expect(dialog.textContent).toMatch(/straight to each other/);
	});

	it("does not make a room without a public address: New room says why and Drop settings is one click away", async () => {
		api.drop.settings.get.query.mockResolvedValue(DEFAULT_DROP_SETTINGS);
		const user = userEvent.setup();
		renderNative("/drop/rooms", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Drop/ });
		// the button is made again when its reason appears: ask for it each time
		await waitFor(() =>
			expect(
				within(win)
					.getByRole("button", { name: /New room/ })
					.getAttribute("aria-disabled"),
			).toBe("true"),
		);
		const make = within(win).getByRole("button", { name: /New room/ });
		expect(
			within(win).getAllByText(/Set up a public address in Drop/).length,
		).toBeGreaterThan(0);
		await user.click(make);
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(
			within(win)
				.getByRole("link", { name: "Set up public address" })
				.getAttribute("href"),
		).toBe("/drop/settings");
	});
});

describe("a room, live", () => {
	async function open(over: Partial<DropRoomView> = {}) {
		rooms = [room(over)];
		const user = userEvent.setup();
		renderNative("/drop/rooms", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Drop/ });
		await user.click(
			await within(win).findByRole("button", {
				name: `Open: ${rooms[0]?.title}`,
			}),
		);
		await waitFor(() => expect(watch).toHaveLength(1));
		return { user, win };
	}

	it("watches the room by its id and shows the feed, who is here, and a Keep on guest items only", async () => {
		const { win } = await open();
		expect(api.drop.rooms.watch.subscribe).toHaveBeenCalledWith(
			{ id: "r1" },
			expect.anything(),
		);
		await send(
			snapshot({
				items: [
					roomItem(),
					roomItem({
						id: "i2",
						name: "from me.txt",
						by: "owner",
						label: "Owner",
						kept: true,
						expiresAt: null,
					}),
					roomItem({
						id: "i3",
						kind: "text",
						name: "a note",
						text: "hello everybody",
						label: "Ben",
					}),
				],
				members: [
					{ id: "owner", label: "Owner" },
					{ id: "m1", label: "Anna" },
					{ id: "m2", label: "Ben" },
				],
			}),
		);
		expect(await within(win).findByText("beach.jpg")).toBeTruthy();
		const here = within(win).getByLabelText("Who is here");
		expect(here.textContent).toMatch(/Anna/);
		expect(here.textContent).toMatch(/Ben/);
		expect(here.textContent).not.toMatch(/Owner/);
		const list = within(win).getByRole("list", { name: "Sent in this room" });
		const rows = within(list).getAllByRole("listitem");
		expect(rows).toHaveLength(3);
		// Keep on the two guest items, not on the owner's own
		expect(
			within(rows[0] as HTMLElement).getByRole("button", { name: /^Keep / }),
		).toBeTruthy();
		expect(
			within(rows[1] as HTMLElement).queryByRole("button", { name: /^Keep / }),
		).toBeNull();
		expect(
			within(rows[2] as HTMLElement).getByRole("button", { name: /^Keep / }),
		).toBeTruthy();
		expect(rows[0]?.textContent).toMatch(/Anna/);
		expect(rows[0]?.textContent).toMatch(/Goes in 7 days/);
		expect(rows[2]?.textContent).toMatch(/hello everybody/);
		// the download is the owner's route for the item
		expect(
			within(rows[0] as HTMLElement)
				.getByRole("link", { name: "Download beach.jpg" })
				.getAttribute("href"),
		).toBe("/api/drop/item/i1/content");
	});

	it("Keep calls items.keep, and the badge and the button are gone once the room says the item is kept", async () => {
		const { user, win } = await open();
		api.drop.items.keep.mutate.mockResolvedValue({});
		await send(snapshot({ items: [roomItem()] }));
		const row = (await within(win).findByText("beach.jpg")).closest("li");
		expect(row?.textContent).toMatch(/Goes in 7 days/);
		await user.click(
			within(row as HTMLElement).getByRole("button", {
				name: "Keep beach.jpg",
			}),
		);
		await waitFor(() =>
			expect(api.drop.items.keep.mutate).toHaveBeenCalledWith({ id: "i1" }),
		);
		await send({
			type: "item",
			item: roomItem({ kept: true, expiresAt: null }),
		});
		await waitFor(() => {
			const after = within(win).getByText("beach.jpg").closest("li");
			expect(after?.textContent).not.toMatch(/Goes in/);
			expect(
				within(after as HTMLElement).queryByRole("button", { name: /^Keep / }),
			).toBeNull();
		});
	});

	it("shows what arrives: a new item, a removal, a guest coming and going, a direct entry", async () => {
		const { win } = await open();
		await send(snapshot());
		expect(await within(win).findByText("Nothing sent yet")).toBeTruthy();
		await send({ type: "item", item: roomItem({ name: "new.png" }) });
		expect(await within(win).findByText("new.png")).toBeTruthy();
		await send({
			type: "presence",
			members: [
				{ id: "owner", label: "Owner" },
				{ id: "m9", label: "Cleo" },
			],
		});
		expect(within(win).getByLabelText("Who is here").textContent).toMatch(
			/Cleo/,
		);
		await send({
			type: "direct",
			direct: {
				id: "d1",
				name: "movie.mkv",
				size: 3_000_000,
				from: "Anna",
				to: "Ben",
				at: NOW,
			},
		});
		const entry = (await within(win).findByText("movie.mkv")).closest("li");
		expect(entry?.textContent).toMatch(/Sent directly/);
		expect(entry?.textContent).toMatch(/not stored on neo/);
		expect(within(entry as HTMLElement).queryByRole("link")).toBeNull();
		await send({ type: "removed", id: "i1" });
		await send({ type: "removed", id: roomItemId() });
		expect(within(win).queryByText("new.png")).toBeNull();
	});

	function roomItemId() {
		return "i1";
	}

	it("sends the owner's text into the room", async () => {
		const { user, win } = await open();
		api.drop.rooms.post.mutate.mockResolvedValue(roomItem());
		await send(snapshot());
		await user.type(
			await within(win).findByLabelText("Text or a link"),
			"from the owner",
		);
		await user.click(within(win).getByRole("button", { name: "Send" }));
		await waitFor(() =>
			expect(api.drop.rooms.post.mutate).toHaveBeenCalledWith({
				roomId: "r1",
				text: "from the owner",
			}),
		);
		expect(api.drop.items.addText.mutate).not.toHaveBeenCalled();
	});

	it("a text the room did not take stays in its field", async () => {
		const { user, win } = await open();
		api.drop.rooms.post.mutate.mockRejectedValueOnce(new Error("too long"));
		await send(snapshot());
		await user.type(
			await within(win).findByLabelText("Text or a link"),
			"from the owner",
		);
		await user.click(within(win).getByRole("button", { name: "Send" }));
		expect(await screen.findByText("Could not send the text")).toBeTruthy();
		expect(
			(within(win).getByLabelText("Text or a link") as HTMLTextAreaElement)
				.value,
		).toBe("from the owner");
	});

	it("Close room asks first and closes only when confirmed; then the room says it is closed", async () => {
		const { user, win } = await open();
		api.drop.rooms.close.mutate.mockResolvedValue(
			room({ state: "closed", closedAt: NOW }),
		);
		await send(snapshot());
		await user.click(
			await within(win).findByRole("button", { name: /Close room/ }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toMatch(/stays in your list for 7 days/);
		expect(api.drop.rooms.close.mutate).not.toHaveBeenCalled();
		// Cancel closes nothing
		await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
		expect(api.drop.rooms.close.mutate).not.toHaveBeenCalled();
		await user.click(
			await within(win).findByRole("button", { name: /Close room/ }),
		);
		await user.click(
			within(await screen.findByRole("dialog")).getByRole("button", {
				name: "Close room",
			}),
		);
		await waitFor(() =>
			expect(api.drop.rooms.close.mutate).toHaveBeenCalledWith({ id: "r1" }),
		);
		await send({ type: "closed" });
		expect(await within(win).findByText("This room is closed")).toBeTruthy();
		expect(win.textContent).toContain(
			"What they sent stays in your list for 7 days unless you keep it.",
		);
		expect(
			within(win).queryByRole("button", { name: /Close room/ }),
		).toBeNull();
		expect(
			within(win).queryByRole("region", { name: "Add to the room" }),
		).toBeNull();
		for (const name of ["Copy link", "Change"]) {
			expect(within(win).queryByRole("button", { name })).toBeNull();
		}
	});

	it("says who is here and until when, and copies and changes the room from its head", async () => {
		const { user, win } = await open();
		await send(snapshot());
		expect(
			await within(win).findByRole("heading", { name: "Holiday photos" }),
		).toBeTruthy();
		const here = within(win).getByLabelText("Who is here");
		expect(here.textContent).toMatch(/^Nobody else is here/);
		await send({
			type: "presence",
			members: [
				{ id: "owner", label: "Owner" },
				{ id: "m1", label: "Robin" },
				{ id: "m2", label: "Sam" },
			],
		});
		expect(here.textContent).toMatch(/Robin and Sam are here/);
		expect(win.textContent).toMatch(/Open until /);
		expect(within(win).getByRole("button", { name: "Copy link" })).toBeTruthy();
		await user.click(within(win).getByRole("button", { name: "Change" }));
		expect(
			await screen.findByRole("dialog", { name: "Change the room" }),
		).toBeTruthy();
	});

	it("has no direct panel in a room that does not allow it", async () => {
		const { win } = await open({ directAllowed: false });
		await send(
			snapshot({
				members: [
					{ id: "owner", label: "Owner" },
					{ id: "m1", label: "Anna" },
				],
			}),
		);
		await within(win).findByText("Nothing sent yet");
		expect(
			within(win).queryByRole("region", { name: "Direct transfers" }),
		).toBeNull();
		// a signal in such a room is not listened to either
		await send({
			type: "signal",
			from: "m1",
			data: JSON.stringify({
				t: "offer",
				id: "t1",
				name: "x.bin",
				size: 3,
				sdp: "s",
			}),
		});
		expect(within(win).queryByText("x.bin")).toBeNull();
	});

	it("has a direct panel in a room that allows it: guests to choose from, and an offer from a guest waits for Accept", async () => {
		const { win } = await open({ directAllowed: true });
		await send(
			snapshot({
				members: [
					{ id: "owner", label: "Owner" },
					{ id: "m1", label: "Anna" },
				],
			}),
		);
		const panel = await within(win).findByRole("region", {
			name: "Direct transfers",
		});
		expect(
			within(panel).getByRole("combobox", { name: "Send to" }).textContent,
		).toMatch(/Anna/);
		// what direct mode gives away is said where it is offered
		expect(panel.textContent).toContain(
			"The other person sees your internet address.",
		);
		await send({
			type: "signal",
			from: "m1",
			data: JSON.stringify({
				t: "offer",
				id: "t1",
				name: "x.bin",
				size: 3,
				sdp: "s",
			}),
		});
		expect(await within(panel).findByText("x.bin")).toBeTruthy();
		expect(within(panel).getByText("Waiting for you")).toBeTruthy();
		expect(within(panel).getByRole("button", { name: "Accept" })).toBeTruthy();
		// the feed did not take the signal
		expect(within(win).queryByText("Nothing sent yet")).toBeTruthy();
	});

	it("has the newest entry first, a direct one among them", async () => {
		const { win } = await open();
		await send(
			snapshot({
				items: [
					roomItem({ id: "i1", name: "old.jpg", createdAt: NOW - 50_000 }),
					roomItem({ id: "i2", name: "new.jpg", createdAt: NOW - 1000 }),
				],
				directs: [
					{
						id: "d1",
						name: "between.mkv",
						size: 10,
						from: "Anna",
						to: "Ben",
						at: NOW - 20_000,
					},
				],
			}),
		);
		const list = await within(win).findByRole("list", {
			name: "Sent in this room",
		});
		expect(
			within(list)
				.getAllByRole("listitem")
				.map((row) => row.querySelector("b")?.textContent),
		).toEqual(["new.jpg", "between.mkv", "old.jpg"]);
	});

	it("names the item on its Copy and Keep", async () => {
		const { win } = await open();
		await send(
			snapshot({
				items: [
					roomItem({
						kind: "text",
						name: "a note",
						text: "hello",
						label: "Ben",
					}),
				],
			}),
		);
		expect(
			await within(win).findByRole("button", { name: "Copy a note" }),
		).toBeTruthy();
		expect(
			within(win).getByRole("button", { name: "Keep a note" }),
		).toBeTruthy();
	});

	it("shows a view-only network what is there and nothing to send or keep with", async () => {
		level.now = "view";
		const { win } = await open({ directAllowed: true });
		await send(
			snapshot({
				items: [roomItem()],
				members: [
					{ id: "owner", label: "Owner" },
					{ id: "m1", label: "Anna" },
				],
			}),
		);
		expect(
			await within(win).findByRole("link", { name: "Download beach.jpg" }),
		).toBeTruthy();
		expect(within(win).queryByRole("button", { name: /^Keep/ })).toBeNull();
		expect(within(win).queryByPlaceholderText("Text or a link")).toBeNull();
		expect(within(win).queryByRole("button", { name: /^Send/ })).toBeNull();
		expect(win.textContent).not.toMatch(/Send straight to someone/);
	});

	it("says a room has run out as soon as it does, while the page is open", async () => {
		const { win } = await open({ expiresAt: Date.now() + 1500 });
		await send(snapshot({ items: [roomItem()] }));
		expect(win.textContent).toMatch(/Open until /);
		expect(
			await within(win).findByText("This room has expired", undefined, {
				timeout: 4000,
			}),
		).toBeTruthy();
		expect(win.textContent).not.toMatch(/Open until /);
		expect(within(win).queryByRole("button", { name: "Copy link" })).toBeNull();
		expect(within(win).queryByPlaceholderText("Text or a link")).toBeNull();
	});

	it("on a phone the bar has the room's name and the way back, and the page no second one", async () => {
		rooms = [room()];
		const user = userEvent.setup();
		renderNative("/drop/rooms", { device: "phone", features: FEATURES });
		await user.click(
			await screen.findByRole("button", { name: "Open: Holiday photos" }),
		);
		await waitFor(() => expect(watch).toHaveLength(1));
		const back = await screen.findByRole("button", { name: "Back to Drop" });
		const head = document.querySelector<HTMLElement>(".dr-room-head");
		expect(
			within(head as HTMLElement).queryByRole("button", { name: "Drop" }),
		).toBeNull();
		expect(screen.getAllByText("Holiday photos")).toHaveLength(1);
		await user.click(back);
		expect(
			await screen.findByRole("button", { name: "Open: Holiday photos" }),
		).toBeTruthy();
	});

	it("stops watching when the view is left", async () => {
		const { user, win } = await open();
		await send(snapshot());
		await user.click(await within(win).findByRole("button", { name: "Drop" }));
		await waitFor(() => expect(watch[0]?.unsubscribe).toHaveBeenCalled());
	});

	it("tries again when the connection is lost, but not for a room that is gone", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			const { win } = await open();
			await send(snapshot());
			act(() => watch[0]?.onError(new Error("socket closed")));
			expect(
				await within(win).findByText(/Connection to the room lost/),
			).toBeTruthy();
			await act(async () => {
				await vi.advanceTimersByTimeAsync(3100);
			});
			expect(watch).toHaveLength(2);
			// the room is gone: no new try, it says closed
			act(() => watch[1]?.onError({ data: { code: "NOT_FOUND" } }));
			expect(await within(win).findByText("This room is closed")).toBeTruthy();
			await act(async () => {
				await vi.advanceTimersByTimeAsync(10_000);
			});
			expect(watch).toHaveLength(2);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("what guests sent, in the list", () => {
	it("names the room or the link it came through; the owner's own stays part of the open room", async () => {
		rooms = [room({ id: "r1", title: "Holiday photos" })];
		historyItems = [
			{
				id: "h1",
				kind: "file",
				name: "beach.jpg",
				size: 100,
				origin: { by: "guest", roomId: "r1", label: "Anna" },
				createdAt: NOW - 1000,
				kept: false,
				expiresAt: NOW + 5 * DAY,
			},
			{
				id: "h2",
				kind: "text",
				name: "my note",
				size: 7,
				text: "my note",
				origin: { by: "owner", deviceId: "d1", roomId: "r1" },
				createdAt: NOW - 2000,
				kept: true,
				expiresAt: null,
			},
			{
				id: "h3",
				kind: "file",
				name: "link.bin",
				size: 100,
				origin: { by: "guest", label: "Trip photos", linkId: "L1" },
				createdAt: NOW - 3000,
				kept: false,
				expiresAt: NOW + 5 * DAY,
			},
		];
		renderNative("/drop", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: /^Drop/ });
		const one = (await within(win).findByText("beach.jpg")).closest("li");
		await waitFor(() =>
			expect(one?.textContent).toMatch(/From Anna, room Holiday photos/),
		);
		expect(within(win).queryByText("my note")).toBeNull();
		// a link's guest has no name: the item carries the link's
		expect(
			within(win).getByText("link.bin").closest("li")?.textContent,
		).toMatch(/From a guest, link Trip photos/);
	});
});
