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

/** Where neod mounts the NAS shares; a share's folders are below `/mnt/neo/<share>`. */
export const MOUNT_ROOT = "/mnt/neo";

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
};

export const BACKED_UP_TEXT: Record<BackedUp, string> = {
	yes: "Yes",
	no: "No",
	partly: "Partly",
	unknown: "Not known",
};

/**
 * The name a folder is shown by: a folder of a share starts with the share's display name ("neo/nuc/backups"); any other folder is
 * named by its last part ("/var/lib/neo" is "neo"), the path column shows the whole of it.
 */
export function folderName(path: string, layout: StorageLayout): string {
	const prefix = `${MOUNT_ROOT}/`;
	if (path.startsWith(prefix)) {
		const [share, ...rest] = path.slice(prefix.length).split("/");
		if (share) {
			const label = shareLabel(layout, share);
			return rest.length > 0 ? `${label}/${rest.join("/")}` : label;
		}
	}
	const last = path
		.split("/")
		.filter((part) => part !== "")
		.pop();
	return last ?? path;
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
