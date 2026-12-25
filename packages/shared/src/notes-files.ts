import { z } from "zod";
import { NOTES_LIMITS } from "./notes.js";
import { MountName } from "./storage.js";

/**
 * Notes N2 (docs/superpowers/specs/notes-N2-as-built.md): attachments, the storage root and the JSON backup.
 * Kept apart from the note tree types so the two parts can be built independently.
 */

/**
 * The limits of the attachments. The size and the rate are `NOTES_LIMITS` (one source for the server and the web); the
 * rest only concerns the file handling.
 */
export const NOTES_FILE_LIMITS = {
	/** Largest attachment, checked against the declared size and again while the body streams. */
	maxFileBytes: NOTES_LIMITS.maxFileBytes,
	/** Files the owner may upload per minute (all notes together). */
	maxFilesPerMinute: NOTES_LIMITS.maxFilesPerMinute,
	/** Longest display name kept (characters, after cleaning). */
	maxNameLength: 120,
	/** Free space that must stay on the storage after an upload. */
	reserveBytes: 64 * 1024 * 1024,
} as const;

/** The id of a stored attachment: 12 characters of `[a-z0-9]`. */
export const NoteFileId = z.string().regex(/^[a-z0-9]{12}$/);
export type NoteFileId = z.infer<typeof NoteFileId>;

/** The answer of `POST /api/notes/:noteId/files`. */
export const NoteFileInfo = z.object({
	fileId: NoteFileId,
	/** The cleaned display name (never used as a path). */
	name: z.string().min(1).max(NOTES_FILE_LIMITS.maxNameLength),
	size: z.number().int().nonnegative(),
	/** The sniffed type (never the client's claim). */
	mime: z.string().min(1).max(100),
	/** Same-origin URL of the file: `/api/notes/files/<fileId>`. */
	url: z.string().min(1).max(200),
});
export type NoteFileInfo = z.infer<typeof NoteFileInfo>;

export const noteFileUrl = (fileId: string): string =>
	`/api/notes/files/${fileId}`;

/** The owner's choice: a NAS share for `neo-notes/`, or none (local data directory with a warning). */
export const NotesStorageSettings = z.object({
	share: MountName.nullable(),
});
export type NotesStorageSettings = z.infer<typeof NotesStorageSettings>;

/**
 * `nas`: a mounted share. `local`: no share chosen, the local data directory (with a warning). `down`: a share is
 * chosen but unusable (never replaced by a local directory). `unconfigured`: no share chosen and no local directory.
 */
export const NotesStorageKind = z.enum([
	"nas",
	"local",
	"down",
	"unconfigured",
]);
export type NotesStorageKind = z.infer<typeof NotesStorageKind>;

export const NotesBackupStatus = z.object({
	lastOk: z.number().int().nonnegative().nullable(),
	lastError: z.string().nullable(),
	pending: z.number().int().nonnegative(),
});
export type NotesBackupStatus = z.infer<typeof NotesBackupStatus>;

/** What the `status` procedure of the notes router returns. */
export const NotesStatus = z.object({
	storage: z.object({
		kind: NotesStorageKind,
		share: MountName.nullable(),
		warning: z.string().nullable(),
		freeBytes: z.number().int().nonnegative().nullable(),
	}),
	backup: NotesBackupStatus,
	/** Sum of the sizes of the stored attachments (from the database). */
	filesBytes: z.number().int().nonnegative(),
	/** A random id of this Notes, made once: a browser sends the text it kept only to the one it was typed into. */
	place: z.string().optional(),
});
export type NotesStatus = z.infer<typeof NotesStatus>;

/** One NAS share the notes may be kept on (set up for Docker, writable). */
export const NotesShare = z.object({
	name: MountName,
	/** Mounted right now; a share that is not can still be chosen, the notes wait for it. */
	mounted: z.boolean(),
});
export type NotesShare = z.infer<typeof NotesShare>;

/** The candidate shares and the chosen one (null: the local data directory). */
export const NotesShares = z.object({
	chosen: MountName.nullable(),
	shares: z.array(NotesShare),
});
export type NotesShares = z.infer<typeof NotesShares>;

export const NotesChooseShareInput = z.object({ share: MountName.nullable() });
export type NotesChooseShareInput = z.infer<typeof NotesChooseShareInput>;

/** The earlier name of `NotesStatus` (the notes router's `status` answer). */
export const NoteStatus = NotesStatus;
export type NoteStatus = NotesStatus;
