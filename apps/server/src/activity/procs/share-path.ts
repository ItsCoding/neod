import {
	type HeldFile,
	mountPointOf,
	NOTES_NAS_PATH,
	type ProcFilesResult,
} from "@neo/shared";
import { trimSlash } from "../../mountinfo.js";

/**
 * Where a held file is in its share (design 3.3, 13.1). The `source` of an NFS mount names the folder of the export that is
 * mounted, so one rule serves programs of the host, the Notes bind and containers. Text only: no link is resolved and
 * nothing on the share is touched. A source that no share's source contains is not mapped, never guessed.
 */

export interface SharePath {
	share: string;
	/** In the share (`place: "share"`), else as the holding process sees it. Empty for a deleted file. */
	path: string;
	place: "share" | "app";
	/** The path as the process sees it, when that says something else than `path`. */
	inside: string | null;
}

/** `shares` is that of the same `proc.files` answer; `device` the holder's. */
export function sharePathOf(
	file: HeldFile & { device: string },
	shares: ProcFilesResult["shares"],
): SharePath {
	const { mountPoint, below, deleted } = file;
	const seen = deleted
		? ""
		: below === "/"
			? mountPoint
			: `${trimSlash(mountPoint)}${below}`;
	const own = shares.filter((s) => s.device === file.device);

	const source = file.source === null ? null : trimSlash(file.source);
	let found: { name: string; root: string } | null = null;
	for (const share of own) {
		if (source === null || share.source === null) continue;
		const root = trimSlash(share.source);
		// Whole path components, and of the shares that contain it the innermost.
		if (source !== root && !source.startsWith(`${root}/`)) continue;
		if (found === null || root.length > found.root.length)
			found = { name: share.name, root };
	}
	if (source === null || found === null)
		return {
			share: own
				.map((s) => s.name)
				.sort()
				.join(", "),
			path: seen,
			place: "app",
			inside: null,
		};

	const folder = source.slice(found.root.length);
	const path = deleted
		? ""
		: below === "/"
			? folder || "/"
			: `${folder}${below}`;
	const onHost = `${mountPointOf(found.name)}${path === "/" ? "" : path}`;
	return {
		share: found.name,
		path,
		place: "share",
		inside:
			deleted || seen === onHost || mountPoint === NOTES_NAS_PATH ? null : seen,
	};
}
