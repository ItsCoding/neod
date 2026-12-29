import {
	type DataDiskState,
	type DataDiskView,
	type FileAreas,
	type FileFavorite,
	type FilePlace,
	type FilesHome,
	folderKind,
	MOUNT_ROOT,
	type NasMount,
	type NfsMountState,
	neoFolder,
	type StorageLayout,
	shareLabel,
} from "@neo/shared";
import { FilesFailure, type FilesService } from "./service.js";
import { inTime, LOOK_MS, type Walked } from "./walk.js";

// The places of the Files sidebar for this server's own files: Favorites, Disks (the data disks), Locations (NAS shares and USB
// drives), Apps and System, in the order they are shown. A place on a NAS share is judged by the share's last known state alone, and a folder
// elsewhere by one `resolve`, which follows no link into a share that does not answer: a hanging share delays nobody.

const REASONS: Record<Exclude<NfsMountState, "mounted">, string> = {
	unmounted: "Disconnected",
	stalled: "The NAS does not answer",
	failed: "The share could not be mounted",
	missing: "The mount unit is gone",
};
/** The states in which a look into the share may never come back. */
const HANGS: readonly NfsMountState[] = ["stalled", "failed"];
const NOT_FOUND = "Folder not found";
const NO_ANSWER = "Does not answer";
const CANNOT = "Cannot be opened";
/** A folder the login user may not look into is asked of the helper that serves it; it has this long. */
const DRIVES = "/media/neo";

/** Why a data disk cannot be opened now, in a few words; null while it can. */
const DISK_REASONS: Record<DataDiskState, string | null> = {
	ready: null,
	"read-only": null,
	missing: "Not connected",
	failed: "Could not be connected",
	wrong: "Another disk is in its place",
	errors: "Has errors, and neod cannot read it",
	stopped: "Not in use now",
	preparing: "Being set up",
	"not-finished": "Not set up to the end",
	"not-set-up": "Not set up in this system",
	unreadable: "Not set up in this system",
};

/** Mounted, or not yet and will be on first use: the share can be opened. */
const reachable = ({ state, onDemand }: NasMount["status"]): boolean =>
	state === "mounted" || (state === "unmounted" && onDemand === true);

const within = (folder: string, path: string): boolean =>
	path === folder || path.startsWith(folder === "/" ? "/" : `${folder}/`);

/** Every configured share: where Files shows it, and why nothing of it is to be asked (null: it can be opened). */
export const shareStates = (
	shares: NasMount[],
): { path: string; reason: string | null }[] =>
	shares.map(({ spec, status }) => ({
		path: `${MOUNT_ROOT}/${spec.name}`,
		reason: reachable(status)
			? null
			: REASONS[status.state as Exclude<NfsMountState, "mounted">],
	}));

/**
 * The folders of the shares that must not be touched: a call into one could hang. A disconnected share (and one without a
 * unit) is an empty local folder, which answers.
 */
export const silentFolders = (shares: NasMount[]): string[] =>
	shares
		.filter(({ status }) => HANGS.includes(status.state))
		.map(({ spec }) => `${MOUNT_ROOT}/${spec.name}`);

/** Where the apps keep their folders, and neod's share: what `folderKind` needs beside the home folder. */
export function areasOf(
	layout: StorageLayout,
	stacksPath: string | undefined,
	shares: NasMount[] | null,
): { areas: FileAreas; neo: string | null; dockerPath: string | null } {
	const neo =
		layout.neoShare && shares?.some((s) => s.spec.name === layout.neoShare)
			? layout.neoShare
			: null;
	const docker = neo ? neoFolder(layout, "local", "docker") : null;
	const dockerPath = docker
		? `${MOUNT_ROOT}/${docker.share}/${docker.folder}`
		: null;
	return {
		areas: {
			apps: [
				...(stacksPath ? [stacksPath] : []),
				...(dockerPath ? [dockerPath] : []),
			],
			neoShare: neo ? `${MOUNT_ROOT}/${neo}` : null,
		},
		neo,
		dockerPath,
	};
}

export async function sidebarPlaces(
	/** What `home()` of the file service found: the home folder and the places it can look at. */
	base: FilesHome,
	o: {
		layout: StorageLayout;
		/** The configured NAS shares with their last known state; null where neod has no NAS storage. */
		shares: NasMount[] | null;
		/** The data disks as they are now. */
		disks?: readonly Pick<DataDiskView, "slot" | "name" | "path" | "state">[];
		favorites: FileFavorite[];
		resolve: FilesService["resolve"];
		stat: FilesService["stat"];
	},
): Promise<{ places: FilePlace[]; areas: FileAreas }> {
	const { layout, shares } = o;
	const home = base.home;
	const byName = new Map((shares ?? []).map((s) => [s.spec.name, s]));
	const mount = (name: string) => `${MOUNT_ROOT}/${name}`;
	const found = (id: string) => base.places.find((p) => p.id === id);
	const stacks = found("stacks");
	const images = found("images");
	const { areas, neo, dockerPath } = areasOf(layout, stacks?.path, shares);

	const neoUser = [
		MOUNT_ROOT,
		DRIVES,
		...base.places.filter((p) => p.as === "neo").map((p) => p.path),
	];
	const asOf = (path: string): FilePlace["as"] =>
		neoUser.some((root) => within(root, path)) ? "neo" : "login";

	/** Why a folder of a share cannot be opened, by the share's last known state: nothing is looked at. */
	const shareReason = (path: string): string | null => {
		if (shares === null) return null;
		const name = path.slice(MOUNT_ROOT.length + 1).split("/")[0] as string;
		const share = byName.get(name);
		if (!share) return NOT_FOUND;
		const { state } = share.status;
		return reachable(share.status)
			? null
			: REASONS[state as Exclude<NfsMountState, "mounted">];
	};
	const onShare = (path: string) => path.startsWith(`${MOUNT_ROOT}/`);

	// Favorites outside the shares are looked at together, in one helper call.
	const looked = o.favorites
		.map((favorite) => favorite.path)
		.filter((path) => path !== home && path !== "/" && !onShare(path));
	const walked = new Map<string, Walked>();
	if (looked.length > 0) {
		const found = await o.resolve(looked).catch(() => null);
		for (const [i, path] of looked.entries())
			if (found?.[i]) walked.set(path, found[i] as Walked);
	}
	/** A folder the login user may not look into (one of the neo user's): the helper that serves it says. */
	const statReason = async (path: string): Promise<string | null> => {
		try {
			const entry = await inTime(o.stat(path), LOOK_MS, () => null);
			if (entry === null) return NO_ANSWER;
			return entry.type === "dir" || entry.link?.kind === "dir"
				? null
				: NOT_FOUND;
		} catch (error) {
			return error instanceof FilesFailure && error.filesCode === "NOT_FOUND"
				? NOT_FOUND
				: CANNOT;
		}
	};

	const disks = (o.disks ?? []).filter(
		// one that was never set up to the end has no files to show
		({ state }) => state !== "not-finished" && state !== "preparing",
	);
	/** Whether a folder can be opened, and if not, why. */
	const reasonFor = async (path: string): Promise<string | null> => {
		if (path === home || path === "/") return null;
		const disk = o.disks?.find((d) => within(d.path, path));
		if (disk && DISK_REASONS[disk.state] !== null)
			return DISK_REASONS[disk.state];
		if (onShare(path)) return shareReason(path);
		const found = walked.get(path);
		if (!found) return CANNOT;
		switch (found.type) {
			case "dir":
				return null;
			case "avoided":
				return shareReason(found.real) ?? NO_ANSWER;
			case "silent":
				return NO_ANSWER;
			case "denied":
				return asOf(path) === "neo" ? statReason(path) : CANNOT;
			default:
				return NOT_FOUND;
		}
	};

	const place = (
		id: string,
		group: FilePlace["group"],
		label: string,
		path: string,
		reason: string | null,
		detach: FilePlace["detach"] = null,
	): FilePlace => ({
		id,
		group,
		kind: folderKind(path, home, areas),
		label,
		path,
		available: reason === null,
		reason,
		as: asOf(path),
		detach,
	});

	const places: FilePlace[] = [];
	// one after the other: a fallback `stat` shares the file service's few quick-call slots with the rest of the panel
	for (const [i, { path, label }] of o.favorites.entries())
		places.push(
			place(
				path === home ? "home" : `fav:${i}`,
				"favorites",
				label,
				path,
				await reasonFor(path),
			),
		);

	for (const { slot, name, path, state } of disks)
		places.push(
			place(`disk:${slot}`, "disks", name, path, DISK_REASONS[state]),
		);

	const location = async (id: string, name: string, label: string) => {
		const status = byName.get(name as never)?.status;
		places.push(
			place(id, "locations", label, mount(name), await reasonFor(mount(name)), {
				kind: "share",
				name,
				connected:
					status !== undefined &&
					(reachable(status) || status.state === "stalled"),
			}),
		);
	};
	const homeShare = layout.homeShare;
	if (homeShare && byName.has(homeShare))
		await location("home-share", homeShare, "Home on the NAS");
	const others = [...byName.keys()]
		.filter((name) => name !== homeShare && name !== neo)
		.sort((a, b) => shareLabel(layout, a).localeCompare(shareLabel(layout, b)));
	for (const name of others)
		await location(`share:${name}`, name, shareLabel(layout, name));
	// without NAS storage the mount folder is one plain place, as before
	const all = shares === null ? found("shares") : undefined;
	if (all) places.push(all);
	places.push(...base.places.filter((p) => p.detach?.kind === "drive"));

	if (stacks) places.push({ ...stacks, group: "apps" });
	if (neo && dockerPath)
		places.push(
			place(
				"neo-docker",
				"apps",
				`${shareLabel(layout, neo)}/docker`,
				dockerPath,
				await reasonFor(dockerPath),
			),
		);

	const host = found("host");
	if (host) places.push({ ...host, label: "This server (/)" });
	if (images) places.push({ ...images, label: "Machine images" });
	if (neo)
		places.push(
			place(
				"neo-share",
				"system",
				"neod's share",
				mount(neo),
				await reasonFor(mount(neo)),
			),
		);
	return { places, areas };
}
