import { z } from "zod";
import { DataDiskId, DataSlot } from "./data-disks.js";
import { FilePath, FilesWhere } from "./files.js";
import { MountName } from "./storage.js";

// neo Drop (docs/superpowers/specs/2026-11-27-drop-design.md): what the server, the web app and (from D2) the public service agree on.

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;

/** The largest chunk of a resumable upload (Cloudflare's request limit is 100 MB). */
export const CHUNK_MAX_BYTES = 50 * MIB;
/** The largest inline text item. */
export const TEXT_MAX_BYTES = 65536;
/** The most files one folder upload may declare. */
export const FOLDER_MAX_FILES = 20000;

/**
 * A name as it is shown: a character that turns the reading direction becomes a mark that is seen, so one kind of file cannot
 * read as another.
 */
export const shownName = (name: string): string =>
	name.replace(/\p{Bidi_Control}/gu, "\ufffd");

export const DropItemKind = z.enum(["file", "folder", "text", "image"]);
export type DropItemKind = z.infer<typeof DropItemKind>;

/** Where an item came from: one of the owner's devices (or an upload-only token), or a guest through a link or a room. */
export const DropOrigin = z.discriminatedUnion("by", [
	z.object({
		by: z.literal("owner"),
		deviceId: z.string().min(1).max(100),
		/** The name an upload-only token gave (set for `token:<id>` devices). */
		label: z.string().max(80).optional(),
		roomId: z.string().optional(),
	}),
	z.object({
		by: z.literal("guest"),
		roomId: z.string().optional(),
		linkId: z.string().optional(),
		label: z.string().max(80).optional(),
	}),
]);
export type DropOrigin = z.infer<typeof DropOrigin>;

/** A send of an item to one of the owner's devices: waiting until that device says it got it. */
export const DropSendView = z.object({
	deviceId: z.string(),
	deviceName: z.string(),
	sentAt: z.number(),
	arrivedAt: z.number().nullable(),
});
export type DropSendView = z.infer<typeof DropSendView>;

export const DropItemView = z.object({
	id: z.string(),
	kind: DropItemKind,
	name: z.string(),
	size: z.number().int().nonnegative(),
	/** The text of a `text` item. */
	text: z.string().optional(),
	origin: DropOrigin,
	createdAt: z.number(),
	kept: z.boolean(),
	/** Epoch milliseconds when a guest item goes away; null for owner items and kept ones. */
	expiresAt: z.number().nullable(),
	/** The number of files of a folder item. */
	fileCount: z.number().int().nonnegative().optional(),
	/** The devices it was sent to; left out when it was sent to none. Only the panel is told. */
	sends: z.array(DropSendView).optional(),
});
export type DropItemView = z.infer<typeof DropItemView>;

/** The path under a NAS share: no leading slash, no `..`, no backslash or control characters. May be empty (the share's root). */
const NasSubdir = z
	.string()
	.max(200)
	.refine(
		(value) =>
			!value.startsWith("/") &&
			!value.includes("\\") &&
			// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
			!/[\u0000-\u001f\u007f]/.test(value) &&
			!value.split("/").includes(".."),
		{ message: "must be a relative folder without '..'" },
	);

export const DropTarget = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("local") }),
	z.object({ kind: z.literal("nas"), share: MountName, subdir: NasSubdir }),
	/**
	 * A data disk (Disk > Drives), by its place and its own id: Drop has a folder of its own there. Another disk that gets the place
	 * later is not Drop's until the owner chooses it.
	 */
	z.object({
		kind: z.literal("disk"),
		disk: DataSlot,
		diskId: DataDiskId,
	}),
]);
export type DropTarget = z.infer<typeof DropTarget>;

export const DropSettingsSchema = z.object({
	target: DropTarget,
	quotaBytes: z.number().int().min(GIB),
	defaultCapBytes: z.number().int().min(MIB),
	defaultExpiryDays: z.number().int().min(1).max(30),
	/** The public hostname of the links and rooms (D2); null until it is published. */
	publicHostname: z.string().min(1).max(253).nullable(),
});
export type DropSettings = z.infer<typeof DropSettingsSchema>;

export const DEFAULT_DROP_SETTINGS: DropSettings = {
	target: { kind: "local" },
	quotaBytes: 50 * GIB,
	defaultCapBytes: 2_000_000_000,
	defaultExpiryDays: 7,
	publicHostname: null,
};

/** Settings as the owner changes them: the public hostname is set by publishing, not here. */
export const DropSettingsInput = DropSettingsSchema.omit({
	publicHostname: true,
});
export type DropSettingsInput = z.infer<typeof DropSettingsInput>;
/** What one save changes. The rest stays as it is stored, also when another card or device changed it meanwhile. */
export const DropSettingsChange = DropSettingsInput.partial().extend({
	/** The owner knows that the chosen data disk is not encrypted; without it such a disk is refused. Not stored. */
	acceptPlain: z.literal(true).optional(),
});
export type DropSettingsChange = z.infer<typeof DropSettingsChange>;

/** The relative path of one file of a folder upload, and its size. The chunks are the files' bytes in this order. */
export const UploadFileEntry = z.object({
	path: z.string().min(1).max(4096),
	size: z.number().int().nonnegative(),
});
export type UploadFileEntry = z.infer<typeof UploadFileEntry>;

export const UploadBeginInput = z
	.object({
		name: z.string().min(1).max(1024),
		size: z.number().int().nonnegative(),
		kind: z.enum(["file", "folder", "image"]),
		relPaths: z.array(UploadFileEntry).min(1).max(FOLDER_MAX_FILES).optional(),
	})
	.refine((v) => (v.kind === "folder") === (v.relPaths !== undefined), {
		message: "a folder upload needs relPaths, other uploads must not have any",
	});
export type UploadBeginInput = z.infer<typeof UploadBeginInput>;

export const UploadBeginOutput = z.object({
	id: z.string(),
	chunkBytes: z.number().int().positive(),
});
export type UploadBeginOutput = z.infer<typeof UploadBeginOutput>;

/** One of the owner's devices: a signed-in session of a browser. */
export const DropDeviceView = z.object({
	id: z.string(),
	name: z.string(),
	createdAt: z.number(),
	lastSeenAt: z.number(),
	/** Whether a page of neod is open on it now. */
	open: z.boolean().optional(),
});
export type DropDeviceView = z.infer<typeof DropDeviceView>;

export const DeviceName = z.string().trim().min(1).max(40);

export const DropListInput = z.object({
	query: z.string().max(200).optional(),
	cursor: z.string().max(100).optional(),
	limit: z.number().int().min(1).max(100).default(50),
});
export type DropListInput = z.infer<typeof DropListInput>;

export const DropListOutput = z.object({
	items: z.array(DropItemView),
	nextCursor: z.string().nullable(),
});
export type DropListOutput = z.infer<typeof DropListOutput>;

export const DropUsage = z.object({
	usedBytes: z.number(),
	quotaBytes: z.number(),
	/** Whether the Drop folder lies inside the encrypted state. */
	encrypted: z.boolean(),
	/** Why it is not (shown under the bar). */
	encryptionNote: z.string().nullable(),
	target: z.enum(["local", "nas", "disk"]),
	/** Folders in the items folder of a share or a data disk that neo has no record of (the hourly clean-up counts them and leaves them alone). */
	unknownFolders: z.number().int().nonnegative(),
});
export type DropUsage = z.infer<typeof DropUsage>;

/** What `drop.watch` yields. `sendTo` goes only to the session of the target device. */
export const DropEvent = z.discriminatedUnion("type", [
	z.object({ type: z.literal("item.added"), item: DropItemView }),
	z.object({ type: z.literal("item.changed"), item: DropItemView }),
	z.object({ type: z.literal("item.removed"), id: z.string() }),
	z.object({
		type: z.literal("sendTo"),
		item: DropItemView,
		from: z.object({ deviceId: z.string(), name: z.string() }),
	}),
	z.object({ type: z.literal("devices") }),
	/** A link or a room was made, changed, ended or used: read them again. */
	z.object({ type: z.literal("links") }),
]);
export type DropEvent = z.infer<typeof DropEvent>;

// ---- Links (D2) ----------------------------------------------------------------------------------------------------------

/** The password of a link or room: 12 to 512 characters. */
export const LinkPassword = z.string().min(12).max(512);
/** A link lasts 1 to 30 days. */
export const LinkExpiryDays = z.number().int().min(1).max(30);
/** How long an ended link or room stays in the owner's list. */
export const DROP_ENDED_KEEP_DAYS = 30;
/**
 * How long what a guest sent stays when nobody keeps it: from its arrival, and at least as long again from the day its
 * link or room ended.
 */
export const DROP_GUEST_KEEP_DAYS = 7;

/** What a link may be given besides what it shows. */
export const DropLinkOptions = z.strictObject({
	expiresDays: LinkExpiryDays.optional(),
	password: LinkPassword.optional(),
	/** An upload-only link: the most bytes guests may send through it (default: the setting, 2 GB). */
	capBytes: z.number().int().positive().optional(),
});
export type DropLinkOptions = z.infer<typeof DropLinkOptions>;

export const DropLinkKind = z.enum(["download", "upload"]);
export type DropLinkKind = z.infer<typeof DropLinkKind>;

export const DropLinkCreateInput = z.discriminatedUnion("kind", [
	DropLinkOptions.extend({
		kind: z.literal("download"),
		itemId: z.string().min(1).max(100),
	}),
	DropLinkOptions.extend({
		kind: z.literal("upload"),
		title: z.string().trim().min(1).max(80),
	}),
]);
export type DropLinkCreateInput = z.infer<typeof DropLinkCreateInput>;

/** The most items one link takes together. */
export const DROP_BUNDLE_MAX_ITEMS = 100;

/** One link for several items: neod copies them into one folder, which lives as long as the link. */
export const DropLinkBundleInput = z.strictObject({
	itemIds: z
		.array(z.string().min(1).max(100))
		.min(2)
		.max(DROP_BUNDLE_MAX_ITEMS),
	expiresDays: LinkExpiryDays.optional(),
	password: LinkPassword.optional(),
});
export type DropLinkBundleInput = z.infer<typeof DropLinkBundleInput>;

/** A download link for a file the owner is still uploading; it hands the file out when the upload is done. */
export const DropLinkAheadInput = z.strictObject({
	uploadId: z.string().min(1).max(100),
	expiresDays: LinkExpiryDays.optional(),
	password: LinkPassword.optional(),
});
export type DropLinkAheadInput = z.infer<typeof DropLinkAheadInput>;

/**
 * What can be changed of an open link; its address stays. What is left out stays as it is. `password: null` takes the
 * password off. `expiresDays` counts from now.
 */
export const DropLinkUpdateInput = z.strictObject({
	id: z.string().min(1).max(100),
	title: z.string().trim().min(1).max(80).optional(),
	expiresDays: LinkExpiryDays.optional(),
	password: LinkPassword.nullable().optional(),
	/** An upload-only link: the most bytes guests may send through it. */
	capBytes: z.number().int().positive().optional(),
});
export type DropLinkUpdateInput = z.infer<typeof DropLinkUpdateInput>;

export const DropLinkView = z.object({
	id: z.string(),
	kind: DropLinkKind,
	title: z.string(),
	/** The item a download link hands out, and its name. */
	itemId: z.string().nullable(),
	itemName: z.string().nullable(),
	/** What a download link hands out: its kind, its size and, for a folder, how many files. */
	itemKind: DropItemKind.optional(),
	itemSize: z.number().int().nonnegative().optional(),
	itemFiles: z.number().int().nonnegative().optional(),
	/** An upload-only link: how many things guests sent through it that are still there. */
	files: z.number().int().nonnegative().optional(),
	createdAt: z.number(),
	expiresAt: z.number(),
	hasPassword: z.boolean(),
	capBytes: z.number().nullable(),
	usedBytes: z.number(),
	uses: z.number().int().nonnegative(),
	lastUsedAt: z.number().nullable(),
	/** How often the whole file (or zip) was taken, and when last. Nothing about who took it. */
	downloads: z.number().int().nonnegative().optional(),
	lastDownloadAt: z.number().nullable().optional(),
	revokedAt: z.number().nullable(),
	state: z.enum(["active", "expired", "revoked"]),
	/** Whether neod can show its address again (`links.address`). */
	canCopy: z.boolean().optional(),
	/** The file of this download link is still being uploaded. */
	uploading: z.boolean().optional(),
	/** The link ended because the upload of its file stopped. */
	stopped: z.boolean().optional(),
});
export type DropLinkView = z.infer<typeof DropLinkView>;

const Handout = z.object({ id: z.string(), title: z.string() });

/** Where else an item is handed out from, asked before it is taken back. */
export const DropHandoutsView = z.object({
	/** Open links that hand out a copy of it: they go on when it is removed. */
	copies: z.array(Handout),
	/** Open links to the item itself, and open rooms it is in: they lose it with the item. */
	links: z.array(Handout),
	rooms: z.array(Handout),
});
export type DropHandoutsView = z.infer<typeof DropHandoutsView>;

const HandoutIds = z.array(z.string().min(1).max(100)).max(1000);

export const DropItemRemoveInput = z.strictObject({
	id: z.string().min(1).max(100),
	/** What the page showed to hand the item out: when there is more by now, nothing is removed. */
	seen: HandoutIds.optional(),
	/** Of the copies shown, the links to end with the item. */
	takeBack: HandoutIds.optional(),
});
export type DropItemRemoveInput = z.infer<typeof DropItemRemoveInput>;

export const DropItemRemoved = z.object({
	ok: z.boolean(),
	/** Why nothing was removed: what hands the item out now. */
	handouts: DropHandoutsView.optional(),
});
export type DropItemRemoved = z.infer<typeof DropItemRemoved>;

/** The address of an open link or room, asked for again. */
export const DropAddress = z.object({ url: z.string() });
export type DropAddress = z.infer<typeof DropAddress>;

/** A link as made: the view and the address with the token in it. The token is shown here and nowhere else. */
export const DropLinkCreated = z.object({
	link: DropLinkView,
	url: z.string(),
});
export type DropLinkCreated = z.infer<typeof DropLinkCreated>;

/** "Share link" in the Files app: a file or folder of the host (or of a machine) becomes a frozen copy, then a download link. */
export const ShareFromFilesInput = DropLinkOptions.extend({
	path: FilePath,
	...FilesWhere.shape,
});
export type ShareFromFilesInput = z.infer<typeof ShareFromFilesInput>;

/** Where a share from Files is: still copying (progress), done (the link), or failed. */
export const DropFreezeStatus = z.discriminatedUnion("state", [
	z.object({
		state: z.literal("running"),
		jobId: z.string(),
		copiedBytes: z.number(),
		totalBytes: z.number(),
		skipped: z.number().int().nonnegative().optional(),
	}),
	z.object({
		state: z.literal("done"),
		jobId: z.string(),
		created: DropLinkCreated,
		/** What a folder's zip left out (links, special files, mounts, unreadable files). */
		skipped: z.number().int().nonnegative().optional(),
	}),
	z.object({
		state: z.literal("failed"),
		jobId: z.string(),
		error: z.string(),
		/** The items that were taken back while their copy was made. */
		gone: z.array(z.string()).optional(),
	}),
]);
export type DropFreezeStatus = z.infer<typeof DropFreezeStatus>;

/** What Drop's settings show of the public hostname: the name (when published), and whether one can be made now. */
export const DropPublishingStatus = z.object({
	hostname: z.string().nullable(),
	/** The domain a name is made under (`<label>.<base>`); null before the base domain is set. */
	base: z.string().nullable(),
	/** Why no name can be made now (no base domain, no Cloudflare tunnel); null when one can. */
	reason: z.string().nullable(),
});
export type DropPublishingStatus = z.infer<typeof DropPublishingStatus>;

export const DropPublishInput = z.strictObject({
	label: z
		.string()
		.min(1)
		.max(63)
		.regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/, {
			message: "lowercase letters, digits and dashes",
		}),
});
export type DropPublishInput = z.infer<typeof DropPublishInput>;

// ---- Rooms (D3) ----------------------------------------------------------------------------------------------------------

/** The name a guest gives in a room (1 to 40 characters). */
export const RoomLabel = z.string().trim().min(1).max(40);
/** The most a signalling message of direct mode may carry (an offer, an answer or an ICE candidate, as text). */
export const SIGNAL_MAX_BYTES = 16 * 1024;
/** The id the owner has in a room's member list and as the target of a signalling message. */
export const OWNER_MEMBER = "owner";

export const DropRoomCreateInput = z.strictObject({
	title: z.string().trim().min(1).max(80),
	expiresDays: LinkExpiryDays.optional(),
	password: LinkPassword.optional(),
	/** The most bytes guests may send into the room (default: the setting, 2 GB). */
	capBytes: z.number().int().positive().optional(),
	/** Whether members may send a file straight to each other (WebRTC), without the NUC. */
	directAllowed: z.boolean().default(false),
	/** The owner's items that are in the room from the start. */
	itemIds: z
		.array(z.string().min(1).max(100))
		.min(1)
		.max(DROP_BUNDLE_MAX_ITEMS)
		.optional(),
});
export type DropRoomCreateInput = z.input<typeof DropRoomCreateInput>;

/** What can be changed of an open room, like a link; also whether members may send straight to each other. */
export const DropRoomUpdateInput = DropLinkUpdateInput.extend({
	directAllowed: z.boolean().optional(),
});
export type DropRoomUpdateInput = z.infer<typeof DropRoomUpdateInput>;

export const DropRoomView = z.object({
	id: z.string(),
	title: z.string(),
	createdAt: z.number(),
	expiresAt: z.number(),
	hasPassword: z.boolean(),
	capBytes: z.number(),
	/** What guests have sent and what their open uploads hold. */
	usedBytes: z.number(),
	/** How many things guests sent into the room that are still there. */
	files: z.number().int().nonnegative().optional(),
	/** How many files and folders of the owner's are in it. */
	ownFiles: z.number().int().nonnegative().optional(),
	directAllowed: z.boolean(),
	closedAt: z.number().nullable(),
	state: z.enum(["open", "expired", "closed"]),
	/** Guests who are here now (not counting the owner). */
	present: z.number().int().nonnegative(),
	/** Whether neod can show its address again (`rooms.address`). */
	canCopy: z.boolean().optional(),
});
export type DropRoomView = z.infer<typeof DropRoomView>;

/** A room as made: the view and the address with the token in it. The token is shown here and nowhere else. */
export const DropRoomCreated = z.object({
	room: DropRoomView,
	url: z.string(),
});
export type DropRoomCreated = z.infer<typeof DropRoomCreated>;

/** Someone in a room: a guest (a random id) or the owner (`OWNER_MEMBER`). */
export const RoomMember = z.object({ id: z.string(), label: z.string() });
export type RoomMember = z.infer<typeof RoomMember>;

/** An entry of a room's feed as everybody in the room sees it: no device ids, no paths. */
export const RoomItem = z.object({
	id: z.string(),
	kind: DropItemKind,
	name: z.string(),
	size: z.number().int().nonnegative(),
	text: z.string().optional(),
	by: z.enum(["owner", "guest"]),
	/** Who sent it: the guest's name, or "Owner". */
	label: z.string(),
	createdAt: z.number(),
	/** Epoch milliseconds when a guest item goes away; null when kept or the owner's. */
	expiresAt: z.number().nullable(),
	kept: z.boolean(),
	fileCount: z.number().int().nonnegative().optional(),
});
export type RoomItem = z.infer<typeof RoomItem>;

/** "Sent directly": a file that went from one member to another without the NUC. Only the name and size are known. */
export const RoomDirect = z.object({
	id: z.string(),
	name: z.string(),
	size: z.number().int().nonnegative(),
	/** The names of the sender and the receiver. */
	from: z.string(),
	to: z.string(),
	at: z.number(),
});
export type RoomDirect = z.infer<typeof RoomDirect>;

/** What a member of a room (and the owner's `rooms.watch`) is told. `snapshot` comes first, then the changes. */
export const RoomEvent = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("snapshot"),
		items: z.array(RoomItem),
		directs: z.array(RoomDirect),
		members: z.array(RoomMember),
		/** Who the receiver is (guests: their own member id; the owner: `OWNER_MEMBER`). */
		self: z.string(),
	}),
	z.object({ type: z.literal("item"), item: RoomItem }),
	z.object({ type: z.literal("removed"), id: z.string() }),
	z.object({ type: z.literal("presence"), members: z.array(RoomMember) }),
	z.object({ type: z.literal("direct"), direct: RoomDirect }),
	/** The owner turned direct mode off: what runs straight between members ends. */
	z.object({ type: z.literal("directOff") }),
	/** It was turned on again. */
	z.object({ type: z.literal("directOn") }),
	/** A signalling message of direct mode for this member. */
	z.object({
		type: z.literal("signal"),
		from: z.string(),
		data: z.string(),
	}),
	z.object({ type: z.literal("closed") }),
]);
export type RoomEvent = z.infer<typeof RoomEvent>;

export const RoomSignalBody = z.strictObject({
	/** A member's id, or `OWNER_MEMBER`. */
	to: z.string().min(1).max(100),
	data: z.string().min(1).max(SIGNAL_MAX_BYTES),
});
export type RoomSignalBody = z.infer<typeof RoomSignalBody>;

/** The announcement of a direct transfer that finished (the sender says it): a name and a size, never bytes. */
export const RoomDirectBody = z.strictObject({
	to: z.string().min(1).max(100),
	name: z.string().min(1).max(255),
	size: z.number().int().nonnegative(),
});
export type RoomDirectBody = z.infer<typeof RoomDirectBody>;
