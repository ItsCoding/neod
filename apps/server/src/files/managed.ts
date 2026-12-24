import {
	type FileAreas,
	type FolderUserType,
	folderKind,
	type ManagedFolder,
	MOUNT_ROOT,
	type MountName,
	NEO_HOME_DIR,
} from "@neo/shared";
import { nasMount } from "../db/schema.js";
import {
	type FolderUseRef,
	folderUses,
	type WhereDeps,
} from "../storage/where.js";

// The folders the Files sidebar marks, and who is named before one of them is changed. It comes from the storage registry
// (storage/where.ts), by the paths Files shows.

/** What the mark says. A folder with several uses takes the text of the first type in this order. */
const TEXT: Record<FolderUserType, (use: FolderUseRef) => string> = {
	icloud: ({ field }) =>
		`Copy of iCloud${field === "config.drive" ? " Drive" : field === "config.photos" ? " Photos" : ""}. Changes here do not go to iCloud.`,
	takeout: ({ field }) =>
		field === "settings.source"
			? "neod reads your Google Takeout from here."
			: "Copied from Google Takeout.",
	stack: ({ name, field, second }) =>
		second
			? `The stack “${name}” on the second computer uses this folder.`
			: field === "project"
				? `Folder of the stack “${name}”. The app reads and writes here.`
				: `The stack “${name}” uses this folder.`,
	backup: () => "neod's backups. Changing them can make a restore impossible.",
	notes: () => "neod keeps your Notes here.",
	apps: () => "Files of an app built in neod.",
	machine: () => "Disks of a virtual machine.",
	iso: () => "Installation images for virtual machines.",
	drop: () => "neo Drop keeps files here.",
	neod: () => "neod's own files: deployments, logs and uploads.",
	container: ({ name }) => `The container “${name}” uses this folder.`,
};
const ORDER = Object.keys(TEXT);

export async function managedFolders(
	deps: WhereDeps,
	home: string,
	areas: FileAreas,
	/** Told when something that names folders could not be read: the list may then miss some. */
	unread?: () => void,
	/** Where Files shows the stacks' folders. */
	stacksShown?: string,
): Promise<ManagedFolder[]> {
	// The mock host keeps the shares and the stacks' folders elsewhere than Files shows them.
	const moved = deps.db
		.select({ name: nasMount.name })
		.from(nasMount)
		.all()
		.map(({ name }) => ({
			from: deps.storage.pathOf(name as MountName),
			to: `${MOUNT_ROOT}/${name}`,
		}));
	if (stacksShown) moved.push({ from: deps.env.stacksRoot, to: stacksShown });
	const shown = (path: string): string => {
		const at = moved.find(
			(m) => path === m.from || path.startsWith(`${m.from}/`),
		);
		return at ? `${at.to}${path.slice(at.from.length)}` : path;
	};

	const uses = await folderUses(deps, unread);
	uses.push({
		path: `${home === "/" ? "" : home}/${NEO_HOME_DIR}`,
		type: "neod",
		name: "neod",
		field: "home",
	});

	const folders = new Map<string, FolderUseRef[]>();
	for (const use of uses) {
		const path = shown(use.path);
		// another account's home: not a folder Files may name
		if (
			path.startsWith("/home/") &&
			home !== "/" &&
			!path.startsWith(`${home}/`)
		)
			continue;
		folders.set(path, [...(folders.get(path) ?? []), use]);
	}

	return [...folders]
		.sort(([a], [b]) => (a < b ? -1 : 1))
		.map(([path, found]) => {
			const sorted = found.sort(
				(a, b) =>
					ORDER.indexOf(a.type) - ORDER.indexOf(b.type) ||
					// a stack's own folder says more than a bind into it
					Number(b.field === "project") - Number(a.field === "project") ||
					a.name.localeCompare(b.name),
			);
			const first = sorted[0] as FolderUseRef;
			const users = new Map(
				sorted.map(({ type, name, second }) => [
					`${type}|${name}|${second ?? ""}`,
					{ type, name, ...(second ? { second } : {}) },
				]),
			);
			return {
				path,
				kind: folderKind(path, home, areas),
				text: TEXT[first.type](first),
				users: [...users.values()],
			};
		});
}
