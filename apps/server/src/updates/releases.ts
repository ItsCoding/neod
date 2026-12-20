import { existsSync, readFileSync } from "node:fs";
import { lstat, readdir, readFile, readlink } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type NeoReleaseInfo,
	type ReleaseArch,
	ReleaseVersion,
	releaseArchOf,
} from "@neo/shared";
import { journalCount } from "./release.js";

/** The release this process was started from: `<release>/VERSION`, and its migrations. */
export interface RunningRelease {
	version: string;
	migrations: number;
	arch: ReleaseArch | null;
}

/** `<release>/app/dist/updates/releases.js` -> `<release>`; tests pass their own folder. */
export function releaseRootOfModule(): string {
	return fileURLToPath(new URL("../../../", import.meta.url));
}

/** Reads VERSION and the journal of the release in `root`; `fallbackVersion` when the folder is not a release (a source checkout). */
export function readRunningRelease(
	root: string,
	fallbackVersion: string,
	journalFile: string,
): RunningRelease {
	let version = fallbackVersion;
	try {
		const text = readFileSync(join(root, "VERSION"), "utf8").trim();
		if (ReleaseVersion.safeParse(text).success) version = text;
	} catch {
		// a source checkout has no VERSION file
	}
	let migrations = 0;
	if (existsSync(journalFile)) {
		try {
			migrations = journalCount(readFileSync(journalFile, "utf8"));
		} catch {
			migrations = 0;
		}
	}
	return { version, migrations, arch: releaseArchOf(process.arch) };
}

export interface ReleaseFolders {
	/** `/opt/neo/releases` */
	releasesDir: string;
	/** `/opt/neo/current` (a link to `releases/<version>`). */
	currentLink: string;
}

/** The releases kept on disk, newest activation first. A folder whose name is not a version, or that starts with a dot (a copy in progress), is not listed. */
export async function listReleases(
	folders: ReleaseFolders,
): Promise<NeoReleaseInfo[]> {
	const names = await readdir(folders.releasesDir).catch(() => [] as string[]);
	const active = (await readlink(folders.currentLink).catch(() => "")).replace(
		/^.*\//,
		"",
	);
	const out: NeoReleaseInfo[] = [];
	for (const name of names) {
		if (name.startsWith(".") || !ReleaseVersion.safeParse(name).success)
			continue;
		const dir = join(folders.releasesDir, name);
		const info = await lstat(dir).catch(() => null);
		if (!info?.isDirectory()) continue;
		let migrations: number | null = null;
		try {
			migrations = journalCount(
				await readFile(
					join(dir, "app", "drizzle", "meta", "_journal.json"),
					"utf8",
				),
			);
		} catch {
			migrations = null;
		}
		out.push({
			version: name,
			active: name === active,
			migrations,
			activatedAt: Math.floor(info.mtimeMs),
		});
	}
	return out.sort(
		(a, b) =>
			b.activatedAt - a.activatedAt || a.version.localeCompare(b.version),
	);
}
