import {
	type FilesHome,
	type FolderUse,
	folderKind,
	type ManagedFolder,
	type StorageKind,
	usesOf,
} from "@neo/shared";
import { baseName, isWithin } from "./paths";

// What is said about folders outside the owner's own: the badge in the path bar, the mark on a folder neod fills or an app
// uses, and the question before a change that could break one of them. All of it is for this server's files only: a
// machine's and a saved server's home answer carries neither `areas` nor `managed`.

/** "App" or "System" for a path outside the owner's own places, else nothing. */
export function badgeFor(
	path: string,
	home: FilesHome | undefined,
): "App" | "System" | undefined {
	if (!home?.areas) return undefined;
	const kind = folderKind(path, home.home, home.areas);
	return kind === "apps" ? "App" : kind === "neod" ? "System" : undefined;
}

/** The managed folder the path is, or lies in (the nearest one). */
export function markFor(
	path: string,
	managed: readonly ManagedFolder[] | undefined,
): ManagedFolder | undefined {
	return managed
		?.filter((folder) => isWithin(path, folder.path))
		.sort((a, b) => b.path.length - a.path.length)[0];
}

export type ChangeVerb = "rename" | "delete" | "move";

const DOING: Record<ChangeVerb, string> = {
	rename: "renaming",
	delete: "deleting",
	move: "moving",
};

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

const list = (names: readonly string[]) =>
	names.length === 1
		? `“${names[0]}”`
		: `${names
				.slice(0, -1)
				.map((n) => `“${n}”`)
				.join(", ")} and “${names.at(-1)}”`;

/**
 * The question before `paths` are renamed, deleted or moved, or nothing for the owner's own folders. `uses` is who uses
 * each of them, a folder above it or one below it (`files.placeInfo` for one path, `usesOf` for several); `kinds` is whose
 * each path is. `managed` tells which of the iCloud folders it is.
 */
export function questionFor(
	paths: readonly string[],
	verb: ChangeVerb,
	{
		uses,
		kinds,
		managed = [],
	}: {
		uses: readonly FolderUse[];
		kinds: readonly StorageKind[];
		managed?: readonly ManagedFolder[];
	},
): string | undefined {
	const what = DOING[verb];
	const it = paths.length > 1 ? "them" : "it";
	/** Where the used folder is, seen from what was chosen. */
	const where = (found: readonly FolderUse[]) => {
		if (paths.length > 1) return "part of what you chose";
		const path = paths[0] as string;
		if (found.some((use) => isWithin(path, use.path))) return "this folder";
		const held = [...new Set(found.map((use) => baseName(use.path)))];
		return held.length === 1
			? `“${held[0]}” in this folder`
			: "folders in this folder";
	};
	const byType = new Map<FolderUse["type"], FolderUse[]>();
	for (const use of uses)
		byType.set(use.type, [...(byType.get(use.type) ?? []), use]);

	const sentences = [...byType].map(([type, found]) => {
		const names = [...new Set(found.map((use) => use.name))];
		const at = where(found);
		switch (type) {
			case "stack":
				return names.length === 1
					? `The stack ${list(names)} uses ${at}. After ${what} ${it}, the app may not find its data.`
					: `The stacks ${list(names)} use ${at}. After ${what} ${it}, the apps may not find their data.`;
			case "icloud": {
				const text = managed.find((m) => m.path === found[0]?.path)?.text ?? "";
				const copy = text.includes("iCloud Drive")
					? "iCloud Drive"
					: text.includes("iCloud Photos")
						? "iCloud Photos"
						: "iCloud";
				const to =
					at === "this folder"
						? "this path"
						: paths.length > 1
							? at
							: "a folder in here";
				return `${copy} is copied to ${to}. ${capital(what)} here does not change that. To move it, use Move… in the iCloud settings.`;
			}
			case "takeout":
				return byType.get("stack")?.some((use) => use.name === "immich")
					? `Immich reads the Google Takeout photos from ${at}. After ${what} ${it}, Immich may not find them.`
					: `neod's Google Takeout import uses ${at}. After ${what} ${it}, neod may not find the photos.`;
			case "backup":
				return `neod's backups are here. After ${what} them, a restore may not be possible.`;
			case "notes":
				return `neod keeps your Notes in ${at}. After ${what} ${it}, Notes may not find them.`;
			case "apps":
				return `Files of ${list(names)}, built in neod, are in ${at}. After ${what} ${it}, the app may not work.`;
			case "machine":
				return `The machine ${list(names)} has a disk in ${at}. After ${what} ${it}, it may not start.`;
			case "iso":
				return `Installation images for virtual machines are in ${at}.`;
			case "drop":
				return `neo Drop keeps files in ${at}.`;
			default:
				return `neod keeps its own files in ${at}.`;
		}
	});
	if (sentences.length > 0) return sentences.join(" ");
	if (kinds.includes("apps"))
		return "This is in an app's folder, outside your own folders. The app may stop working.";
	if (kinds.includes("neod"))
		return "This is a system folder, outside your own folders. A change here can stop neod or the server from working.";
	return undefined;
}

/** The question from what the home answer knows: for bulk actions, drag and Move to (no extra calls). */
export function localQuestion(
	paths: readonly string[],
	verb: ChangeVerb,
	home: FilesHome | undefined,
): string | undefined {
	const areas = home?.areas;
	if (!home || !areas || paths.length === 0) return undefined;
	const managed = home.managed ?? [];
	return questionFor(paths, verb, {
		uses: paths.flatMap((path) => usesOf(path, managed)),
		kinds: paths.map((path) => folderKind(path, home.home, areas)),
		managed,
	});
}
