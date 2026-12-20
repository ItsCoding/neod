import { isVideoName, stemOf, tvVersionName } from "./folders.js";

// Plans "Move into own folder" for one loose movie (spec: "Move into own folder"): the movie and its sidecars go into
// `<dir>/<stem>/`. Nothing here touches the disk; the job lists the folder and carries the plan out.

export interface MovePlan {
	ok: true;
	/** The new folder, relative to the parent directory. */
	targetDir: string;
	/** Names relative to the parent directory. */
	moves: { from: string; to: string }[];
}
export type MovePlanResult = MovePlan | { ok: false; reason: string };

export interface DirEntry {
	name: string;
	isSymlink: boolean;
	isDir: boolean;
}

export function planMove(
	movieName: string,
	siblings: DirEntry[],
): MovePlanResult {
	const stem = stemOf(movieName);
	if (stem === "" || stem === "." || stem === "..")
		return { ok: false, reason: "the name has no usable folder name" };
	if (stem.startsWith("."))
		return { ok: false, reason: "the folder name would be hidden" };
	if (stem.includes("/") || stem.includes("\0"))
		return { ok: false, reason: "the name is not a plain file name" };
	// shares are often case-insensitive, so a folder that differs only in case is in the way too
	const taken = siblings.find(
		(s) => s.name.toLowerCase() === stem.toLowerCase(),
	);
	if (taken)
		return {
			ok: false,
			reason: `a ${taken.isDir ? "folder" : "file"} named "${taken.name}" already exists`,
		};
	const movie = siblings.find((s) => s.name === movieName);
	if (movie?.isSymlink)
		return { ok: false, reason: `"${movieName}" is a symbolic link` };
	const moves = [{ from: movieName, to: `${stem}/${movieName}` }];
	// A loose movie's TV version (`<stem> - TV.mkv`) goes along: in the new folder it is exactly the name the folder rule gives
	// its TV version, so Jellyfin groups it with the movie. A link or folder of that name is left where it is.
	const tvName = tvVersionName(stem);
	const tv = siblings.find((s) => s.name === tvName && s.name !== movieName);
	if (tv?.isSymlink)
		return { ok: false, reason: `"${tv.name}" is a symbolic link` };
	if (tv && !tv.isDir) moves.push({ from: tv.name, to: `${stem}/${tv.name}` });
	const sidecars = siblings
		.filter(
			(s) =>
				s.name !== movieName &&
				(s.name.startsWith(`${stem}.`) || s.name.startsWith(`${stem}-`)),
		)
		.sort((a, b) => a.name.localeCompare(b.name));
	for (const s of sidecars) {
		if (s.isSymlink)
			return { ok: false, reason: `"${s.name}" is a symbolic link` };
		if (s.isDir) continue;
		if (isVideoName(s.name))
			return {
				ok: false,
				reason: `"${s.name}" is another video file whose name starts like this movie's`,
			};
		moves.push({ from: s.name, to: `${stem}/${s.name}` });
	}
	return { ok: true, targetDir: stem, moves };
}
