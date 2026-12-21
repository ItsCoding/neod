import { readFile } from "node:fs/promises";
import {
	ICLOUD_ERROR_TEXT,
	type ICloudAccountConfig,
	type ICloudPart,
	icloudReserve,
	runsAsLogin,
	type StorageLayout,
	workerUser,
} from "@neo/shared";
import type { ICloudAccount } from "./account.js";
import {
	checkTarget,
	destinationPath,
	ICloudError,
	type PathDeps,
	rootOf,
	targetPlace,
	targetRoot,
} from "./paths.js";

// What a run (or a test) is told about the folders: the paths, the mounts a job unit may write, and who the container is.
// Made by the server when the run starts, where the home folder can be looked at (through `HomeTargets`); the job process
// never looks into the home folder.

export interface RunFolderDeps {
	paths: PathDeps;
	/** The storage layout (which share is the Home share): files on it belong to the login user. */
	layout: () => StorageLayout;
	/** `<uid>:<gid>` of neo: the worker writes as neo unless a folder is the login user's. */
	neoUser: string;
	/** The id of the group `neo-stacks` (null: there is none). */
	stacksGid: () => Promise<number | null>;
}

export interface RunTargetParams {
	path: string;
	root: string | null;
	reserveBytes: number;
}

export interface RunFolderParams {
	path?: string;
	root?: string;
	drive?: RunTargetParams | null;
	photos?: RunTargetParams | null;
	user?: string;
	groupAdd?: number[];
}

export interface RunPlan {
	params: RunFolderParams;
	/** Every folder this run writes (for the checks against folder backups and other writers). */
	paths: string[];
}

/** The id of a group in `/etc/group` (null: not there). */
export async function groupId(
	name: string,
	file = "/etc/group",
): Promise<number | null> {
	let text: string;
	try {
		text = await readFile(file, "utf8");
	} catch {
		return null;
	}
	for (const line of text.split("\n")) {
		const [group, , id] = line.split(":");
		if (group === name && /^[0-9]{1,10}$/.test(id ?? "")) return Number(id);
	}
	return null;
}

/** The folders of a run, looked at now. A folder in the home folder is checked through `HomeTargets` (nothing else of it is seen). */
export async function planRun(
	d: RunFolderDeps,
	settings: ICloudAccountConfig,
	account: Pick<ICloudAccount, "initialised">,
): Promise<RunPlan> {
	if (settings.legacy) {
		const path = destinationPath(d.paths.roots, settings.legacy);
		return {
			params: { path, root: rootOf(d.paths.roots, settings.legacy) },
			paths: [path],
		};
	}
	const params: RunFolderParams = {};
	const paths: string[] = [];
	for (const part of ["drive", "photos"] as const satisfies ICloudPart[]) {
		const target = settings[part];
		if (!target) continue;
		if (target.place === "share") {
			const place = await targetPlace(d.paths, target);
			params[part] = {
				path: place.host,
				root: targetRoot(d.paths, target),
				// the job looks at the share itself (it is mounted, the marker, the folder); a share's reserve is small
				reserveBytes: icloudReserve(0, false),
			};
			paths.push(place.host);
		} else {
			const found = await checkTarget(
				d.paths,
				target,
				{ email: settings.email, initialised: account.initialised(part) },
				part,
			);
			// the job cannot look into the home folder, so a full disk is found here, before anything signs in to Apple
			if (found.disk && found.disk.freeBytes < found.disk.reserveBytes) {
				const gb = (n: number) => `${(n / 1e9).toFixed(1)} GB`;
				throw new ICloudError(
					"storage_full",
					`${ICLOUD_ERROR_TEXT.storage_full} The disk of the folder for ${part === "drive" ? "Drive" : "Photos"} has ${gb(found.disk.freeBytes)} free and neod keeps ${gb(found.disk.reserveBytes)} free.`,
				);
			}
			params[part] = {
				path: found.path,
				root: null,
				reserveBytes: found.reserveBytes,
			};
			paths.push(found.path);
		}
	}
	// the file helper is asked for the login user's ids only when a folder is the login user's: a run with folders on other shares
	// does not need it (and goes on when it is down)
	const asLogin = runsAsLogin(
		{ drive: settings.drive, photos: settings.photos },
		d.layout(),
	);
	const login =
		asLogin && d.paths.home ? await d.paths.home.targets.home() : null;
	try {
		const who = workerUser(
			{ drive: settings.drive, photos: settings.photos },
			d.layout(),
			{
				neo: d.neoUser,
				login: { uid: login?.uid ?? 0, gid: login?.gid ?? 0 },
				stacksGid: (await d.stacksGid()) ?? 0,
			},
		);
		if (who.groupAdd.length > 0) {
			params.user = who.user;
			params.groupAdd = who.groupAdd;
		}
	} catch (error) {
		if (!(error instanceof RangeError)) throw error;
		throw new ICloudError(
			"worker_start",
			"The login user or the group neo-stacks is not known on this host. Run the installer again.",
		);
	}
	return { params, paths };
}
