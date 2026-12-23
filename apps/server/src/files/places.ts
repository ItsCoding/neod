import {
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

// The places of the Files sidebar for this server's own files: Favorites, Locations (NAS shares and USB drives), Apps and
// System, in the order they are shown. A place on a NAS share is judged by the share's last known state alone: nothing is
// looked at over the network, so a share that hangs delays nobody.

const REASONS: Record<Exclude<NfsMountState, "mounted">, string> = {
	unmounted: "Disconnected",
	stalled: "The NAS does not answer",
	failed: "The share could not be mounted",
	missing: "The mount unit is gone",
};
const NOT_FOUND = "Folder not found";
const DRIVES = "/media/neo";

/** Mounted, or not yet and will be on first use: the share can be opened. */
const reachable = ({ state, onDemand }: NasMount["status"]): boolean =>
	state === "mounted" || (state === "unmounted" && onDemand === true);

const within = (folder: string, path: string): boolean =>
	path === folder || path.startsWith(folder === "/" ? "/" : `${folder}/`);

/** The longest place that holds the path (Home beats the host). */
export function placeOf(
	path: string,
	places: readonly FilePlace[],
): FilePlace | undefined {
	let best: FilePlace | undefined;
	for (const place of places)
		if (
			within(place.path, path) &&
			(!best || place.path.length > best.path.length)
		)
			best = place;
	return best;
}

export async function sidebarPlaces(
	/** What `home()` of the file service found: the home folder and the places it can look at. */
	base: FilesHome,
	o: {
		layout: StorageLayout;
		/** The configured NAS shares with their last known state; null where neod has no NAS storage. */
		shares: NasMount[] | null;
		favorites: FileFavorite[];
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

	const neo =
		layout.neoShare && byName.has(layout.neoShare) ? layout.neoShare : null;
	const docker = neo ? neoFolder(layout, "local", "docker") : null;
	const dockerPath = docker ? `${mount(docker.share)}/${docker.folder}` : null;
	const areas: FileAreas = {
		apps: [
			...(stacks ? [stacks.path] : []),
			...(dockerPath ? [dockerPath] : []),
		],
		neoShare: neo ? mount(neo) : null,
	};

	const neoUser = [
		MOUNT_ROOT,
		DRIVES,
		...base.places.filter((p) => p.as === "neo").map((p) => p.path),
	];
	const asOf = (path: string): FilePlace["as"] =>
		neoUser.some((root) => within(root, path)) ? "neo" : "login";

	/** Whether a folder can be opened, and if not, why. */
	const reasonFor = async (path: string): Promise<string | null> => {
		if (path === home || path === "/") return null;
		if (path.startsWith(`${MOUNT_ROOT}/`)) {
			if (shares === null) return null;
			const name = path.slice(MOUNT_ROOT.length + 1).split("/")[0] as string;
			const share = byName.get(name);
			if (!share) return NOT_FOUND;
			const { state } = share.status;
			return reachable(share.status)
				? null
				: REASONS[state as Exclude<NfsMountState, "mounted">];
		}
		try {
			const entry = await o.stat(path);
			return entry.type === "dir" || entry.link?.kind === "dir"
				? null
				: NOT_FOUND;
		} catch (error) {
			return error instanceof FilesFailure && error.filesCode === "NOT_FOUND"
				? NOT_FOUND
				: "Cannot be opened";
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
	// one after the other: they share the file service's few quick-call slots with the rest of the panel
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
