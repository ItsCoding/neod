import type { IconName } from "@/components/icons";
import { type EntryKind, isFolder } from "./paths";

/** The icon of an entry in a list (of Files, or of another list of files: only the type and a link's target count). */
export const iconOf = (entry: EntryKind): IconName =>
	isFolder(entry)
		? "folder"
		: entry.type === "symlink"
			? "link"
			: entry.type === "other"
				? "circle-dot"
				: "file-text";
