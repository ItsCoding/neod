import {
	type FileEntry,
	type FilesCapabilities,
	previewKindOf,
} from "@neo/shared";
import type { IconName } from "@/components/icons";
import { isFolder, isRegular, isZip } from "./paths";

/** What the place the files are on can do beyond the basics (`files.home` says it). */
export type Capabilities = FilesCapabilities;

export const EVERYTHING: Capabilities = {
	zip: true,
	extract: true,
	copy: true,
	search: true,
	folderSize: true,
};

/** A saved server's, until it has said: what is not known to work there is not offered. */
export const BASICS_ONLY: Capabilities = {
	zip: false,
	extract: false,
	copy: false,
	search: false,
	folderSize: false,
};

export interface EntryContext {
	/** Left out, the place can do everything. */
	capabilities?: Capabilities;
	/** A read-only browser: it offers looking and downloading only. */
	frozen: boolean;
	/** Changes are refused (`frozen`, or a session that only watches): they are offered greyed out unless frozen. */
	readOnly: boolean;
	/** The host page has made this file read-only: it is not renamed, moved or deleted here. */
	pinned: boolean;
	/** The host page offers "Share link". */
	shareLink: boolean;
	/** The host page offers "Open in terminal". */
	openInTerminal: boolean;
}

export type EntryCommand =
	| "open"
	| "download"
	| "downloadZip"
	| "info"
	| "extract"
	| "move"
	| "copy"
	| "rename"
	| "copyPath"
	| "shareLink"
	| "openInTerminal"
	| "delete";

export type EntryMenuRow =
	| {
			command: EntryCommand;
			label: string;
			icon: IconName;
			kbd?: string;
			danger?: boolean;
			disabled?: boolean;
	  }
	| { divider: true };

/** The actions of one entry, in the order its menu shows them. */
export function entryActions(
	entry: FileEntry,
	{
		capabilities = EVERYTHING,
		frozen,
		readOnly,
		pinned,
		shareLink,
		openInTerminal,
	}: EntryContext,
): EntryMenuRow[] {
	// Looked at, not edited: a frozen browser, or a file that opens in the preview.
	const viewed =
		frozen || (isRegular(entry) && previewKindOf(entry.name) !== null);
	const plain = entry.type === "file" || entry.type === "dir";
	const rows: EntryMenuRow[] = [
		{
			command: "open",
			label: isFolder(entry) || viewed ? "Open" : "Edit",
			icon: isFolder(entry) ? "folder" : viewed ? "eye" : "edit",
			disabled: !isFolder(entry) && !isRegular(entry),
		},
	];
	if (isRegular(entry) && !isFolder(entry))
		rows.push({ command: "download", label: "Download", icon: "download" });
	if (capabilities.zip && entry.type === "dir")
		rows.push({
			command: "downloadZip",
			label: "Download as zip",
			icon: "download",
		});
	rows.push({ command: "info", label: "Info", icon: "info" });
	if (frozen) return rows;
	if (capabilities.extract && entry.type === "file" && isZip(entry.name))
		rows.push({
			command: "extract",
			label: "Extract…",
			icon: "archive",
			disabled: readOnly,
		});
	if (plain) {
		rows.push({
			command: "move",
			label: "Move to…",
			icon: "arrow-right",
			disabled: readOnly || pinned,
		});
		if (capabilities.copy)
			rows.push({
				command: "copy",
				label: "Copy to…",
				icon: "copy",
				disabled: readOnly,
			});
	}
	rows.push({
		command: "rename",
		label: "Rename",
		icon: "edit",
		kbd: "F2",
		disabled: readOnly || pinned,
	});
	rows.push({ command: "copyPath", label: "Copy path", icon: "copy" });
	// A copy is read, not changed, so it is offered whenever the browser is not frozen (`frozen` returned above).
	// A folder is shared as its zip, so only where one can be made.
	if (shareLink && plain && (entry.type === "file" || capabilities.zip))
		rows.push({ command: "shareLink", label: "Share link", icon: "link" });
	if (openInTerminal && isFolder(entry))
		rows.push({
			command: "openInTerminal",
			label: "Open in terminal",
			icon: "terminal",
		});
	rows.push({ divider: true });
	rows.push({
		command: "delete",
		label: "Delete",
		icon: "trash",
		danger: true,
		kbd: "Del",
		disabled: readOnly || pinned,
	});
	return rows;
}
