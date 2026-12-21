// "Your files" in the App Store: folders below the login user's home folder. neo cannot see /home, so every look and every
// folder made goes through the file helper (HomeBinds.verdict, HomeTargets.prepare); a dot folder, a link on the way, the home
// itself and another user's home are refused. A folder made here is never taken away again by neod.
import { type FolderChoice, NeoError } from "@neo/shared";
import type { HomeBinds } from "../stacks/home-binds.js";
import type { HomeTargets } from "../storage/home-targets.js";
import { HOME_LOCATION, type Location, locationOf } from "./locations.js";

/** The home location of the list and the folder `path` below it, or null when `path` lies in another location. */
export function homePlace(
	locations: Location[],
	path: string,
): { location: Location; rel: string } | null {
	const location = locationOf(locations, path);
	if (!location || location.id !== HOME_LOCATION) return null;
	return { location, rel: path.slice(location.path.length + 1) };
}

/**
 * "New folder" below the home location: `rel` is plain folder names (no dot folder, no `$`, which Compose would read as a
 * variable). Looked at first (a link on the way is refused), then made as the login user, only what is missing.
 */
export async function makeHomeFolder(
	home: Pick<HomeTargets, "prepare"> | undefined,
	binds: Pick<HomeBinds, "verdict"> | undefined,
	location: Location,
	rel: string,
): Promise<string> {
	const path = `${location.path}/${rel}`;
	if (
		rel === "" ||
		rel.includes("$") ||
		rel.split("/").some((s) => s === "" || s === ".." || s.startsWith("."))
	)
		throw new NeoError("INVALID", "That is not a folder neod can make");
	const verdict = await binds?.verdict(location.path, path);
	if (!home || !verdict)
		throw new NeoError(
			"UNAVAILABLE",
			"Your home folder cannot be looked at right now",
		);
	if (verdict.problem !== null)
		throw new NeoError("INVALID", `${path} cannot be used: ${verdict.problem}`);
	try {
		return (await home.prepare(rel)).path;
	} catch {
		throw new NeoError("UNAVAILABLE", "The folder could not be made");
	}
}

/** Every chosen folder in the home location may be used: looked at through the file helper, nothing made. Throws INVALID. */
export async function assertHomeFolders(
	folders: FolderChoice[],
	locations: Location[],
	binds: Pick<HomeBinds, "verdict"> | undefined,
): Promise<void> {
	for (const folder of folders) {
		if (folder.path === null) continue;
		const place = homePlace(locations, folder.path);
		if (!place) continue;
		const verdict = await binds?.verdict(place.location.path, folder.path);
		if (!verdict)
			throw new NeoError(
				"INVALID",
				"Your home folder cannot be looked at right now",
			);
		if (verdict.problem !== null)
			throw new NeoError(
				"INVALID",
				`${folder.path} cannot be used: ${verdict.problem}`,
			);
	}
}
