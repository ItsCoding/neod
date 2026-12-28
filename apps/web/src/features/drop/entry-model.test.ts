import type {
	DropDeviceView,
	DropItemView,
	DropLinkView,
	DropRoomView,
} from "@neo/shared";
import { describe, expect, it, test } from "vitest";
import { formatWeekdayDate } from "@/lib/format";
import {
	entriesOf,
	foldReceived,
	iconFor,
	iconOf,
	inFilter,
	matches,
	metaOf,
	nameOf,
	stateOf,
} from "./entry-model";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const NOW = new Date(2026, 11, 27, 12, 0, 0).getTime();

const item = (over: Partial<DropItemView> = {}): DropItemView => ({
	id: "i1",
	kind: "file",
	name: "Invoice.pdf",
	size: 52_000,
	origin: { by: "owner", deviceId: "mac" },
	createdAt: NOW - HOUR,
	kept: false,
	expiresAt: null,
	...over,
});

const link = (over: Partial<DropLinkView> = {}): DropLinkView => ({
	id: "l1",
	kind: "download",
	title: "Concert video.mp4",
	itemId: "i9",
	itemName: "Concert video.mp4",
	itemKind: "file",
	itemSize: 820_000_000,
	createdAt: NOW - 2 * HOUR,
	expiresAt: NOW + 6 * DAY,
	hasPassword: false,
	capBytes: null,
	usedBytes: 0,
	uses: 0,
	lastUsedAt: null,
	downloads: 0,
	revokedAt: null,
	state: "active",
	canCopy: true,
	...over,
});

const room = (over: Partial<DropRoomView> = {}): DropRoomView => ({
	id: "r1",
	title: "Birthday pictures",
	createdAt: NOW - 3 * DAY,
	expiresAt: NOW + 3 * DAY,
	hasPassword: false,
	capBytes: 2_000_000_000,
	usedBytes: 120_000_000,
	files: 8,
	directAllowed: true,
	closedAt: null,
	state: "open",
	present: 0,
	canCopy: true,
	...over,
});

const device = (id: string, name: string, open: boolean): DropDeviceView => ({
	id,
	name,
	open,
	createdAt: NOW,
	lastSeenAt: NOW,
});
const devices = [
	device("phone", "iPhone", false),
	device("mac", "MacBook", true),
];

const only = (input: Parameters<typeof entriesOf>[0]) => {
	const { entries } = entriesOf(input, NOW);
	expect(entries).toHaveLength(1);
	return entries[0] as (typeof entries)[number];
};
const none: Parameters<typeof entriesOf>[0] = {
	items: [],
	links: [],
	rooms: [],
};
const say = (input: Partial<typeof none>) =>
	stateOf(only({ ...none, ...input }), devices, NOW);

describe("one list of items, links and rooms", () => {
	test("newest first, each as its own kind", () => {
		const { entries } = entriesOf(
			{
				items: [
					item(),
					item({
						id: "i2",
						createdAt: NOW - 5 * DAY,
						origin: { by: "guest", roomId: "r1", label: "Robin" },
					}),
				],
				links: [
					link(),
					link({ id: "l2", kind: "upload", createdAt: NOW - DAY }),
				],
				rooms: [room()],
			},
			NOW,
		);
		expect(entries.map((e) => [e.kind, e.id])).toEqual([
			["device", "i1"],
			["link", "l1"],
			["receive", "l2"],
			["room", "r1"],
			["received", "i2"],
		]);
	});

	test("an item an open link hands out is that link's row, and comes back when the link ends", () => {
		const items = [item({ id: "i9" })];
		expect(only({ ...none, items, links: [link()] }).kind).toBe("link");
		const after = entriesOf(
			{
				...none,
				items,
				links: [link({ state: "revoked", revokedAt: NOW - DAY })],
			},
			NOW,
		);
		expect(after.entries.map((e) => e.kind)).toEqual(["device"]);
	});

	test("what the owner put into an open room is part of the room's row", () => {
		const items = [
			item({ origin: { by: "owner", deviceId: "mac", roomId: "r1" } }),
		];
		expect(only({ ...none, items, rooms: [room()] }).kind).toBe("room");
		const closed = room({ state: "closed", closedAt: NOW - HOUR });
		expect(
			entriesOf({ ...none, items, rooms: [closed] }, NOW).entries.map(
				(e) => e.kind,
			),
		).toEqual(["device"]);
	});

	test("an ended link or room is under Ended, the last one first, and says how it ended", () => {
		const { entries, ended } = entriesOf(
			{
				...none,
				links: [
					link({ state: "revoked", revokedAt: NOW - DAY }),
					link({
						id: "l2",
						kind: "upload",
						title: "Photos",
						itemName: null,
						itemKind: undefined,
						state: "expired",
						expiresAt: NOW - 3 * DAY,
					}),
				],
				rooms: [room({ state: "closed", closedAt: NOW - 8 * DAY })],
			},
			NOW,
		);
		expect(entries).toEqual([]);
		expect(ended.map((e) => [e.kind, e.id, e.name, e.what, e.how])).toEqual([
			["link", "l1", "Concert video.mp4", "Link", "Taken back yesterday"],
			["receive", "l2", "Photos", "Link", "Expired 3 days ago"],
			["room", "r1", "Birthday pictures", "Room", "Closed 8 days ago"],
		]);
	});
});

describe("how far it got", () => {
	const sentTo = (
		deviceId: string,
		arrivedAt: number | null,
		sentAt = NOW,
	) => ({
		deviceId,
		deviceName: deviceId === "phone" ? "iPhone" : "MacBook",
		sentAt,
		arrivedAt,
	});

	test("waiting says so, and says neod is not open there only when it is not", () => {
		expect(say({ items: [item({ sends: [sentTo("phone", null)] })] })).toEqual({
			dot: "warn",
			text: "Waiting for iPhone",
			sub: "neod is not open there",
			soon: false,
		});
		expect(say({ items: [item({ sends: [sentTo("mac", null)] })] }).sub).toBe(
			"",
		);
	});

	test("arrived, a send that still waits before one that arrived, and nothing sent", () => {
		expect(
			say({ items: [item({ sends: [sentTo("mac", NOW)] })] }),
		).toMatchObject({ dot: "ok", text: "Arrived on MacBook", sub: "" });
		expect(
			say({
				items: [
					item({
						sends: [sentTo("mac", NOW, NOW), sentTo("phone", null, NOW - HOUR)],
					}),
				],
			}).text,
		).toBe("Waiting for iPhone");
		expect(say({ items: [item()] })).toMatchObject({
			dot: "neutral",
			text: "On all my devices",
		});
	});

	test("a link: not opened, opened, downloaded", () => {
		const until = `Until ${formatWeekdayDate(NOW + 6 * DAY)}`;
		expect(say({ links: [link()] })).toEqual({
			dot: "neutral",
			text: "Not opened yet",
			sub: until,
			soon: false,
		});
		expect(say({ links: [link({ uses: 2 })] })).toMatchObject({
			dot: "info",
			text: "Opened, not downloaded",
		});
		expect(say({ links: [link({ uses: 2, downloads: 1 })] })).toMatchObject({
			dot: "ok",
			text: "Downloaded once",
		});
		expect(say({ links: [link({ downloads: 4 })] }).text).toBe(
			"Downloaded 4 times",
		);
	});

	test("a link that ends today or tomorrow says so, and stands out", () => {
		expect(say({ links: [link({ expiresAt: NOW + DAY })] })).toMatchObject({
			sub: "Expires tomorrow",
			soon: true,
		});
		expect(say({ links: [link({ expiresAt: NOW + HOUR })] })).toMatchObject({
			sub: "Expires today",
			soon: true,
		});
	});

	test("a link whose file is still uploading says so", () => {
		const uploading = link({
			uploading: true,
			itemId: null,
			itemName: null,
			itemKind: undefined,
			itemSize: undefined,
		});
		expect(say({ links: [uploading] })).toMatchObject({
			dot: "warn",
			text: "Still uploading",
			sub: "The link works when it is done",
		});
	});

	test("a link to receive files counts them", () => {
		const receive = (files: number) =>
			say({ links: [link({ kind: "upload", itemId: null, files })] }).text;
		expect(receive(0)).toBe("Nothing received yet");
		expect(receive(1)).toBe("1 file received");
		expect(receive(3)).toBe("3 files received");
	});

	test("a room says who is in it", () => {
		const here = (present: number) => say({ rooms: [room({ present })] }).text;
		expect(here(0)).toBe("Nobody in it now");
		expect(here(1)).toBe("1 person in it");
		expect(here(2)).toBe("2 people in it");
	});

	test("what a guest sent says when it goes away, or that it is kept", () => {
		const guest = (over: Partial<DropItemView>) =>
			say({ items: [item({ origin: { by: "guest" }, ...over })] });
		expect(guest({ expiresAt: NOW + 6 * DAY })).toEqual({
			dot: "neutral",
			text: "From a guest",
			sub: "Goes away in 6 days",
			soon: false,
		});
		expect(guest({ expiresAt: NOW + HOUR })).toMatchObject({
			sub: "Goes away today",
			soon: true,
		});
		expect(guest({ expiresAt: NOW + DAY })).toMatchObject({
			sub: "Goes away tomorrow",
			soon: true,
		});
		expect(guest({ kept: true })).toMatchObject({ sub: "Kept" });
	});
});

describe("a guest's item that is still needed", () => {
	const past = { origin: { by: "guest" as const }, expiresAt: NOW - DAY };

	test("says it stays while it is shared, not that it goes today", () => {
		const hands = link({ itemId: "i1" });
		const entries = entriesOf(
			{ ...none, items: [item(past)], links: [hands] },
			NOW,
		).entries.filter((e) => e.kind === "received");
		expect(entries.map((e) => stateOf(e, devices, NOW))).toEqual([
			{
				dot: "neutral",
				text: "From a guest",
				sub: "Stays while it is shared",
				soon: false,
			},
		]);
	});

	test("says what a send of it waits for", () => {
		const sends = [
			{
				deviceId: "phone",
				deviceName: "iPhone",
				sentAt: NOW,
				arrivedAt: null,
			},
		];
		expect(say({ items: [item({ ...past, sends })] })).toMatchObject({
			dot: "warn",
			text: "Waiting for iPhone",
			sub: "neod is not open there",
		});
	});
});

describe("searching", () => {
	const inRoom = item({
		kind: "text",
		name: "gate code",
		origin: { by: "owner", deviceId: "mac", roomId: "r1" },
	});

	test("finds what the owner put into an open room, and the row says which", () => {
		const { entries } = entriesOf(
			{ ...none, items: [inRoom], rooms: [room()] },
			NOW,
			{ roomItems: true },
		);
		const found = entries.find((e) => e.kind === "device");
		expect(found && metaOf(found, [room()], NOW)).toBe(
			"In room Birthday pictures · Text · 1 hour ago",
		);
	});
});

describe("who it is for, how big and when", () => {
	const meta = (input: Partial<typeof none>, rooms: DropRoomView[] = []) =>
		metaOf(only({ ...none, ...input }), rooms, NOW);

	test("each kind of row", () => {
		expect(
			meta({
				items: [
					item({
						sends: [
							{
								deviceId: "phone",
								deviceName: "iPhone",
								sentAt: NOW,
								arrivedAt: null,
							},
						],
					}),
				],
			}),
		).toBe("For iPhone · 52 kB · 1 hour ago");
		expect(meta({ items: [item({ kind: "text" })] })).toBe(
			"For my devices · Text · 1 hour ago",
		);
		// what came in with an upload key says which
		expect(
			meta({
				items: [
					item({
						origin: { by: "owner", deviceId: "token:t1", label: "Shortcut" },
					}),
				],
			}),
		).toBe("From Shortcut · 52 kB · 1 hour ago");
		expect(
			meta({ links: [link({ itemKind: "folder", itemFiles: 3 })] }),
		).toMatch(/^Link for someone else · 3 files, .* · 2 hours ago$/);
		expect(
			meta({
				links: [
					link({
						kind: "upload",
						capBytes: 2_000_000_000,
						usedBytes: 310_000_000,
					}),
				],
			}),
		).toMatch(/^Link to send me files · 310 MB of 2 GB · /);
		expect(meta({ rooms: [room()] })).toBe(
			"Room · 8 files, 120 MB of 2 GB · 3 days ago",
		);
		expect(meta({ rooms: [room({ files: 0, usedBytes: 0 })] })).toBe(
			"Room · 3 days ago",
		);
		// the owner's own files are in the room too, and take nothing of the guests' limit
		expect(
			meta({ rooms: [room({ files: 0, ownFiles: 3, usedBytes: 0 })] }),
		).toBe("Room · 3 files · 3 days ago");
		expect(meta({ rooms: [room({ ownFiles: 1 })] })).toBe(
			"Room · 9 files, 120 MB of 2 GB · 3 days ago",
		);
		expect(
			meta(
				{
					items: [
						item({ origin: { by: "guest", roomId: "r1", label: "Robin" } }),
					],
				},
				[room()],
			),
		).toBe("From Robin, room Birthday pictures · 52 kB · 1 hour ago");
		expect(meta({ items: [item({ origin: { by: "guest" } })] })).toBe(
			"From a guest · 52 kB · 1 hour ago",
		);
		expect(
			meta({
				items: [
					item({ origin: { by: "guest", linkId: "l2", label: "Wedding" } }),
				],
			}),
		).toBe("From a guest, link Wedding · 52 kB · 1 hour ago");
	});
});

describe("the icon", () => {
	const icon = (over: Partial<DropItemView>) =>
		iconOf(only({ ...none, items: [item(over)] }));

	test("a picture and a video show as one, by the name's ending before the kind", () => {
		expect(icon({ name: "beach.JPG" })).toBe("image");
		expect(icon({ name: "cake.mp4" })).toBe("video");
		expect(icon({ name: "Invoice.pdf" })).toBe("file-text");
		expect(icon({ name: "Pasted picture", kind: "image" })).toBe("image");
		expect(icon({ name: "holiday.jpg", kind: "folder" })).toBe("folder");
		expect(icon({ name: "see cake.mp4", kind: "text" })).toBe("clipboard");
	});

	test("a link shows what it hands out the same way", () => {
		expect(iconOf(only({ ...none, links: [link()] }))).toBe("video");
	});
});

describe("the chips and the search", () => {
	const { entries } = entriesOf(
		{
			items: [
				item(),
				item({ id: "i2", origin: { by: "guest" }, createdAt: NOW - 2 }),
			],
			links: [link(), link({ id: "l2", kind: "upload", title: "Wedding" })],
			rooms: [room()],
		},
		NOW,
	);
	const shown = (filter: Parameters<typeof inFilter>[1]) =>
		entries
			.filter((e) => inFilter(e, filter))
			.map((e) => e.kind)
			.sort();

	test("chips", () => {
		expect(shown("all")).toHaveLength(5);
		expect(shown("mydevices")).toEqual(["device"]);
		expect(shown("links")).toEqual(["link", "receive"]);
		expect(shown("rooms")).toEqual(["room"]);
		expect(shown("received")).toEqual(["receive", "received"]);
	});

	test("links and rooms are searched here; items come already searched", () => {
		const found = entries.filter((e) => matches(e, "wedd")).map((e) => e.kind);
		expect(found.sort()).toEqual(["device", "receive", "received"]);
		expect(entries.filter((e) => e.kind === "room").map(nameOf)).toEqual([
			"Birthday pictures",
		]);
	});
});

describe("icons by name", () => {
	it("shows an archive for a packed file", () => {
		for (const name of ["a.zip", "b.tar.gz", "c.7z", "D.RAR"]) {
			expect(iconFor("file", name)).toBe("archive");
		}
		expect(iconFor("file", "zip.txt")).toBe("file-text");
		expect(iconFor("folder", "a.zip")).toBe("folder");
	});
});

describe("many files through one link or room", () => {
	const received = (n: number, origin: { linkId?: string; roomId?: string }) =>
		Array.from({ length: n }, (_, i) =>
			item({
				id: `${origin.linkId ?? origin.roomId}-${i}`,
				size: 100,
				origin: { by: "guest", ...origin },
				createdAt: NOW - i * HOUR,
			}),
		);
	const rowsOf = (items: DropItemView[]) =>
		foldReceived(entriesOf({ items, links: [], rooms: [] }, NOW).entries, {
			links: [link({ id: "l1", title: "Photos from the wedding" })],
			rooms: [room({ id: "r1", title: "Trip" })],
		}).map((r) =>
			"entry" in r
				? r.entry.id
				: `${r.fold.title}: ${r.fold.entries.length}, ${r.fold.size} B`,
		);

	test("three stay three rows, of four all but the newest are one", () => {
		expect(rowsOf(received(3, { linkId: "l1" }))).toEqual([
			"l1-0",
			"l1-1",
			"l1-2",
		]);
		expect(rowsOf(received(4, { linkId: "l1" }))).toEqual([
			"l1-0",
			"Photos from the wedding: 3, 300 B",
		]);
	});

	test("each link and room folds for itself, and other rows keep their place", () => {
		const mine = item({ id: "mine", createdAt: NOW - HOUR / 2 });
		expect(
			rowsOf([
				...received(5, { linkId: "l1" }),
				...received(4, { roomId: "r1" }),
				...received(2, { roomId: "gone" }),
				mine,
			]),
		).toEqual([
			"gone-0",
			"l1-0",
			"Photos from the wedding: 4, 400 B",
			"r1-0",
			"Trip: 3, 300 B",
			"mine",
			"gone-1",
		]);
	});

	test("texts are not folded: a zip of the files would leave them out", () => {
		const texts = received(5, { roomId: "r1" }).map((t) => ({
			...t,
			kind: "text" as const,
		}));
		expect(rowsOf(texts)).toHaveLength(5);
	});

	test("what the owner sent is never folded", () => {
		const own = Array.from({ length: 6 }, (_, i) => item({ id: `o${i}` }));
		expect(rowsOf(own)).toHaveLength(6);
	});
});
