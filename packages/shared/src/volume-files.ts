import { z } from "zod";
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
	/** Downloads from volumes at the same time (each one is a container). */
	READS_AT_ONCE: 2,
	DOWNLOAD_PATH: "/api/docker/volume-file",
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

export const VolumeFileDownloadInput = VolumeFilesListInput;
export type VolumeFileDownloadInput = VolumeFilesListInput;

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

/** `secrets.env`, `*.key` and `id_*`, whatever the case: the names that are marked as possibly holding a secret. */
export function looksSecret(name: string): boolean {
	const lower = name.toLowerCase();
	return (
		lower === "secrets.env" || lower.endsWith(".key") || lower.startsWith("id_")
	);
}
