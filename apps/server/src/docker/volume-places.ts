import { posix } from "node:path";
import {
	type ContainerRecord,
	type DockerDriver,
	MEDIA_LABEL,
	VOLUME_BROWSER_LABEL,
	type VolumeRecord,
} from "@neo/host";
import {
	ANONYMOUS_VOLUME,
	FilePath,
	type MountName,
	mountPointOf,
	stackDataAt,
	unnamedVolumeLabel,
	type VolumeOwner,
	type VolumePlace,
	VolumeRef,
	volumeGroupId,
} from "@neo/shared";
import {
	JOB_LABEL,
	MKDIR_LABEL,
	RESTIC_LABELS,
} from "../backups/docker/restic.js";
import { DB_IMAGE } from "../backups/docker/service.js";
import { engineOfImage } from "../backups/dumps/detect.js";
import { ICLOUD_LABEL } from "../backups/icloud/jobs.js";
import { TAKEOUT_LABEL } from "../backups/takeout/jobs.js";

// What Files shows of the Docker volumes, from what Docker reports about the volumes and containers of this server.

/** A configured NAS share: what a volume of it mounts, and why nothing of it is to be asked now (null: it can be opened). */
export interface VolumeShare {
	name: string;
	export: string;
	reason: string | null;
}

export interface VolumeFolder {
	/** The folder of this server the volume is; also known where it is not opened (who uses a folder asks for it). */
	folder: string | null;
	folderKind: "nas" | "host" | null;
	/** Why Files does not open the volume. */
	closed: string | null;
}

const NAS_LABEL = "dev.neo.nas";
const IN_DOCKER = " Open it in Docker › Volumes.";
const CLOSED = {
	network: `This volume is on a network share neod does not manage.${IN_DOCKER}`,
	odd: `This volume is not an ordinary folder of Docker.${IN_DOCKER}`,
	driver: `This volume belongs to another volume driver.${IN_DOCKER}`,
	// the volume browser takes no longer name, neither here nor in Docker › Volumes, and neither can it be deleted there
	name: "Its name is too long for Files to open.",
} as const;

/** Nothing to open instead, nothing in the way. */
const ORDINARY: VolumeFolder = {
	folder: null,
	folderKind: null,
	closed: null,
};

const shut = (closed: string): VolumeFolder => ({
	folder: null,
	folderKind: null,
	closed,
});

const asFolder = (path: string): string | null => {
	const clean = posix.normalize(path).replace(/(?<=.)\/+$/, "");
	return FilePath.safeParse(clean).success ? clean : null;
};

/**
 * What a volume is, by its driver options. Docker reports a volume that is a share or a folder with its `_data` folder as the
 * mount point, like any other: only the options say what is mounted there. The reader reads as root, so a volume with
 * anything mounted is never read from Files: it is opened as the folder it is (where the login user's own rights count), or
 * not at all.
 */
export function volumeFolder(
	record: Pick<VolumeRecord, "driver" | "labels" | "options">,
	shares: readonly VolumeShare[],
): VolumeFolder {
	if (record.driver !== "local") return shut(CLOSED.driver);
	const { type = "", o = "", device = "" } = record.options;
	const flags = o.split(",").map((flag) => flag.trim().toLowerCase());
	const bind =
		type === "bind" || flags.includes("bind") || flags.includes("rbind");
	const label = record.labels[NAS_LABEL];
	if (label !== undefined) {
		const share = shares.find((s) => s.name === label);
		const exported = `:${share?.export.replace(/\/+$/, "")}`;
		if (
			!share ||
			bind ||
			!/^nfs4?$/.test(type) ||
			(device !== exported && !device.startsWith(`${exported}/`))
		)
			return shut(CLOSED.network);
		const parts = device
			.slice(exported.length)
			.split("/")
			.filter((part) => part !== "");
		if (parts.some((part) => part === "." || part === ".."))
			return shut(CLOSED.network);
		const folder = asFolder(
			[mountPointOf(share.name as MountName), ...parts].join("/"),
		);
		return folder
			? { folder, folderKind: "nas", closed: share.reason }
			: shut(CLOSED.network);
	}
	// a size limit and the like mount nothing: the data is in Docker's own folder
	if (type === "" && device === "") return ORDINARY;
	// an app's data neod put on a data disk: neod made that folder, and only the volume leads to it
	if (type === "none" && o === "bind" && stackDataAt(device)) return ORDINARY;
	if (bind) {
		const folder = device.startsWith("/") ? asFolder(device) : null;
		if (!folder) return shut(CLOSED.odd);
		// `..` after a link leads elsewhere than the text says: not opened by it
		return {
			folder,
			folderKind: "host",
			closed: device.split("/").includes("..") ? CLOSED.odd : null,
		};
	}
	if (/^(nfs4?|cifs|smb3?)$/.test(type)) return shut(CLOSED.network);
	return shut(CLOSED.odd);
}

/**
 * neod's own throwaway containers: they use a volume on neod's behalf and never own it. Without this, looking into an unused
 * volume would move it to a group of the reader.
 */
const HELPER_LABELS = [
	VOLUME_BROWSER_LABEL,
	...Object.keys(RESTIC_LABELS),
	JOB_LABEL,
	MKDIR_LABEL,
	MEDIA_LABEL,
	ICLOUD_LABEL,
	TAKEOUT_LABEL,
];

export const isNeodHelper = (labels: Record<string, string>): boolean =>
	HELPER_LABELS.some((label) => labels[label] !== undefined);

const isDatabase = (image: string) =>
	engineOfImage(image) !== null || DB_IMAGE.test(image);

export function volumePlaces(input: {
	volumes: readonly VolumeRecord[];
	containers: readonly ContainerRecord[];
	/** A stack of neod of this name on this server. */
	isStackHere: (project: string) => boolean;
	shares: readonly VolumeShare[];
}): VolumePlace[] {
	const containers = input.containers.filter((c) => !isNeodHelper(c.labels));
	const projects = new Set(containers.map((c) => c.project));
	const running = new Set(
		containers.filter((c) => c.state === "running").map((c) => c.project),
	);
	const owned = (name: string): VolumeOwner => ({
		kind: input.isStackHere(name) ? "stack" : "project",
		name,
	});
	/** Who mounts each volume: running ones first, then by name. */
	const mounting = new Map<
		string,
		{ c: ContainerRecord; target: string; rw: boolean }[]
	>();
	for (const c of [...containers].sort(
		(a, b) =>
			Number(b.state === "running") - Number(a.state === "running") ||
			a.name.localeCompare(b.name),
	))
		for (const m of c.mounts ?? []) {
			if (m.type !== "volume" || !m.volume) continue;
			const list = mounting.get(m.volume) ?? [];
			list.push({ c, target: m.target, rw: m.rw });
			mounting.set(m.volume, list);
		}

	const found = input.volumes.map((v) => {
		const users = mounting.get(v.name) ?? [];
		const label = v.labels["com.docker.compose.project"];
		const inProject = users.find((u) => u.c.project !== null)?.c.project;
		const owner: VolumeOwner | null =
			label && (input.isStackHere(label) || projects.has(label))
				? owned(label)
				: inProject
					? owned(inProject)
					: users[0]
						? { kind: "container", name: users[0].c.name }
						: null;
		const unnamed =
			v.labels["com.docker.volume.anonymous"] !== undefined ||
			ANONYMOUS_VOLUME.test(v.name);
		const first = users[0];
		const found = volumeFolder(v, input.shares);
		const { folder, folderKind } = found;
		// a folder is opened by its path; a volume is opened by its name
		const closed =
			found.closed ??
			(folder === null && !VolumeRef.safeParse(v.name).success
				? CLOSED.name
				: null);
		const usedBy = users.map((u) => ({
			container: u.c.name,
			target: u.target,
			running: u.c.state === "running",
			database: u.c.state === "running" && u.rw && isDatabase(u.c.image),
		}));
		const place: VolumePlace = {
			name: v.name,
			label: !unnamed
				? v.name
				: first
					? unnamedVolumeLabel(first.c.service ?? first.c.name, first.target)
					: "Unnamed volume",
			unnamed,
			owner,
			usedBy,
			idle: !!owner && owner.kind !== "container" && !running.has(owner.name),
			database: usedBy.some((u) => u.database),
			folder: closed ? null : folder,
			folderKind,
			closed,
			createdAt: v.createdAt,
		};
		return { place, container: first?.c.name, target: first?.target };
	});

	// two copies of one service would read the same: their containers tell them apart
	const key = ({ place }: (typeof found)[number]) =>
		`${volumeGroupId(place)}\n${place.label}`;
	const times = new Map<string, number>();
	for (const one of found) times.set(key(one), (times.get(key(one)) ?? 0) + 1);
	return found
		.map((one) =>
			one.place.unnamed && one.container && (times.get(key(one)) ?? 0) > 1
				? {
						...one.place,
						label: unnamedVolumeLabel(one.container, one.target as string),
					}
				: one.place,
		)
		.sort((a, b) => a.name.localeCompare(b.name));
}

/** What "who uses this folder?" asks about this server's volumes (storage/where.ts). */
export const folderVolumes = (
	docker: Pick<DockerDriver, "volumes">,
	shares: () => readonly Pick<VolumeShare, "name" | "export">[],
) => ({
	helper: isNeodHelper,
	list: async () => {
		// whether a share answers now changes nothing about which folder a volume of it is
		const known = shares().map((s) => ({ ...s, reason: null }));
		return (await docker.volumes()).map((v) => ({
			name: v.name,
			folder: volumeFolder(v, known).folder,
			project: v.labels["com.docker.compose.project"] ?? null,
		}));
	},
});
