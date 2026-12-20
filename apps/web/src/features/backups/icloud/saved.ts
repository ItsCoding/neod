import type { ICloudSummary } from "@neo/shared";
import { formatBytes } from "../shell/format";

// Words for what the last copy saved. The counts come from the worker; the names are the owner's own albums and folders, shown as
// text and never as markup.

const number = new Intl.NumberFormat("en-US");
export const count = (n: number): string => number.format(n);

const plural = (n: number, one: string, many: string): string =>
	`${count(n)} ${n === 1 ? one : many}`;

export const pictures = (n: number) => plural(n, "picture", "pictures");
export const files = (n: number) => plural(n, "file", "files");
export const folders = (n: number) => plural(n, "folder", "folders");
export const albums = (n: number) => plural(n, "album", "albums");

/** "45 s", "12 min", "1 h 5 min". */
export function took(ms: number): string {
	const seconds = Math.round(ms / 1000);
	if (seconds < 60) return `${seconds} s`;
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return `${minutes} min`;
	const hours = Math.floor(minutes / 60);
	const rest = minutes % 60;
	return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/** "3,100 pictures · 38.4 GB · 12 new" */
export function partWords(part: {
	items: number;
	fresh: number;
	bytes: number;
}): string {
	return [
		pictures(part.items),
		formatBytes(part.bytes),
		...(part.fresh > 0 ? [`${count(part.fresh)} new`] : []),
	].join(" · ");
}

/** What the list names, then how many more there are: "Trip, Party +7 more". */
export function namesWords(names: readonly string[], total: number): string {
	const more = Math.max(0, total - names.length);
	return `${names.join(", ")}${more > 0 ? ` +${count(more)} more` : ""}`;
}

/** The short line of the Overview row: "12,832 pictures · 5,204 files". Empty when the summary says nothing countable. */
export function savedLine(summary: ICloudSummary | undefined): string {
	if (!summary) return "";
	const photos =
		(summary.photos?.items ?? 0) +
		(summary.sharedLibrary?.items ?? 0) +
		(summary.hidden?.items ?? 0) +
		(summary.sharedAlbums?.items ?? 0);
	return [
		...(summary.photos ? [pictures(photos)] : []),
		...(summary.drive ? [files(summary.drive.files)] : []),
	].join(" · ");
}
