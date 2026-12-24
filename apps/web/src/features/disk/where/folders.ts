import {
	type BackedUp,
	type FolderUser,
	type FolderUserType,
	type StorageKind,
	type StorageLayout,
	shareLabel,
	type UsedFolder,
} from "@neo/shared";
import { formatBytes } from "@/lib/format";

/** The three kinds of the storage rule, in the order the page shows them. */
export const KIND_ORDER: readonly StorageKind[] = ["yours", "apps", "neod"];

export const KIND_TEXT: Record<StorageKind, { title: string; text: string }> = {
	yours: {
		title: "Yours",
		text: "The home folder and the Home share. The owner is the login user.",
	},
	apps: {
		title: "Apps",
		text: "Stacks, Docker volumes and the app folders on neod's share. The owner is the app or neod.",
	},
	neod: {
		title: "neod",
		text: "neod's own data: system folders, backups, machine images and ISO images. The owner is neod or root.",
	},
};

export const FIXED_TEXT =
	"The installer and updates expect this here. It is not moved.";

const USER_TYPE_LABEL: Record<FolderUserType, string> = {
	stack: "Stack",
	machine: "Machine",
	backup: "Backup",
	icloud: "iCloud",
	takeout: "Takeout",
	notes: "Notes",
	iso: "ISO",
	apps: "App",
	drop: "Share",
	neod: "neod",
	container: "Container",
};

export const BACKED_UP_TEXT: Record<BackedUp, string> = {
	yes: "Yes",
	no: "No",
	partly: "Partly",
	unknown: "Not known",
};

/**
 * The name a folder is shown by: its last part ("/var/lib/neo" is "neo", "…/neo-host/backups" is "backups"); the path column shows the
 * whole of it. The Home share's root is shown by its display name. The share roots are not stored with the folders, so a share
 * is recognised by its name (`shares`) and only among the folders of the user.
 */
export function folderName(
	folder: UsedFolder,
	layout: StorageLayout,
	shares: readonly string[],
): string {
	const last = folder.path
		.split("/")
		.filter((part) => part !== "")
		.pop();
	if (last === undefined) return folder.path;
	if (folder.kind === "yours" && shares.includes(last))
		return shareLabel(layout, last);
	return last;
}

/** "Stack: kiwix, Backup: vms", or what it says when nothing uses the folder itself. */
export function usersText(users: FolderUser[]): string {
	if (users.length === 0) return "Nobody uses it directly";
	return users.map((u) => `${USER_TYPE_LABEL[u.type]}: ${u.name}`).join(", ");
}

/** The size of the last scan, or "Not scanned yet". */
export function sizeText(folder: UsedFolder): string {
	return folder.sizeBytes === null
		? "Not scanned yet"
		: formatBytes(folder.sizeBytes);
}

/** Every folder under its kind; the kinds come in the order of the rule even when one is empty. */
export function groupByKind(
	folders: UsedFolder[],
): Record<StorageKind, UsedFolder[]> {
	const groups: Record<StorageKind, UsedFolder[]> = {
		yours: [],
		apps: [],
		neod: [],
	};
	for (const f of folders) groups[f.kind].push(f);
	return groups;
}
