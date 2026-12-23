import type { FileEntry } from "@neo/shared";
import type { IconName } from "@/components/icons";
import { isFolder } from "./paths";

/** The icon of an entry in a list. */
export const iconOf = (entry: FileEntry): IconName =>
	isFolder(entry)
		? "folder"
		: entry.type === "symlink"
			? "link"
			: entry.type === "other"
				? "circle-dot"
				: "file-text";
