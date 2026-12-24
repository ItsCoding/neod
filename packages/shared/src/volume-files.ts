import { z } from "zod";
import { FileName, FilePath } from "./files.js";
import { noControl } from "./terminal.js";

/** A volume as Docker names it (compose prefixes the project, so this is longer than the names neo makes). */
export const VolumeRef = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/);

/** What the server says when the image of the reading container is not there; the browser tells them from other failures. */
export const VOLUME_IMAGE_MISSING = {
	unset:
		"Browsing a volume needs the backup tool's image (NEO_RESTIC_IMAGE); it is not set on this host",
	absent:
		"The backup tool's image is not on this host yet, so the volume cannot be browsed. Run a backup once, or pull the image.",
} as const;

/**
 * Looking into a Docker volume from the panel, read only (docs/superpowers/specs/files-v2-as-built.md). The files are read by a
 * throwaway container started through the Docker CLI, never by the panel itself and never through the Engine socket.
 */
export const VOLUME_FILES = {
	/** One listing is cut after this many entries. */
	LIST_MAX_ENTRIES: 2000,
	/** The longest path the browser sends (Linux: PATH_MAX). */
	PATH_MAX: 4096,
	/** A listing that takes longer than this is broken off. */
	LIST_MS: 60_000,
	/** A file larger than this is not offered for download. */
	READ_MAX_BYTES: 8 * 1024 * 1024 * 1024,
	/** Downloads from volumes at the same time (each one is a container); opening a text and copying a file out count too. */
	READS_AT_ONCE: 2,
	DOWNLOAD_PATH: "/api/docker/volume-file",
	/** A picture larger than this is not shown, only downloaded. */
	IMAGE_MAX_BYTES: 20 * 1024 * 1024,
	/**
	 * The most that one answer to an open-ended range holds (`bytes=123-`, what a player asks with). Every answer is a
	 * container of its own, which takes about 0.4 s to start: 8 MiB is some seconds of a film, and is sent in far less.
	 */
	VIEW_PIECE_BYTES: 8 * 1024 * 1024,
	/** Containers that feed players and PDF viewers at the same time, apart from the downloads; one more ends the oldest. */
	VIEWS_AT_ONCE: 4,
	VIEWS_PER_SESSION: 3,
	/** How long the link of a video, a sound or a PDF works: longer than a long film. */
	VIEW_TICKET_MS: 4 * 60 * 60_000,
	/** A container that feeds a player which reads nothing for this long (paused) is ended; the player asks again. */
	VIEW_IDLE_MS: 60_000,
} as const;

/** A path inside a volume: absolute, normalised ("/" is the volume's top), no control characters. */
export const VolumePath = z
	.string()
	.min(1)
	.max(VOLUME_FILES.PATH_MAX)
	.refine((p) => p.startsWith("/"), { message: "must be an absolute path" })
	.refine((p) => p === "/" || !p.endsWith("/"), {
		message: "must not end with '/'",
	})
	.refine((p) => !p.includes("//"), { message: "must not contain '//'" })
	.refine((p) => !p.split("/").some((part) => part === "." || part === ".."), {
		message: "must not contain '.' or '..'",
	})
	.refine(noControl, "must not contain control characters");
export type VolumePath = z.infer<typeof VolumePath>;

export const VolumeFilesListInput = z.object({
	volume: VolumeRef,
	path: VolumePath,
});
export type VolumeFilesListInput = z.infer<typeof VolumeFilesListInput>;

export const VolumeFileEntry = z.object({
	name: z.string(),
	type: z.enum(["file", "dir", "link", "other"]),
	size: z.number().int().nonnegative(),
	/** Epoch ms. */
	mtime: z.number().int().nonnegative(),
	/** The name looks like a secret (`secrets.env`, `*.key`, `id_*`): a hint on screen, no protection. */
	secret: z.boolean(),
});
export type VolumeFileEntry = z.infer<typeof VolumeFileEntry>;

export const VolumeFilesListing = z.object({
	volume: z.string(),
	path: z.string(),
	entries: z.array(VolumeFileEntry),
	/** The folder holds more than the listing shows. */
	truncated: z.boolean(),
	/** Entries whose name cannot be shown here (not text, or holding control characters). */
	unshown: z.number().int().nonnegative(),
});
export type VolumeFilesListing = z.infer<typeof VolumeFilesListing>;

export const VolumeFileDownloadInput = VolumeFilesListInput.extend({
	/**
	 * The page shows the file itself: the link answers `inline` with the type of the name (`FILE_PREVIEW_TYPES`; anything
	 * not in that table is refused). A picture's link works once; a video's, a sound's and a PDF's can be used again by the
	 * same session, with byte ranges, for `VIEW_TICKET_MS` and for this one version of the file.
	 */
	show: z.boolean().optional(),
});
export type VolumeFileDownloadInput = z.infer<typeof VolumeFileDownloadInput>;

/** What `openText` says about a file, by the rules of the editor of Files (2 MiB, UTF-8, no NUL at the start). */
export const VolumeTextResult = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("text"),
		content: z.string(),
		size: z.number().int().nonnegative(),
	}),
	z.object({
		kind: z.enum(["binary", "encoding", "toolarge"]),
		size: z.number().int().nonnegative(),
	}),
]);
export type VolumeTextResult = z.infer<typeof VolumeTextResult>;

/** Copying a file of a volume into a folder of this server, as the login user. */
export const VolumeCopyOutInput = VolumeFilesListInput.extend({
	/** The folder it goes to. */
	dir: FilePath,
	/** What the copy is called; a name that is taken is refused, nothing is replaced. */
	name: FileName,
	/** The page's name for this copy, so that `stopCopy` can reach it. */
	id: z.string().uuid().optional(),
});
export type VolumeCopyOutInput = z.infer<typeof VolumeCopyOutInput>;

export const VolumeCopyOutResult = z.object({
	name: z.string(),
	size: z.number().int().nonnegative(),
});
export type VolumeCopyOutResult = z.infer<typeof VolumeCopyOutResult>;

export const VolumeCopyStopInput = z.object({ id: z.string().uuid() });

/** What `copyOut` answers when it was called off in time: then nothing of the copy is there. */
export const VOLUME_COPY_STOPPED = "Copy stopped. Nothing was copied.";

export const VolumeFileTicket = z.object({
	ticket: z.string(),
	name: z.string(),
	size: z.number().int().nonnegative(),
	secret: z.boolean(),
});
export type VolumeFileTicket = z.infer<typeof VolumeFileTicket>;

export const VolumeFileQuery = z.object({
	ticket: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
});
export type VolumeFileQuery = z.infer<typeof VolumeFileQuery>;

/** A page of HTML, by its name: a volume's is only downloaded, never opened, not even as text. */
export function isHtmlName(name: string): boolean {
	return /\.(html?|xhtml)$/i.test(name);
}

/** `secrets.env`, `*.key` and `id_*`, whatever the case: the names that are marked as possibly holding a secret. */
export function looksSecret(name: string): boolean {
	const lower = name.toLowerCase();
	return (
		lower === "secrets.env" || lower.endsWith(".key") || lower.startsWith("id_")
	);
}
