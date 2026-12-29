import { z } from "zod";
import { BoxId } from "./ids.js";
import { DomainName, MachineUuid } from "./machines.js";
import { SshServerId } from "./ssh-servers.js";
import { FolderUserType, StorageKind } from "./storage-layout.js";
import {
	CONTROL_MESSAGE,
	DeviceInfo,
	EpochMs,
	NormalisedAbsolutePath,
	noControl,
	SessionId,
} from "./terminal.js";

/** Limits and wire constants of the file browser next to the terminal (docs/files-browser.md). */
export const FILES = {
	/** A file the editor opens is at most this large. */
	MAX_EDIT_BYTES: 2 * 1024 * 1024,
	/** A NUL byte in the first this many bytes makes a file binary. */
	BINARY_SNIFF_BYTES: 8192,
	/** `NEO_FILES_MAX_UPLOAD_BYTES` default. */
	DEFAULT_MAX_UPLOAD_BYTES: 4 * 1024 * 1024 * 1024,
	/** One directory listing is cut after this many entries. */
	LIST_MAX_ENTRIES: 20_000,
	/** The longest file name Linux allows, in bytes. */
	MAX_NAME_BYTES: 255,
	UPLOAD_PATH: "/api/files/upload",
	DOWNLOAD_PATH: "/api/files/download",
	/** A file shown in the browser (inline), with byte ranges. */
	PREVIEW_PATH: "/api/files/preview",
	/** Preview streams of one session at once; one more ends the oldest. */
	PREVIEW_SLOTS: 8,
	/** Preview streams of all sessions at once (each holds a helper, and a helper socket takes 32 connections). */
	PREVIEW_SLOTS_TOTAL: 12,
	/**
	 * A preview stream that has sent nothing for this long is ended; a player asks again when it goes on. Not shorter: a
	 * browser that has read ahead stops reading for minutes while low-bitrate audio plays on.
	 */
	PREVIEW_IDLE_MS: 5 * 60_000,
	ARCHIVE_PATH: "/api/files/archive",
	/** One zip holds at most this many folders and files, and this many bytes of file data. */
	ARCHIVE_MAX_ENTRIES: 50_000,
	ARCHIVE_MAX_BYTES: 32 * 1024 * 1024 * 1024,
	/** Items chosen in one folder for one zip, one copy or one batch. */
	SELECTION_MAX: 500,
	/** What a folder upload from the browser may hold (checked before the first byte is sent). */
	FOLDER_UPLOAD_MAX_ENTRIES: 20_000,
	FOLDER_UPLOAD_MAX_DEPTH: 32,
	FOLDER_UPLOAD_MAX_BYTES: 64 * 1024 * 1024 * 1024,
	/** What a zip may hold to be extracted (the same entry and byte caps as a folder upload). */
	EXTRACT_MAX_ENTRIES: 20_000,
	EXTRACT_MAX_BYTES: 64 * 1024 * 1024 * 1024,
	EXTRACT_MAX_DEPTH: 32,
	/** An entry above the floor whose size is more than this many times its packed size is a bomb. */
	EXTRACT_RATIO_MAX: 100,
	EXTRACT_RATIO_FLOOR_BYTES: 1024 * 1024,
	/** Names listed in an extract answer (conflicts, skipped entries). */
	EXTRACT_LIST_MAX: 500,
	/** `files.tree`: levels and entries one call lists. */
	TREE_MAX_DEPTH: 4,
	TREE_MAX_ENTRIES: 500,
	/** `files.grep`: hits one call returns, the largest file it reads, the longest pattern and glob, the paths it may skip. */
	GREP_MAX_MATCHES: 200,
	GREP_MAX_FILE_BYTES: 2 * 1024 * 1024,
	GREP_MAX_PATTERN: 200,
	GREP_MAX_LITERAL: 1000,
	GREP_MAX_GLOB: 200,
	GREP_MAX_SKIP: 100,
	/** A line of a hit is cut after this many characters. */
	GREP_LINE_CHARS: 1000,
	/** `files.count`: the entries and the time one count may take before it says "at least". */
	COUNT_MAX_ENTRIES: 200_000,
	COUNT_BUDGET_MS: 10_000,
} as const;

export type FilePreviewKind = "image" | "video" | "audio" | "pdf" | "markdown";

export type PreviewType = {
	kind: Exclude<FilePreviewKind, "markdown">;
	contentType: string;
};
const type = (kind: PreviewType["kind"], contentType: string): PreviewType => ({
	kind,
	contentType,
});

/**
 * What the preview route serves, by lower-case extension: the content type comes from here, never from the file. HTML,
 * XML and JavaScript are not in it (SVG is the one XML type, and is only shown as an image). Look a name up with
 * `Object.hasOwn`: `a.constructor` is a file name.
 */
export const FILE_PREVIEW_TYPES: Readonly<Record<string, PreviewType>> = {
	png: type("image", "image/png"),
	jpg: type("image", "image/jpeg"),
	jpeg: type("image", "image/jpeg"),
	gif: type("image", "image/gif"),
	webp: type("image", "image/webp"),
	avif: type("image", "image/avif"),
	bmp: type("image", "image/bmp"),
	ico: type("image", "image/x-icon"),
	svg: type("image", "image/svg+xml"),
	heic: type("image", "image/heic"),
	mp4: type("video", "video/mp4"),
	m4v: type("video", "video/mp4"),
	webm: type("video", "video/webm"),
	mov: type("video", "video/quicktime"),
	mkv: type("video", "video/x-matroska"),
	mp3: type("audio", "audio/mpeg"),
	m4a: type("audio", "audio/mp4"),
	aac: type("audio", "audio/aac"),
	flac: type("audio", "audio/flac"),
	ogg: type("audio", "audio/ogg"),
	opus: type("audio", "audio/ogg"),
	wav: type("audio", "audio/wav"),
	pdf: type("pdf", "application/pdf"),
};

/** The text after the last `.` of a name, lower-cased; a name that only starts with a dot (`.png`) has none. */
export function fileExtension(name: string): string | null {
	const dot = name.lastIndexOf(".");
	return dot <= 0 || dot === name.length - 1
		? null
		: name.slice(dot + 1).toLowerCase();
}

/** How a file of this name is previewed, or null when it is not. */
export function previewKindOf(name: string): FilePreviewKind | null {
	const extension = fileExtension(name);
	if (extension === null) return null;
	// Markdown is not served by the preview route: it is read as text and rendered by the web app.
	if (extension === "md" || extension === "markdown") return "markdown";
	return Object.hasOwn(FILE_PREVIEW_TYPES, extension)
		? (FILE_PREVIEW_TYPES[extension]?.kind ?? null)
		: null;
}

/** An absolute, normalised path: no `..`, `.`, `//`, trailing `/`, NUL or control characters. */
export const FilePath = NormalisedAbsolutePath;
export type FilePath = z.infer<typeof FilePath>;

/** One path segment: what a person types as the name of a new file or folder. */
export const FileName = z
	.string()
	.min(1)
	.max(FILES.MAX_NAME_BYTES)
	.refine((value) => !value.includes("/"), { message: "must not contain '/'" })
	.refine((value) => value !== "." && value !== "..", {
		message: "must not be '.' or '..'",
	})
	.refine(noControl, CONTROL_MESSAGE)
	.refine((value) => new TextEncoder().encode(value).length <= 255, {
		message: "is longer than 255 bytes",
	});
export type FileName = z.infer<typeof FileName>;

/** `dir` and `file` as they are; `symlink` is a link (see `link`); `other` is a socket, FIFO or device. */
export const FileType = z.enum(["file", "dir", "symlink", "other"]);
export type FileType = z.infer<typeof FileType>;

/** What a symlink points at, as the login user sees it. */
export const FileLinkInfo = z.object({
	target: z.string(),
	kind: z.enum(["file", "dir", "other", "broken"]),
});
export type FileLinkInfo = z.infer<typeof FileLinkInfo>;

export const FileEntry = z.object({
	name: z.string(),
	type: FileType,
	size: z.number().int().nonnegative(),
	mtime: EpochMs,
	/** Permission bits (`0o7777`). */
	mode: z.number().int().nonnegative(),
	link: FileLinkInfo.nullable(),
});
export type FileEntry = z.infer<typeof FileEntry>;

/** An entry with its owner and group (`files.info`); a name is null when only the number is known. */
export const FileInfo = FileEntry.extend({
	uid: z.number().int().nonnegative(),
	gid: z.number().int().nonnegative(),
	owner: z.string().nullable(),
	group: z.string().nullable(),
});
export type FileInfo = z.infer<typeof FileInfo>;

/** What is below a folder (`files.count`); `complete` is false when a limit cut the count, so it is "at least". */
export const FileCount = z.object({
	bytes: z.number().int().nonnegative(),
	files: z.number().int().nonnegative(),
	folders: z.number().int().nonnegative(),
	unreadable: z.number().int().nonnegative(),
	complete: z.boolean(),
});
export type FileCount = z.infer<typeof FileCount>;

/** The file system a path is on (`statfs` of the file helper): free and total bytes, and an id that tells two file systems apart. */
export const FileFsStats = z.object({
	freeBytes: z.number().int().nonnegative(),
	totalBytes: z.number().int().nonnegative(),
	dev: z.string().regex(/^\d{1,20}$/),
});
export type FileFsStats = z.infer<typeof FileFsStats>;

/**
 * Whose files a call is about. Without it: the host's, as the login user. With `session`, the files of the machine that
 * terminal session runs on (a VM), as that session's login user; the server finds the machine from the session, and a
 * change needs `device` (the browser's device id): only the session's controller may change a machine's files that way,
 * the same rule as pasting a file into the session.
 *
 * With `machine`, the files of that machine without a session: its UUID, never an address, an account or a name
 * (`files.machine` turns a name into it). With `server`, the files of that saved ssh server. At most one of `session`,
 * `server` and `machine`; the schemas that spread this shape do not carry that rule, so the server's gate has to hold it.
 */
export const FilesWhere = z
	.object({
		session: SessionId.optional(),
		device: DeviceInfo.shape.id.optional(),
		server: SshServerId.optional(),
		machine: MachineUuid.optional(),
	})
	.refine(
		(where) =>
			[where.session, where.server, where.machine].filter(
				(named) => named !== undefined,
			).length <= 1,
		{ message: "name a session, a server or a machine, only one of them" },
	);
export type FilesWhere = z.infer<typeof FilesWhere>;

/** Input of `files.machine`: the machine by the name the window's address has. */
export const FilesMachineInput = z.strictObject({ name: DomainName });
export type FilesMachineInput = z.infer<typeof FilesMachineInput>;

/**
 * Whether the files of a machine can be opened, in the order it is decided. Only `notstarted`, `node`, `hostkey`,
 * `unreachable` and `ready` come from trying to reach the machine.
 */
export const FilesMachineState = z.enum([
	/** The second server is away. */
	"away",
	/** Off, paused, being moved or restored. */
	"off",
	/** No terminal access yet. */
	"setup",
	/** Running, no address yet. */
	"starting",
	/** neod could not start the connection, for a reason of its own (the ssh key, the vault); `text` says it. */
	"notstarted",
	/** No Node.js that can be used. */
	"node",
	/** Another host key than the one neod knows. */
	"hostkey",
	/** The machine does not take neod's key. */
	"keyrefused",
	"unreachable",
	"ready",
]);
export type FilesMachineState = z.infer<typeof FilesMachineState>;

export const FilesMachineView = z.object({
	/** The UUID every later call names the machine by (`FilesWhere.machine`). */
	id: MachineUuid,
	name: DomainName,
	box: BoxId,
	address: z.string().nullable(),
	/** The account of the terminal access; null without one. */
	user: z.string().nullable(),
	state: FilesMachineState,
	/** The sentence about this state where it depends on the facts; null where the screen's own words stand. */
	text: z.string().nullable(),
});
export type FilesMachineView = z.infer<typeof FilesMachineView>;

export const FilePathInput = z.object({ path: FilePath, ...FilesWhere.shape });
export type FilePathInput = z.infer<typeof FilePathInput>;

/** A read; `noFollow` refuses a link in the last part of the path, in the same call that opens the file (no check-then-read race). */
export const FileReadInput = FilePathInput.extend({
	noFollow: z.boolean().optional(),
});
export type FileReadInput = z.infer<typeof FileReadInput>;

/**
 * A place the browser starts from. Home and the host are reached as the login user; shares, stacks and images are
 * served by the neo user (in a sandbox that sees the live mounts), so a share can be written to.
 */
export const FilePlace = z.object({
	/** `home`, `fav:<n>` (the n-th favorite), `disk:<slot>`, `home-share`, `share:<name>`, `shares`, `drive:<n>`, `stacks`, `neo-docker`, `host`, `images`, `neo-share`. */
	id: z.string().regex(/^[a-z][a-z0-9:-]{0,63}$/),
	/** The group of the sidebar; the places come in the order they are shown. */
	group: z.enum(["favorites", "disks", "locations", "apps", "system"]),
	kind: StorageKind,
	label: z.string(),
	path: z.string(),
	/** The folder exists and can be listed (a host without NAS has no /mnt/neo). */
	available: z.boolean(),
	/** Why it cannot be opened, in a few words; null while `available`. */
	reason: z.string().nullable(),
	/** Who the files there belong to for the permission check: `login` (the terminal's user) or `neo`. */
	as: z.enum(["login", "neo"]),
	/**
	 * A NAS share that can be disconnected and connected again (`storage.mounts.unmount` / `.mount`, `connected` says which is
	 * offered), or a USB drive that can be ejected (`name` is its folder below /media/neo). Null for everything else.
	 */
	detach: z
		.object({
			kind: z.enum(["share", "drive"]),
			name: z.string(),
			connected: z.boolean(),
		})
		.nullable(),
});
export type FilePlace = z.infer<typeof FilePlace>;

export const FILE_FAVORITES_MAX = 50;

/** A folder of this server in Favorites. The same for every device (kept on the server). */
export const FileFavorite = z.strictObject({
	path: NormalisedAbsolutePath,
	label: z.string().min(1).max(60).refine(noControl, CONTROL_MESSAGE),
});
export type FileFavorite = z.infer<typeof FileFavorite>;

/**
 * One change of Favorites. A device sends what the person did, never the whole list: the server makes the change on the
 * list it has, so two devices do not lose each other's changes. Only a `remove` counts as removed.
 */
export const FileFavoritesChange = z.discriminatedUnion("op", [
	/** Put folders (new ones, or ones already there) before `before`; null: at the end. */
	z.strictObject({
		op: z.literal("add"),
		paths: z.array(NormalisedAbsolutePath).min(1).max(FILE_FAVORITES_MAX),
		before: NormalisedAbsolutePath.nullable(),
	}),
	z.strictObject({ op: z.literal("remove"), path: NormalisedAbsolutePath }),
	/** One step up (-1) or down (1). */
	z.strictObject({
		op: z.literal("step"),
		path: NormalisedAbsolutePath,
		by: z.union([z.literal(-1), z.literal(1)]),
	}),
]);
export type FileFavoritesChange = z.infer<typeof FileFavoritesChange>;

/** The list after a change (a new one; `list` stays). The server's rule, and what the screen shows while it is sent. */
export function changeFavorites(
	list: readonly FileFavorite[],
	change: FileFavoritesChange,
): FileFavorite[] {
	if (change.op === "remove") return list.filter((f) => f.path !== change.path);
	if (change.op === "step") {
		const at = list.findIndex((f) => f.path === change.path);
		const to = at + change.by;
		const next = [...list];
		if (at < 0 || to < 0 || to >= next.length) return next;
		next.splice(to, 0, ...next.splice(at, 1));
		return next;
	}
	const moving = [...new Set(change.paths)].map(
		(path) =>
			list.find((f) => f.path === path) ?? {
				path,
				label: path.slice(path.lastIndexOf("/") + 1).slice(0, 60) || "/",
			},
	);
	const stays = (f: FileFavorite) => !change.paths.includes(f.path);
	// before a folder that is gone meanwhile: at the end
	const found = list.findIndex((f) => f.path === change.before);
	const at = found < 0 ? list.length : found;
	return [
		...list.slice(0, at).filter(stays),
		...moving,
		...list.slice(at).filter(stays),
	];
}

/** Where the apps keep their folders, and the mount point of neod's share: what `folderKind` needs beside the home folder. */
export const FileAreas = z.object({
	apps: z.array(z.string()),
	neoShare: z.string().nullable(),
});
export type FileAreas = z.infer<typeof FileAreas>;

const within = (folder: string, path: string): boolean =>
	path === folder || path.startsWith(folder === "/" ? "/" : `${folder}/`);

/**
 * Whose a folder is, for the path bar's badge and the question before a change: `yours` (the home folder without `.neo`, every
 * share except neod's, USB drives), `apps` (the stacks and neod's docker folder on the share), `neod` for everything else
 * ("System"). A home of `/` is no home folder to judge by (the mock host): all but the apps is then yours.
 */
export function folderKind(
	path: string,
	home: string,
	areas: FileAreas,
): StorageKind {
	if (areas.apps.some((folder) => within(folder, path))) return "apps";
	if (home !== "/" && within(`${home}/.neo`, path)) return "neod";
	if (areas.neoShare !== null && within(areas.neoShare, path)) return "neod";
	return within(home, path) ||
		path.startsWith("/mnt/neo/") ||
		path.startsWith("/media/neo/")
		? "yours"
		: "neod";
}

/** A folder neod fills or an app uses: the mark's text, and who to name in the question before a change. */
export const ManagedFolder = z.object({
	path: z.string(),
	kind: StorageKind,
	text: z.string(),
	users: z.array(
		z.object({
			type: FolderUserType,
			name: z.string(),
			/** A stack of the second computer: a share used from there. */
			second: z.literal(true).optional(),
		}),
	),
});
export type ManagedFolder = z.infer<typeof ManagedFolder>;

/** One use that a change of a path touches; `path` is the managed folder: the path itself, above it, or below it. */
export interface FolderUse {
	type: FolderUserType;
	name: string;
	path: string;
	second?: true;
	/** A folder backup that copies `path`: asked for by `files.placeInfo` alone, for the folder itself or one above it. */
	copied?: true;
}

/** Who uses `path`, a folder it lies in, or a folder below it (renaming a parent of a used folder breaks it as well). */
export function usesOf(
	path: string,
	managed: readonly ManagedFolder[],
): FolderUse[] {
	return managed
		.filter((m) => within(m.path, path) || within(path, m.path))
		.flatMap((m) => m.users.map((user) => ({ ...user, path: m.path })));
}

/** How many paths one question may name. */
export const FILE_PLACE_INFO_MAX = 5000;

/** `files.placeInfo`: asked before a rename, delete or move of these paths. */
export const FilePlaceInfoInput = z.strictObject({
	paths: z.array(FilePath).min(1).max(FILE_PLACE_INFO_MAX),
});

/**
 * Whose each path is, where it really lies (the links of the folders on the way resolved), and what uses any of them.
 * `unchecked`: something could not be looked at, so `users` may not be all.
 */
export const FilePlaceInfo = z.object({
	items: z.array(
		z.object({ path: z.string(), real: z.string(), kind: StorageKind }),
	),
	users: z.array(
		z.object({
			type: FolderUserType,
			name: z.string(),
			path: z.string(),
			second: z.literal(true).optional(),
			copied: z.literal(true).optional(),
		}),
	),
	unchecked: z.boolean(),
});
export type FilePlaceInfo = z.infer<typeof FilePlaceInfo>;

/**
 * neod's own "full": too many calls at once, over in a moment. It carries the code of "cannot reach", so the web tells the
 * two apart by the text: a queue of work goes on after it, and stops after a server that refused.
 */
export const FILES_TRANSFERS_BUSY =
	"Too many transfers are running; wait for one to finish";
const BUSY_END = " is busy; try again in a moment";
export const filesBusyText = (who: string): string => `${who}${BUSY_END}`;
export const isFilesBusy = (message: string): boolean =>
	message === FILES_TRANSFERS_BUSY || message.endsWith(BUSY_END);

/** What a place can do. The web leaves out (or says why it cannot) what is false. */
export const FilesCapabilities = z.object({
	/** A folder or several items can be downloaded as a zip. */
	zip: z.boolean(),
	/** A zip can be extracted there. */
	extract: z.boolean(),
	/** Items can be copied there. */
	copy: z.boolean(),
	/** The text of files can be searched. */
	search: z.boolean(),
	/** A folder's size can be counted. */
	folderSize: z.boolean(),
});
export type FilesCapabilities = z.infer<typeof FilesCapabilities>;

export const FilesHome = z.object({
	home: z.string(),
	/** The account files are accessed as. */
	user: z.string(),
	/** The ids of that account (what a folder made as it belongs to); absent from an older helper. */
	uid: z.number().int().nonnegative().optional(),
	gid: z.number().int().nonnegative().optional(),
	/** The largest upload, in bytes. */
	maxUploadBytes: z.number().int().positive(),
	places: z.array(FilePlace),
	/** The sidebar's data for this server's files (the panel only): absent for a machine or a saved server. */
	favorites: z.array(FileFavorite).optional(),
	managed: z.array(ManagedFolder).optional(),
	areas: FileAreas.optional(),
	/** Every configured NAS share: where it is, and why nothing of it is to be asked (null: it can be opened). */
	shares: z
		.array(z.object({ path: z.string(), reason: z.string().nullable() }))
		.optional(),
	/** The machine (a VM) or saved ssh server the files are on; absent for the host. */
	machine: z.string().optional(),
	/** What the place can do beyond browsing, up- and downloading and changing names. */
	capabilities: FilesCapabilities.optional(),
});
export type FilesHome = z.infer<typeof FilesHome>;

export const FileListResult = z.object({
	path: z.string(),
	entries: z.array(FileEntry),
	/** More entries exist than `FILES.LIST_MAX_ENTRIES`. */
	truncated: z.boolean(),
	/**
	 * Entries left out because their names cannot be shown or addressed (control characters, not UTF-8, the same name twice).
	 * Only a saved server's listing says it.
	 */
	skipped: z.number().int().positive().optional(),
});
export type FileListResult = z.infer<typeof FileListResult>;

export const FileStatResult = FileEntry;
export type FileStatResult = z.infer<typeof FileStatResult>;

/**
 * What the editor gets. `token` (mtime in nanoseconds, a colon, the size) goes back with the save; a file that changed
 * meanwhile has another one.
 */
export const FileReadResult = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("text"),
		content: z.string(),
		token: z.string(),
		size: z.number().int().nonnegative(),
		mtime: EpochMs,
		mode: z.number().int().nonnegative(),
	}),
	/** A NUL byte in the first 8 KiB: no editor. */
	z.object({ kind: z.literal("binary"), size: z.number().int().nonnegative() }),
	/** Not valid UTF-8: the editor is UTF-8 only. */
	z.object({
		kind: z.literal("encoding"),
		size: z.number().int().nonnegative(),
	}),
	z.object({
		kind: z.literal("toolarge"),
		size: z.number().int().nonnegative(),
	}),
]);
export type FileReadResult = z.infer<typeof FileReadResult>;

export const FileSaveInput = z.object({
	path: FilePath,
	content: z
		.string()
		.refine(
			(value) => new TextEncoder().encode(value).length <= FILES.MAX_EDIT_BYTES,
			{
				message: "is larger than 2 MiB",
			},
		),
	/** The token of the read this edit started from. */
	token: z.string().max(100),
	/** Overwrite whatever is there now (also a file that was deleted meanwhile). */
	force: z.boolean().default(false),
	...FilesWhere.shape,
});
export type FileSaveInput = z.input<typeof FileSaveInput>;

export const FileSaveResult = z.discriminatedUnion("status", [
	z.object({
		status: z.literal("saved"),
		token: z.string(),
		size: z.number().int().nonnegative(),
		mtime: EpochMs,
		/** False when the folder is not writable and the file was written in place instead of replaced. */
		atomic: z.boolean(),
	}),
	z.object({
		status: z.literal("conflict"),
		/** `modified`: another change since the read. `deleted`: the file is gone. */
		reason: z.enum(["modified", "deleted"]),
		token: z.string().nullable(),
	}),
]);
export type FileSaveResult = z.infer<typeof FileSaveResult>;

export const FileCreateInput = z.object({
	path: FilePath,
	kind: z.enum(["file", "dir"]),
	...FilesWhere.shape,
});
export type FileCreateInput = z.infer<typeof FileCreateInput>;

export const FileRenameInput = z.object({
	from: FilePath,
	to: FilePath,
	...FilesWhere.shape,
});
export type FileRenameInput = z.infer<typeof FileRenameInput>;

/** A copy of a file or folder to a new name (nothing is replaced). */
export const FileCopyInput = z.object({
	from: FilePath,
	to: FilePath,
	...FilesWhere.shape,
});
export type FileCopyInput = z.infer<typeof FileCopyInput>;

export const FileCopyResult = z.object({
	/** Folders and files made. */
	entries: z.number().int().nonnegative(),
	bytes: z.number().int().nonnegative(),
	/** Links, sockets, mount points and unreadable items that were not copied. */
	skipped: z.object({
		links: z.number().int().nonnegative(),
		special: z.number().int().nonnegative(),
		mounts: z.number().int().nonnegative(),
		unreadable: z.number().int().nonnegative(),
	}),
});
export type FileCopyResult = z.infer<typeof FileCopyResult>;

/** Unpacks a `.zip` file of a folder: into a new folder named like the zip, or next to it. */
export const FileExtractInput = z.object({
	path: FilePath,
	target: z.enum(["folder", "here"]),
	/** `ask` writes nothing and answers with the names that already exist. */
	onConflict: z.enum(["ask", "replace", "skip"]),
	/** Delete the zip after a successful extract. */
	removeZip: z.boolean(),
	...FilesWhere.shape,
});
export type FileExtractInput = z.infer<typeof FileExtractInput>;

export const FileExtractSkipReason = z.enum([
	"link",
	"special",
	"macos-metadata",
	"name",
]);
export type FileExtractSkipReason = z.infer<typeof FileExtractSkipReason>;

export const FileExtractResult = z.discriminatedUnion("status", [
	z.object({
		status: z.literal("conflicts"),
		conflicts: z.array(z.string()).max(FILES.EXTRACT_LIST_MAX),
		total: z.number().int().nonnegative(),
	}),
	z.object({
		status: z.literal("done"),
		/** The folder the entries went into. */
		dir: FilePath,
		files: z.number().int().nonnegative(),
		dirs: z.number().int().nonnegative(),
		replaced: z.number().int().nonnegative(),
		/** Existing names that were kept (`skip`). */
		kept: z.number().int().nonnegative(),
		skipped: z
			.array(z.object({ name: z.string(), reason: FileExtractSkipReason }))
			.max(FILES.EXTRACT_LIST_MAX),
		skippedTotal: z.number().int().nonnegative(),
	}),
]);
export type FileExtractResult = z.infer<typeof FileExtractResult>;

/** The entries below a folder, as relative paths: `maxDepth` levels (1 is the folder's own entries), at most `maxEntries` of them. */
export const FileTreeInput = z.object({
	path: FilePath,
	maxDepth: z.number().int().min(1).max(FILES.TREE_MAX_DEPTH).default(2),
	maxEntries: z
		.number()
		.int()
		.min(1)
		.max(FILES.TREE_MAX_ENTRIES)
		.default(FILES.TREE_MAX_ENTRIES),
	...FilesWhere.shape,
});
export type FileTreeInput = z.input<typeof FileTreeInput>;

export const FileTreeResult = z.object({
	entries: z
		.array(
			z.object({
				/** Relative to the folder asked for. */
				path: z.string(),
				type: FileType,
				size: z.number().int().nonnegative(),
			}),
		)
		.max(FILES.TREE_MAX_ENTRIES),
	/** More entries exist than were listed. */
	truncated: z.boolean(),
});
export type FileTreeResult = z.infer<typeof FileTreeResult>;

/** A relative path below the folder searched (an entry to leave out): normalised, no `.` or `..`. */
const GrepRelativePath = z
	.string()
	.min(1)
	.max(4096)
	.refine((value) => !value.startsWith("/"), { message: "must be relative" })
	.refine(noControl, CONTROL_MESSAGE)
	.refine(
		(value) =>
			value
				.split("/")
				.every((part) => part !== "" && part !== "." && part !== ".."),
		{ message: "must be normalised, without '.', '..' or '//'" },
	);

/**
 * A search in the text files below a folder. `pattern` is a regular expression (JavaScript, unicode mode) or, with `literal`, a
 * plain text. `glob` limits the files (`*`, `**`, `?`, `{a,b}`; without a `/` it is about the file's name at any depth); `skip`
 * lists relative paths (files or whole subtrees) that are left out.
 */
export const FileGrepInput = z.object({
	path: FilePath,
	pattern: z.string().min(1).max(FILES.GREP_MAX_LITERAL),
	literal: z.boolean().default(false),
	glob: z.string().min(1).max(FILES.GREP_MAX_GLOB).nullable().default(null),
	skip: z.array(GrepRelativePath).max(FILES.GREP_MAX_SKIP).default([]),
	/** Leaves out env files (`.env`, `.env.*`, `*.env`) at any depth: not searched and not counted. */
	skipEnv: z.boolean().default(false),
	maxMatches: z
		.number()
		.int()
		.min(1)
		.max(FILES.GREP_MAX_MATCHES)
		.default(FILES.GREP_MAX_MATCHES),
	...FilesWhere.shape,
});
export type FileGrepInput = z.input<typeof FileGrepInput>;

export const FileGrepResult = z.object({
	matches: z
		.array(
			z.object({
				/** Relative to the folder searched. */
				path: z.string(),
				/** The line number, from 1. */
				line: z.number().int().positive(),
				text: z.string(),
				before: z.string().nullable(),
				after: z.string().nullable(),
			}),
		)
		.max(FILES.GREP_MAX_MATCHES),
	/** More hits (or more files) exist than were searched: the hit limit, the time limit or a folder's size. */
	truncated: z.boolean(),
	/** Files above 2 MiB, and binary files: not searched. */
	skippedLarge: z.number().int().nonnegative(),
	skippedBinary: z.number().int().nonnegative(),
});
export type FileGrepResult = z.infer<typeof FileGrepResult>;

export const FileRemoveInput = z.object({
	path: FilePath,
	/** Needed for a folder that is not empty. */
	recursive: z.boolean().default(false),
	...FilesWhere.shape,
});
export type FileRemoveInput = z.input<typeof FileRemoveInput>;

/** Query of `PUT /api/files/upload`. */
export const FileUploadQuery = z.object({
	dir: FilePath,
	name: FileName,
	overwrite: z.enum(["0", "1"]).default("0"),
	...FilesWhere.shape,
});
export type FileUploadQuery = z.infer<typeof FileUploadQuery>;

/** Query of `GET /api/files/download`. */
export const FileDownloadQuery = z.object({
	path: FilePath,
	...FilesWhere.shape,
});
export type FileDownloadQuery = z.infer<typeof FileDownloadQuery>;

/**
 * A zip of some entries of one folder (`names` are names inside `dir`, folders are taken with everything in them). The call
 * checks the choice and returns a ticket for `GET /api/files/archive?ticket=`: a long list of names does not fit a link.
 */
export const FileArchiveInput = z.object({
	dir: FilePath,
	names: z
		.array(FileName)
		.min(1)
		.max(FILES.SELECTION_MAX)
		.refine((names) => new Set(names).size === names.length, {
			message: "an item is chosen twice",
		}),
	...FilesWhere.shape,
});
export type FileArchiveInput = z.infer<typeof FileArchiveInput>;

export const FileArchiveSkipped = z.object({
	/** Links are never followed and not packed. */
	links: z.number().int().nonnegative(),
	/** Sockets, pipes and devices. */
	special: z.number().int().nonnegative(),
	/** Folders that are another file system (a mount point). */
	mounts: z.number().int().nonnegative(),
	/** Left out because they could not be read. */
	unreadable: z.number().int().nonnegative(),
});
export type FileArchiveSkipped = z.infer<typeof FileArchiveSkipped>;

export const FileArchiveTicket = z.object({
	ticket: z.string(),
	/** The name the download will have. */
	name: z.string(),
	/** Folders and files in the zip. */
	entries: z.number().int().nonnegative(),
	/** Bytes of file data in it. */
	bytes: z.number().int().nonnegative(),
	/** The length of the zip itself. */
	size: z.number().int().nonnegative(),
	skipped: FileArchiveSkipped,
});
export type FileArchiveTicket = z.infer<typeof FileArchiveTicket>;

/** Query of `GET /api/files/archive`. */
export const FileArchiveQuery = z.object({
	ticket: z.string().regex(/^[A-Za-z0-9_-]{22,64}$/),
});
export type FileArchiveQuery = z.infer<typeof FileArchiveQuery>;

/** The `code` of a files error answer (HTTP routes send it in the JSON body, tRPC calls carry it in the message). */
export const FilesErrorCode = z.enum([
	"NOT_FOUND",
	"PERMISSION",
	"EXISTS",
	"NOT_EMPTY",
	"NOT_DIR",
	"IS_DIR",
	"INVALID",
	"TOO_LARGE",
	"CROSS_DEVICE",
	"NO_SPACE",
	"READ_ONLY",
	"LOOP",
	"INCOMPLETE",
	"IO",
	"UNSUPPORTED",
]);
export type FilesErrorCode = z.infer<typeof FilesErrorCode>;
