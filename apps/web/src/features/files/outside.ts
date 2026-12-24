import {
	type FilePlaceInfo,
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

/**
 * The question before `paths` of a machine are renamed, deleted or moved: none for what lies below its home folder. The
 * home folder itself asks, and so does everything while the home folder is not known. Nothing is called for it, and it
 * protects nothing: the machine's own rights decide.
 */
export function machineQuestion(
	paths: readonly string[],
	home: string | undefined,
	machine: string,
): string | undefined {
	const outside = paths.some(
		(path) => home === undefined || path === home || !isWithin(path, home),
	);
	if (!outside) return undefined;
	return `${paths.length > 1 ? "These are in" : "This is"} a system folder of ${machine}, which is running. A change here can stop the machine from working.`;
}

const DOING: Record<ChangeVerb, string> = {
	rename: "renaming",
	delete: "deleting",
	move: "moving",
};

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

const list = (
	names: readonly string[],
	quoted = (name: string) => `“${name}”`,
) =>
	names.length === 1
		? quoted(names[0] as string)
		: `${names.slice(0, -1).map(quoted).join(", ")} and ${quoted(names.at(-1) as string)}`;

/**
 * The question before `paths` are renamed, deleted or moved, or nothing for the owner's own folders. `uses` is who uses
 * them, a folder above one or one below it; `kinds` is whose each path is and `reals` where each really lies (links
 * resolved). `managed` tells which of the iCloud folders it is. `unchecked`: something could not be looked at, which is
 * said, also for a folder of the owner's own.
 */
export function questionFor(
	paths: readonly string[],
	verb: ChangeVerb,
	{
		uses,
		kinds,
		reals = [],
		managed = [],
		unchecked = false,
	}: {
		uses: readonly FolderUse[];
		kinds: readonly StorageKind[];
		reals?: readonly string[];
		managed?: readonly ManagedFolder[];
		unchecked?: boolean;
	},
): string | undefined {
	const what = DOING[verb];
	const it = paths.length > 1 ? "them" : "it";
	/** Where the used folder is, seen from what was chosen. */
	const where = (found: readonly FolderUse[]) => {
		if (paths.length > 1) return "part of what you chose";
		const at = [paths[0] as string, ...reals.slice(0, 1)];
		if (found.some((use) => at.some((path) => isWithin(path, use.path))))
			return "this folder";
		const held = [...new Set(found.map((use) => baseName(use.path)))];
		return held.length === 1
			? `“${held[0]}” in this folder`
			: "folders in this folder";
	};
	const byType = new Map<FolderUse["type"], FolderUse[]>();
	const copies = uses.filter((use) => use.copied);
	for (const use of uses)
		if (!use.copied)
			byType.set(use.type, [...(byType.get(use.type) ?? []), use]);

	const sentences = [...byType].map(([type, found]) => {
		const names = [...new Set(found.map((use) => use.name))];
		const at = where(found);
		switch (type) {
			case "stack": {
				const away = new Set(
					found.filter((use) => use.second).map((use) => use.name),
				);
				const said = list(names, (name) =>
					away.has(name) ? `“${name}” on the second computer` : `“${name}”`,
				);
				return names.length === 1
					? `The stack ${said} uses ${at}. After ${what} ${it}, the app may not find its data.`
					: `The stacks ${said} use ${at}. After ${what} ${it}, the apps may not find their data.`;
			}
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
				// only when Immich uses the Takeout folder itself (or one above or below it), not some other folder chosen with it
				return byType
					.get("stack")
					?.some(
						(use) =>
							use.name === "immich" &&
							found.some(
								(t) => isWithin(use.path, t.path) || isWithin(t.path, use.path),
							),
					)
					? `Immich reads the Google Takeout photos from ${at}. After ${what} ${it}, Immich may not find them.`
					: `neod's Google Takeout import uses ${at}. After ${what} ${it}, neod may not find the photos.`;
			case "backup":
				return `neod's backups are here. After ${what} them, a restore may not be possible.`;
			case "notes":
				return `neod keeps your Notes in ${at}. After ${what} ${it}, Notes may not find them.`;
			case "apps":
				return `Files of ${list(names)}, built in neod, are in ${at}. After ${what} ${it}, the app may not work.`;
			case "machine":
				return names.length === 1
					? `The machine ${list(names)} uses ${at}. After ${what} ${it}, it may not start.`
					: `The machines ${list(names)} use ${at}. After ${what} ${it}, they may not start.`;
			case "container":
				return names.length === 1
					? `The container ${list(names)} uses ${at}. After ${what} ${it}, it may not find its data.`
					: `The containers ${list(names)} use ${at}. After ${what} ${it}, they may not find their data.`;
			case "iso":
				return `Installation images for virtual machines are in ${at}.`;
			case "drop":
				return `neo Drop keeps files in ${at}.`;
			default:
				return `neod keeps its own files in ${at}.`;
		}
	});
	if (copies.length > 0) {
		const names = [...new Set(copies.map((use) => use.name))];
		const at = capital(where(copies));
		sentences.push(
			`${at} ${at.startsWith("Folders") ? "are" : "is"} backed up as ${list(names)}. After ${what} ${it}, ${names.length === 1 ? "that backup fails" : "those backups fail"} until you change ${names.length === 1 ? "its" : "their"} folders.`,
		);
	}
	const known =
		sentences.length > 0
			? sentences.join(" ")
			: kinds.includes("apps")
				? "This is in an app's folder, outside your own folders. The app may stop working."
				: kinds.includes("neod")
					? "This is a system folder, outside your own folders. A change here can stop neod or the server from working."
					: undefined;
	if (!unchecked) return known;
	const chosen = paths.length > 1 ? "what you chose" : "this";
	return known
		? `${known} neod could not check what uses ${chosen}, so there may be more.`
		: `neod could not check what uses ${chosen}. If an app or a machine does, it may stop working after ${what} ${it}.`;
}

/** What the home answer alone knows of the paths: no machine's disk, no link followed. */
function localFacts(paths: readonly string[], home: FilesHome | undefined) {
	const areas = home?.areas;
	const managed = home?.managed ?? [];
	return {
		uses: paths.flatMap((path) => usesOf(path, managed)),
		kinds: areas ? paths.map((path) => folderKind(path, home.home, areas)) : [],
		managed,
	};
}

/** The question from what the home answer knows. */
export function localQuestion(
	paths: readonly string[],
	verb: ChangeVerb,
	home: FilesHome | undefined,
): string | undefined {
	return paths.length === 0
		? undefined
		: questionFor(paths, verb, localFacts(paths, home));
}

/**
 * The question from the answer of `files.placeInfo`. Without one (it failed, or took too long) it is what the home answer
 * knows, and says that neod could not check: a change never goes on as if nobody used the folder.
 */
export function answerFor(
	paths: readonly string[],
	verb: ChangeVerb,
	home: FilesHome | undefined,
	info: FilePlaceInfo | null,
): string | undefined {
	return questionFor(
		paths,
		verb,
		info
			? {
					uses: info.users,
					kinds: info.items.map((item) => item.kind),
					reals: info.items.map((item) => item.real),
					managed: home?.managed,
					unchecked: info.unchecked,
				}
			: { ...localFacts(paths, home), unchecked: true },
	);
}
