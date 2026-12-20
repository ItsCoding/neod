// The words of the Info dialog.
import {
	type FileCount,
	type FileEntry,
	type FilePreviewKind,
	previewKindOf,
} from "@neo/shared";
import { formatBytes } from "@/lib/format";

const KIND: Record<FilePreviewKind, string> = {
	image: "Image",
	video: "Video",
	audio: "Audio",
	pdf: "PDF document",
	markdown: "Markdown text",
};

const LINK: Record<NonNullable<FileEntry["link"]>["kind"], string> = {
	dir: "Link to a folder",
	file: "Link to a file",
	broken: "Broken link",
	other: "Link",
};

export function typeText(entry: FileEntry): string {
	if (entry.type === "dir") return "Folder";
	if (entry.type === "symlink") return LINK[entry.link?.kind ?? "other"];
	if (entry.type === "other") return "Special file";
	const kind = previewKindOf(entry.name);
	return kind === null ? "File" : KIND[kind];
}

/** The permission bits as `chmod` takes them: four octal digits. */
export const octal = (mode: number): string =>
	(mode & 0o7777).toString(8).padStart(4, "0");

const many = (n: number, what: string) =>
	`${n.toLocaleString()} ${what}${n === 1 ? "" : "s"}`;

export function countText(count: FileCount): string {
	const text = `${count.complete ? "" : "at least "}${formatBytes(count.bytes)}, ${many(count.files, "file")}, ${many(count.folders, "folder")}`;
	return count.unreadable > 0
		? `${text}; ${count.unreadable.toLocaleString()} could not be read`
		: text;
}
