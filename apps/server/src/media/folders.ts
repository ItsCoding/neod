// The folder rule and the TV-version name (spec: "Naming and the folder rule"). Jellyfin groups versions only when the movie sits
// in its own folder and every version's file name starts with the folder name followed by " - ".

export const VIDEO_EXTS: ReadonlySet<string> = new Set([
	".mkv",
	".mp4",
	".m4v",
	".webm",
	".avi",
	".mov",
	".ts",
]);

/** The extension with its dot, lower case; "" when there is none (a leading dot is not an extension). */
export function extOf(name: string): string {
	const i = name.lastIndexOf(".");
	return i > 0 ? name.slice(i).toLowerCase() : "";
}

/** The name without its extension. */
export function stemOf(name: string): string {
	const i = name.lastIndexOf(".");
	return i > 0 ? name.slice(0, i) : name;
}

/** A video file name: not hidden, not a `.part`, with a video extension (case-insensitive). */
export function isVideoName(name: string): boolean {
	if (name.startsWith(".") || name.toLowerCase().endsWith(".part"))
		return false;
	return VIDEO_EXTS.has(extOf(name));
}

export function tvVersionName(folderName: string): string {
	return `${folderName} - TV.mkv`;
}

export function isTvVersionName(name: string, folderName: string): boolean {
	return folderName !== "" && name === tvVersionName(folderName);
}

/**
 * Whether a movie sits in its own folder: its name (without extension) is the folder name or starts with it followed by " - " or
 * " [", and the folder holds no other video file that is not a version of the same movie (a name starting with the folder name).
 * `siblingNames` are the folder's entries (the movie itself may be among them).
 */
export function inOwnFolder(
	fileName: string,
	folderName: string,
	siblingNames: string[],
): boolean {
	if (folderName === "" || folderName === "." || folderName === "..")
		return false;
	const stem = stemOf(fileName);
	const named =
		stem === folderName ||
		stem.startsWith(`${folderName} - `) ||
		stem.startsWith(`${folderName} [`);
	if (!named) return false;
	return !siblingNames.some(
		(n) => isVideoName(n) && !stemOf(n).startsWith(folderName),
	);
}

/**
 * The name a movie's TV version gets: `<folder name> - TV.mkv` for a movie in its own folder (Jellyfin groups it with the
 * movie), `<movie name> - TV.mkv` for a loose movie (a folder name shared by many movies would make every one of them collide).
 */
export function tvTargetName(
	fileName: string,
	folderName: string,
	siblingNames: string[],
): string {
	return inOwnFolder(fileName, folderName, siblingNames)
		? tvVersionName(folderName)
		: tvVersionName(stemOf(fileName));
}

/** Whether `name` is the TV version of a movie in this folder (so it is never listed as a source). */
export function isTvVersionFile(
	name: string,
	folderName: string,
	siblingNames: string[],
): boolean {
	if (isTvVersionName(name, folderName)) return true;
	return (
		isVideoName(name) &&
		siblingNames.some(
			(s) => s !== name && isVideoName(s) && tvVersionName(stemOf(s)) === name,
		)
	);
}
