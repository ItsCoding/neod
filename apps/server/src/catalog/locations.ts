// Where the owner's files of an app may live: this server's disk, the NAS shares Docker may use and mounted drives.

import { stat, statfs } from "node:fs/promises";
import { basename } from "node:path";
import type { HostDrivers } from "@neo/host";
import { listDrives } from "../disk/drives.js";
import { isInside } from "../stacks/layout.js";
import type { NasStorage } from "../stacks/nas.js";
import { realPath } from "../stacks/risk.js";
import type { HomeTargets } from "../storage/home-targets.js";

export interface Location {
	id: string;
	label: string;
	path: string;
	freeBytes: number | null;
}

export interface LocationSources {
	/** The folder of this server's disk (`/srv/data`); offered only while the folder is there. */
	localRoot: string;
	/** The mock host has no /srv/data on the machine that runs it: the local disk is offered all the same. */
	localAlways?: boolean | undefined;
	storage: NasStorage | undefined;
	helper: HostDrivers["helper"];
	/** The login user's home folder, reached through the file helper (neo cannot see /home). */
	home?: Pick<HomeTargets, "home" | "free"> | undefined;
}

/** The id of the location that is the login user's home folder ("Your files"). */
export const HOME_LOCATION = "home";

/** Drives are mounted below this folder (Disk > Drives). */
const MEDIA = "/media/";

const freeOf = (path: string): Promise<number | null> =>
	statfs(path).then(
		(s) => s.bavail * s.bsize,
		() => null,
	);

const isFolder = (path: string): Promise<boolean> =>
	stat(path).then(
		(s) => s.isDirectory(),
		() => false,
	);

export async function listLocations(o: LocationSources): Promise<Location[]> {
	const out: Location[] = [];
	// the owner's own files first: the home folder, when the file helper names one (the mock host's `/` is none)
	const home = await o.home?.home().then(
		(h) => (h.path === "/" ? null : h.path),
		() => null,
	);
	if (o.home && home)
		out.push({
			id: HOME_LOCATION,
			label: "Your files (home folder)",
			path: home,
			freeBytes: await o.home.free(),
		});
	// /srv/data is a legacy folder: a host that never had it does not offer it
	if (o.localAlways || (await isFolder(o.localRoot)))
		out.push({
			id: "local",
			label: "This server (local disk)",
			path: o.localRoot,
			freeBytes: await freeOf(o.localRoot),
		});
	const shares = (await o.storage?.list().catch(() => [])) ?? [];
	for (const share of shares)
		if (share.purposes.includes("docker") && share.status.state === "mounted")
			out.push({
				id: `nas:${share.spec.name}`,
				label: `NAS · ${share.spec.name}`,
				path: o.storage?.pathOf(share.spec.name) ?? "",
				freeBytes: share.status.freeBytes,
			});
	// A host without the drive list (or a helper that does not answer) has no drives here, not an error.
	const drives = await listDrives(o.helper).catch(() => null);
	for (const partition of drives?.drives.flatMap((d) => d.partitions) ?? [])
		for (const at of partition.mountpoints)
			if (at.startsWith(MEDIA) && !out.some((l) => l.path === at))
				out.push({
					id: `drive:${at}`,
					label: `Drive · ${partition.label || basename(at)}`,
					path: at,
					freeBytes:
						partition.usedBytes === null
							? await freeOf(at)
							: Math.max(0, partition.sizeBytes - partition.usedBytes),
				});
	return out;
}

/**
 * The location a folder lies in, or null: below a listed location (never its root, which on this server holds every
 * stack), also after links, and without a `$`, which Compose would read as a variable.
 */
export function locationOf(
	locations: Location[],
	path: string,
): Location | null {
	if (path.includes("$")) return null;
	return (
		locations.find(
			(l) =>
				path !== l.path &&
				isInside(l.path, path) &&
				isInside(realPath(l.path), realPath(path)),
		) ?? null
	);
}
