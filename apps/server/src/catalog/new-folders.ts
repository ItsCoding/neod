// The folders of an install that are not there yet. neo makes them (as neo, so Docker does not make them for root), and
// gives a default folder of the owner's files to the user the app runs as: once, only the folder itself, and only when
// this install made it. A folder that was there, or one of the owner's own choosing, keeps its owner.

import { lstat } from "node:fs/promises";
import { BUSYBOX } from "@neo/catalog";
import type { DockerDriver } from "@neo/host";
import {
	type CatalogApp,
	type InstallInput,
	type JobView,
	NeoError,
} from "@neo/shared";
import { CatalogFolderParams } from "../jobs/kinds/catalog-folder.js";
import type { JobService } from "../jobs/service.js";
import { isFinal } from "../jobs/store.js";
import type { HomeTargets } from "../storage/home-targets.js";
import { homePlace } from "./home-folders.js";
import { type Location, locationOf } from "./locations.js";

/** The end of a job, also of one that runs as its own unit (where `jobs.ended` does not wait). */
export async function finished(jobs: JobService, id: string): Promise<JobView> {
	let unwatch: (() => void) | undefined;
	const view = await new Promise<JobView>((resolve) => {
		unwatch = jobs.watch(id, (v) => {
			if (isFinal(v.state)) resolve(v);
		});
	});
	unwatch?.();
	await jobs.ended(id);
	return view;
}

export interface NewFolderDeps {
	jobs: JobService;
	docker: Pick<DockerDriver, "runOnce">;
	locations: Location[];
	/** Makes a folder below the login user's home folder, as that user (never as neo, which cannot see /home). */
	home?: Pick<HomeTargets, "prepare"> | undefined;
	audit(action: string, target: string): void;
	onError(error: unknown): void;
}

/**
 * Gives `/neo-folder` to the user `$2`, only while it is the folder with device and inode `$1`. Docker follows a link
 * when it mounts, and a mount is fixed once the container runs: a link swapped into the folder's place is refused here.
 */
export const CHOWN_SAME_FOLDER =
	'test "$(stat -c %d:%i /neo-folder)" = "$1" && exec chown -h "$2" /neo-folder';

const missing = (path: string): Promise<boolean> =>
	lstat(path).then(
		() => false,
		(error: NodeJS.ErrnoException) => error.code === "ENOENT",
	);

async function busybox(
	docker: NewFolderDeps["docker"],
	entrypoint: string,
	args: string[],
	mounts: { source: string; target: string }[],
): Promise<boolean> {
	const { code } = await docker.runOnce({
		image: BUSYBOX,
		entrypoint,
		args,
		mounts: mounts.map((m) => ({ ...m, type: "bind", readOnly: false })),
		user: "0:0",
		network: "none",
		labels: { "dev.neo.managed": "1" },
		onLine: () => {},
		signal: AbortSignal.timeout(5 * 60_000),
	});
	return code === 0;
}

/** A folder this install made, below the location `root`. */
export interface MadeFolder {
	root: string;
	path: string;
}

/** Runs the folder job; null when it did not work (which is reported). */
async function folderJob(
	d: NewFolderDeps,
	params: CatalogFolderParams,
): Promise<JobView["result"]> {
	const job = await d.jobs.start("catalog.folder", params);
	const view = await finished(d.jobs, job.id);
	if (view.state === "succeeded") return view.result;
	d.onError(new Error(view.message));
	return null;
}

const params = (root: string, path: string) =>
	CatalogFolderParams.safeParse({ root, rel: path.slice(root.length + 1) });

/** Takes away what `makeNewFolders` made, the inner folder first: each only while it is empty. */
export async function removeNewFolders(
	d: NewFolderDeps,
	made: MadeFolder[],
): Promise<void> {
	for (const { root, path } of made.toReversed()) {
		const parsed = params(root, path);
		if (parsed.success)
			await folderJob(d, { ...parsed.data, remove: true }).catch(d.onError);
	}
}

/**
 * `owners`: by volume, the user that writes it (`renderApp`). What it makes goes into `created` as it goes, so that a
 * failed install can take it away. Returns what the owner has to know.
 */
export async function makeNewFolders(
	d: NewFolderDeps,
	app: CatalogApp,
	input: Pick<InstallInput, "name" | "folders">,
	owners: Record<string, string>,
	created: MadeFolder[],
): Promise<string[]> {
	const warnings: string[] = [];
	const local = d.locations.find((l) => l.id === "local");
	/** By path, the user it is for; decided here, never by the client. */
	const wanted = new Map<string, string | null>();
	for (const choice of input.folders) {
		const { path } = choice;
		if (path === null) continue;
		// a folder in the home is made (or found) through the file helper; neo's own look at /home says nothing
		if (homePlace(d.locations, path)) {
			wanted.set(path, null);
			continue;
		}
		if (!(await missing(path))) continue;
		const folder = app.folders.find((f) => f.id === choice.id);
		const usual =
			local && folder?.kind === "user"
				? `${local.path}/${input.name}/${folder.volume}`
				: null;
		const owner =
			usual === path ? (owners[folder?.volume ?? ""] ?? null) : null;
		wanted.set(path, wanted.get(path) ?? owner);
	}
	// before anything is made: a folder that could not be given away would count as the owner's at the next try
	if (
		[...wanted.values()].some((owner) => owner !== null) &&
		!(await busybox(d.docker, "true", [], []))
	)
		throw new NeoError(
			"UNAVAILABLE",
			"The image that sets the owner of the app's folders could not be run",
		);
	for (const [path, owner] of wanted) {
		const inHome = homePlace(d.locations, path);
		if (inHome) {
			// the login user's own folder: made as that user, never given to the app's user, never taken away again by neod
			// (a failed install leaves an empty folder in the owner's home; deleting there is the owner's choice)
			if (inHome.rel.split("/").some((segment) => segment.startsWith(".")))
				throw new NeoError("INVALID", `${path} is a dot folder`);
			try {
				if (!d.home) throw new Error("no file helper");
				await d.home.prepare(inHome.rel);
			} catch {
				throw new NeoError(
					"UNAVAILABLE",
					`${path} could not be made in your home folder`,
				);
			}
			d.audit("catalog.folder", path);
			continue;
		}
		const root = locationOf(d.locations, path)?.path;
		const parsed = root === undefined ? undefined : params(root, path);
		if (root === undefined || !parsed?.success) continue;
		const notGiven = `${path} could not be given to the app's user (${owner}). The app may be unable to write there: change the folder's owner.`;
		const result = await folderJob(d, parsed.data);
		if (!result) {
			// Docker then makes it, for root, as for any bind
			if (owner !== null) warnings.push(notGiven);
			continue;
		}
		for (const folder of result.created as string[])
			created.push({ root, path: folder });
		// no id: made by somebody else between the two looks, not this install's
		const { id } = result;
		if (typeof id !== "string") continue;
		d.audit("catalog.folder", path);
		if (owner === null) continue;
		const given = await busybox(
			d.docker,
			"sh",
			["-c", CHOWN_SAME_FOLDER, "sh", id, owner],
			[{ source: path, target: "/neo-folder" }],
		).catch((error: unknown) => {
			d.onError(error);
			return false;
		});
		if (given) continue;
		d.onError(new Error(notGiven));
		warnings.push(notGiven);
	}
	return warnings;
}
