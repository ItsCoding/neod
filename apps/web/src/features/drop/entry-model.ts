import type {
	DropDeviceView,
	DropItemView,
	DropLinkView,
	DropRoomView,
} from "@neo/shared";
import type { IconName } from "@/components/icons";
import { calendarDay, formatBytes, formatWeekdayDate } from "@/lib/format";
import { timeAgo } from "../settings/format";

// The one list of Drop: what was sent to the owner's devices, what guests sent, and the links and rooms, as rows that
// say who each is for and how far it got. Pure: the page reads the three lists and draws what comes out of here.

const DAY = 86_400_000;

export type Filter = "all" | "mydevices" | "links" | "rooms" | "received";

export const FILTERS: readonly { id: Filter; label: string }[] = [
	{ id: "all", label: "All" },
	{ id: "mydevices", label: "My devices" },
	{ id: "links", label: "Links" },
	{ id: "rooms", label: "Rooms" },
	{ id: "received", label: "Received" },
];

type Placed = { id: string; createdAt: number };

// One member per kind: a member with two kinds would not be told apart after two comparisons.
export type Entry = Placed &
	(
		| { kind: "device"; item: DropItemView }
		// `held`: an open link hands it out, so its date does not count while the link is open
		| { kind: "received"; item: DropItemView; held: boolean }
		| { kind: "link"; link: DropLinkView }
		| { kind: "receive"; link: DropLinkView }
		| { kind: "room"; room: DropRoomView }
	);

export type Ended = {
	kind: "link" | "receive" | "room";
	id: string;
	name: string;
	icon: IconName;
	what: "Link" | "Room";
	/** "Taken back yesterday". */
	how: string;
	endedAt: number;
};

export type State = {
	dot: "ok" | "warn" | "info" | "neutral";
	text: string;
	sub: string;
	/** It ends today or tomorrow. */
	soon: boolean;
};

const ITEM_ICON: Record<DropItemView["kind"], IconName> = {
	file: "file-text",
	folder: "folder",
	text: "clipboard",
	image: "image",
};

/** A file is stored as a file whatever it holds: a picture or a video is told by its name's ending. */
export function iconFor(kind: DropItemView["kind"], name: string): IconName {
	if (kind === "file") {
		if (/\.(jpe?g|png|gif|webp|heic|heif|avif|bmp|tiff?)$/i.test(name))
			return "image";
		if (/\.(mp4|m4v|mov|webm|mkv|avi)$/i.test(name)) return "video";
		if (/\.(zip|tar|gz|tgz|bz2|xz|zst|7z|rar)$/i.test(name)) return "archive";
	}
	return ITEM_ICON[kind];
}

const linkName = (link: DropLinkView) =>
	link.kind === "download" ? (link.itemName ?? link.title) : link.title;

const linkIcon = (link: DropLinkView): IconName =>
	link.kind === "upload"
		? "inbox"
		: link.itemKind
			? iconFor(link.itemKind, linkName(link))
			: "link";

export function nameOf(entry: Entry): string {
	if (entry.kind === "room") return entry.room.title;
	if (entry.kind === "link" || entry.kind === "receive")
		return linkName(entry.link);
	return entry.item.name;
}

export function iconOf(entry: Entry): IconName {
	if (entry.kind === "room") return "users";
	if (entry.kind === "link" || entry.kind === "receive")
		return linkIcon(entry.link);
	return iconFor(entry.item.kind, entry.item.name);
}

export function hasPassword(entry: Entry): boolean {
	if (entry.kind === "room") return entry.room.hasPassword;
	if (entry.kind === "link" || entry.kind === "receive")
		return entry.link.hasPassword;
	return false;
}

/** What one thing that ended says; newest end first in the list. */
function endedLink(link: DropLinkView, now: number): Ended {
	const revoked = link.state === "revoked" && link.revokedAt !== null;
	const endedAt = revoked ? (link.revokedAt as number) : link.expiresAt;
	return {
		kind: link.kind === "upload" ? "receive" : "link",
		id: link.id,
		name: linkName(link),
		icon: linkIcon(link),
		what: "Link",
		how: `${link.stopped ? "The upload stopped" : revoked ? "Taken back" : "Expired"} ${timeAgo(endedAt, now)}`,
		endedAt,
	};
}

function endedRoom(room: DropRoomView, now: number): Ended {
	const closed = room.state === "closed" && room.closedAt !== null;
	const endedAt = closed ? (room.closedAt as number) : room.expiresAt;
	return {
		kind: "room",
		id: room.id,
		name: room.title,
		icon: "users",
		what: "Room",
		how: `${closed ? "Closed" : "Expired"} ${timeAgo(endedAt, now)}`,
		endedAt,
	};
}

/**
 * The rows, newest first, and what ended. An item that an open download link hands out is that link's row, and what the
 * owner put into an open room is part of the room's row; both show as items again when the link or room has ended. What
 * a guest sent always has a row of its own. With `roomItems`, what the owner put into a room has a row too: a search finds
 * it by its text, which the room's row does not have, and "My devices" lists what the owner put there.
 */
export function entriesOf(
	input: {
		items: readonly DropItemView[];
		links: readonly DropLinkView[];
		rooms: readonly DropRoomView[];
	},
	now: number,
	{ roomItems = false } = {},
): { entries: Entry[]; ended: Ended[] } {
	const entries: Entry[] = [];
	const ended: Ended[] = [];
	const handedOut = new Set<string>();
	const openRooms = new Set<string>();
	for (const link of input.links) {
		if (link.state !== "active") {
			ended.push(endedLink(link, now));
			continue;
		}
		if (link.kind === "download" && link.itemId) handedOut.add(link.itemId);
		entries.push({
			kind: link.kind === "upload" ? "receive" : "link",
			id: link.id,
			createdAt: link.createdAt,
			link,
		});
	}
	for (const room of input.rooms) {
		if (room.state !== "open") {
			ended.push(endedRoom(room, now));
			continue;
		}
		openRooms.add(room.id);
		entries.push({
			kind: "room",
			id: room.id,
			createdAt: room.createdAt,
			room,
		});
	}
	for (const item of input.items) {
		const { origin } = item;
		const placed = { id: item.id, createdAt: item.createdAt, item };
		if (origin.by === "guest") {
			entries.push({
				...placed,
				kind: "received",
				held: handedOut.has(item.id),
			});
			continue;
		}
		if (handedOut.has(item.id)) continue;
		const inRoom = origin.roomId !== undefined && openRooms.has(origin.roomId);
		if (inRoom && !roomItems) continue;
		entries.push({ ...placed, kind: "device" });
	}
	entries.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
	ended.sort((a, b) => b.endedAt - a.endedAt);
	return { entries, ended };
}

/** This many files of one link or room have a row each; of more, all but the newest are one row. */
const UNFOLDED = 3;

/** The older files guests sent through one link or into one room, as one row under the newest. */
export type Fold = {
	/** `link=<id>` or `room=<id>`: what the server is asked for all of them with. */
	id: string;
	/** The link's or room's name; empty when it is not known. */
	title: string;
	entries: Entry[];
	size: number;
};
export type ListRow = { entry: Entry } | { fold: Fold };

/** The rows with the received files of each link or room folded, in the order of the entries. */
export function foldReceived(
	entries: readonly Entry[],
	names: {
		links: readonly DropLinkView[];
		rooms: readonly DropRoomView[];
	},
): ListRow[] {
	const groupOf = (entry: Entry): string | undefined => {
		// a text is no file: "Download all" of the fold would leave it out
		if (entry.kind !== "received" || entry.item.kind === "text")
			return undefined;
		const { origin } = entry.item;
		if (origin.by === "guest" && origin.linkId) return `link=${origin.linkId}`;
		return origin.roomId ? `room=${origin.roomId}` : undefined;
	};
	const groups = new Map<string, Entry[]>();
	for (const entry of entries) {
		const id = groupOf(entry);
		if (id) groups.set(id, [...(groups.get(id) ?? []), entry]);
	}
	const rows: ListRow[] = [];
	for (const entry of entries) {
		const id = groupOf(entry);
		const group = id === undefined ? undefined : groups.get(id);
		if (!id || !group || group.length <= UNFOLDED) {
			rows.push({ entry });
			continue;
		}
		if (group[0] !== entry) continue;
		const older = group.slice(1);
		const own = id.slice(5);
		rows.push(
			{ entry },
			{
				fold: {
					id,
					title:
						(id.startsWith("link=")
							? names.links.find((l) => l.id === own)?.title
							: names.rooms.find((r) => r.id === own)?.title) ?? "",
					entries: older,
					size: older.reduce(
						(sum, e) => sum + (e.kind === "received" ? e.item.size : 0),
						0,
					),
				},
			},
		);
	}
	return rows;
}

/** Whether a row, open or ended, belongs under a chip. */
export function inFilter(
	entry: { kind: Entry["kind"] },
	filter: Filter,
): boolean {
	switch (filter) {
		case "all":
			return true;
		case "mydevices":
			return entry.kind === "device";
		case "links":
			return entry.kind === "link" || entry.kind === "receive";
		case "rooms":
			return entry.kind === "room";
		case "received":
			return entry.kind === "received" || entry.kind === "receive";
	}
}

/** Whether a row is found: items are searched on the server (names and text), links and rooms here by their name. */
export function matches(entry: Entry, query: string): boolean {
	if (entry.kind === "device" || entry.kind === "received") return true;
	return nameOf(entry).toLowerCase().includes(query.trim().toLowerCase());
}

/** The send a row speaks of: the newest that still waits, else the newest. */
export function sendOf(item: DropItemView) {
	const sends = [...(item.sends ?? [])].sort((a, b) => b.sentAt - a.sentAt);
	return sends.find((s) => s.arrivedAt === null) ?? sends[0];
}

function until(expiresAt: number, now: number) {
	const day = calendarDay(expiresAt);
	if (day === calendarDay(now)) return { sub: "Expires today", soon: true };
	if (day === calendarDay(now + DAY))
		return { sub: "Expires tomorrow", soon: true };
	return { sub: `Until ${formatWeekdayDate(expiresAt)}`, soon: false };
}

function goes(item: DropItemView, held: boolean, now: number) {
	if (item.kept) return { sub: "Kept", soon: false };
	if (held) return { sub: "Stays while it is shared", soon: false };
	if (item.expiresAt === null) return { sub: "", soon: false };
	const day = calendarDay(item.expiresAt);
	if (item.expiresAt <= now || day === calendarDay(now))
		return { sub: "Goes away today", soon: true };
	if (day === calendarDay(now + DAY))
		return { sub: "Goes away tomorrow", soon: true };
	const days = Math.ceil((item.expiresAt - now) / DAY);
	return { sub: `Goes away in ${days} days`, soon: false };
}

/** A send its device has not said it got. */
function waiting(
	send: { deviceId: string; deviceName: string },
	devices: readonly DropDeviceView[],
): State {
	const open = devices.find((d) => d.id === send.deviceId)?.open;
	return {
		dot: "warn",
		text: `Waiting for ${send.deviceName}`,
		sub: open === false ? "neod is not open there" : "",
		soon: false,
	};
}

export function stateOf(
	entry: Entry,
	devices: readonly DropDeviceView[],
	now: number,
): State {
	if (entry.kind === "device") {
		const send = sendOf(entry.item);
		if (!send)
			return {
				dot: "neutral",
				text: "On all my devices",
				sub: "",
				soon: false,
			};
		if (send.arrivedAt !== null)
			return {
				dot: "ok",
				text: `Arrived on ${send.deviceName}`,
				sub: "",
				soon: false,
			};
		return waiting(send, devices);
	}
	if (entry.kind === "received") {
		const waits = sendOf(entry.item);
		if (waits && waits.arrivedAt === null) return waiting(waits, devices);
		return {
			dot: "neutral",
			text: "From a guest",
			...goes(entry.item, entry.held, now),
		};
	}
	if (entry.kind === "room") {
		const n = entry.room.present;
		return {
			dot: "ok",
			text:
				n === 0
					? "Nobody in it now"
					: n === 1
						? "1 person in it"
						: `${n} people in it`,
			...until(entry.room.expiresAt, now),
		};
	}
	const { link } = entry;
	const ends = until(link.expiresAt, now);
	if (entry.kind === "receive") {
		const n = link.files ?? 0;
		return n === 0
			? { dot: "neutral", text: "Nothing received yet", ...ends }
			: {
					dot: "ok",
					text: `${n} ${n === 1 ? "file" : "files"} received`,
					...ends,
				};
	}
	if (link.uploading) {
		return {
			dot: "warn",
			text: "Still uploading",
			sub: "The link works when it is done",
			soon: false,
		};
	}
	const taken = link.downloads ?? 0;
	if (taken > 0)
		return {
			dot: "ok",
			text: `Downloaded ${taken === 1 ? "once" : `${taken} times`}`,
			...ends,
		};
	return link.uses > 0
		? { dot: "info", text: "Opened, not downloaded", ...ends }
		: { dot: "neutral", text: "Not opened yet", ...ends };
}

const sizeOf = (
	kind: DropItemView["kind"] | undefined,
	size: number | undefined,
	files: number | undefined,
) => {
	if (kind === "text") return "Text";
	if (size === undefined) return "";
	if (kind === "folder" && files !== undefined)
		return `${files} ${files === 1 ? "file" : "files"}, ${formatBytes(size)}`;
	return formatBytes(size);
};

const usedOf = (used: number, cap: number | null) =>
	cap !== null
		? `${formatBytes(used)} of ${formatBytes(cap)}`
		: used > 0
			? formatBytes(used)
			: "";

/** The line under a name: who it is for, how big, when. */
export function metaOf(
	entry: Entry,
	rooms: readonly Pick<DropRoomView, "id" | "title" | "state">[],
	now: number,
): string {
	const parts: string[] = [];
	if (entry.kind === "device") {
		const send = sendOf(entry.item);
		const { kind, size, fileCount, origin } = entry.item;
		// What came in with an upload key (the iPhone Shortcut) says which, so it can be told from the rest.
		const from = origin.by === "owner" ? origin.label : undefined;
		const room = rooms.find(
			(r) => r.id === origin.roomId && r.state === "open",
		)?.title;
		parts.push(
			send
				? `For ${send.deviceName}`
				: from
					? `From ${from}`
					: room
						? `In room ${room}`
						: "For my devices",
			sizeOf(kind, size, fileCount),
		);
	} else if (entry.kind === "received") {
		const { origin, kind, size, fileCount } = entry.item;
		// A guest who came through a link has no name; the item carries the link's.
		const link =
			origin.by === "guest" && origin.linkId !== undefined
				? origin.label
				: undefined;
		const who =
			origin.by === "guest" && origin.linkId === undefined && origin.label
				? origin.label
				: "a guest";
		const room = rooms.find((r) => r.id === origin.roomId)?.title;
		const through = link ? `, link ${link}` : room ? `, room ${room}` : "";
		parts.push(`From ${who}${through}`, sizeOf(kind, size, fileCount));
	} else if (entry.kind === "room") {
		const { files = 0, ownFiles = 0, usedBytes, capBytes } = entry.room;
		const count = files + ownFiles;
		const said = `${count} ${count === 1 ? "file" : "files"}`;
		parts.push(
			"Room",
			// the limit is for what guests send: it is said when they sent something
			count === 0
				? ""
				: files === 0
					? said
					: `${said}, ${usedOf(usedBytes, capBytes)}`,
		);
	} else if (entry.kind === "receive") {
		const { usedBytes, capBytes } = entry.link;
		parts.push("Link to send me files", usedOf(usedBytes, capBytes));
	} else {
		const { itemKind, itemSize, itemFiles } = entry.link;
		parts.push("Link for someone else", sizeOf(itemKind, itemSize, itemFiles));
	}
	parts.push(timeAgo(entry.createdAt, now));
	return parts.filter(Boolean).join(" · ");
}
