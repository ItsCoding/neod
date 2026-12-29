import { lstat } from "node:fs/promises";
import type { ComposeModel, DockerDriver, VolumeRecord } from "@neo/host";
import {
	dataDiskPath,
	NeoError,
	stackDataAt,
	stackDataVolumeHash,
} from "@neo/shared";
import { parseDocument } from "yaml";
import { folderVolumeKey, type PlacedData } from "./override.js";

// Docker's volumes for the data neod has placed. neod makes them itself, before Compose or Docker see their names, and looks at them
// before anything starts on them. Compose takes any volume with its labels for project and key, and one without the hash of its definition
// as it is, whatever its name (`pkg/compose/reconcile.go`); Docker makes a plain, empty volume for a name it does not know. Either way the
// app would run, and its data would be somewhere else.

export interface DataVolume {
	name: string;
	/** Its folder on the data disk; null: Docker keeps it itself. */
	path: string | null;
	project: string;
	/** What the override calls it. */
	key: string;
}

type Volumes = Pick<DockerDriver, "volumes" | "createVolume">;

const PROJECT = "com.docker.compose.project";
const KEY = "com.docker.compose.volume";
const HASH = "com.docker.compose.config-hash";

/** The name of a piece among the volumes of the override. */
export const volumeKey = (piece: Pick<PlacedData, "id" | "kind" | "key">) =>
	piece.kind === "volume" ? piece.key : folderVolumeKey(piece.id);

const optionsOf = (path: string | null): Record<string, string> =>
	path === null ? {} : { type: "none", o: "bind", device: path };

/** Docker's volume is the one that is wanted: it leads to exactly that folder, or it is one of this app's that Docker keeps itself. */
export function isRight(
	volume: VolumeRecord,
	want: Pick<DataVolume, "path" | "project">,
): boolean {
	const options = optionsOf(want.path);
	const has = Object.entries(volume.options ?? {});
	return (
		volume.driver === "local" &&
		has.length === Object.keys(options).length &&
		has.every(([k, v]) => options[k] === v) &&
		// one Docker made for a container has no label at all
		(want.path !== null || volume.labels[PROJECT] === want.project)
	);
}

const find = async (docker: Volumes, name: string) =>
	(await docker.volumes()).find((v) => v.name === name);

/**
 * Makes the volume. With the labels for project and key Compose finds it by its name before any other of that key, and `down -v` takes it.
 * Without the hash of its definition Compose never offers to make it anew, which deletes what is in it.
 */
export async function makeVolume(
	docker: Volumes,
	want: DataVolume,
): Promise<VolumeRecord> {
	await docker.createVolume({
		name: want.name,
		driver: "local",
		options: optionsOf(want.path),
		labels: { [PROJECT]: want.project, [KEY]: want.key.slice(0, 200) },
	});
	// Docker answers the same when one of that name was there and is another one
	const made = await find(docker, want.name);
	if (!made || !isRight(made, want))
		throw new NeoError("CONFLICT", other(want));
	return made;
}

export const other = (want: Pick<DataVolume, "name" | "project">) =>
	`Docker has another volume by the name ${want.name}, which is not where neod put the data of ${want.project}. Nothing was started. Look at what is in it; when you do not need it, take the app down, remove it with "docker volume rm ${want.name}" and start the app again`;

/** The volumes neod has placed, as this override names them. */
export function dataVolumesOf(override: string, project: string): DataVolume[] {
	const doc = parseDocument(override, { logLevel: "silent" });
	const all = (doc.toJS() as { volumes?: unknown } | null)?.volumes;
	if (typeof all !== "object" || all === null) return [];
	return Object.entries(all).flatMap(([key, def]): DataVolume[] => {
		const { name, driver_opts } = (def ?? {}) as {
			name?: unknown;
			driver_opts?: { device?: unknown } | null;
		};
		if (typeof name !== "string" || stackDataVolumeHash(name) === null)
			return [];
		const device = driver_opts?.device;
		return [
			{ name, path: typeof device === "string" ? device : null, project, key },
		];
	});
}

/** Whether the folder is there. Null when that cannot be told, as on a machine without data disks: Docker refuses a missing one itself. */
export async function folderThere(path: string): Promise<boolean | null> {
	const slot = stackDataAt(path)?.slot;
	const look = (at: string) =>
		lstat(at).then(
			(info) => info.isDirectory(),
			(error: NodeJS.ErrnoException) =>
				error.code === "ENOENT" ? false : null,
		);
	if (slot === undefined) return false;
	return (await look(dataDiskPath(slot))) ? look(path) : null;
}

/**
 * Before anything of an app starts: each volume neod has placed is there and is the right one. One Docker has lost is made again when its
 * folder on the disk is there. One Docker kept itself is gone with its files: it is refused, and made anew only `empty`, for a restore.
 */
export async function readyVolumes(
	docker: Volumes,
	wanted: readonly DataVolume[],
	o: {
		log?: (line: string) => void;
		empty?: boolean;
		/** Why the disk of this volume is not the one that is there now, or null (`StackDataStore.volumeNotHere`). */
		notHere?: (volume: string) => string | null;
	} = {},
): Promise<void> {
	if (wanted.length === 0) return;
	const all = await docker.volumes();
	for (const want of wanted) {
		const away = o.notHere?.(want.name);
		if (away)
			throw new NeoError(
				"UNAVAILABLE",
				`${away}. neod does not start ${want.project} without its data. Connect the right disk again. When it is broken for good, look at the old copies on the Storage tab, delete the app without its volumes and make it again`,
			);
		const there = all.find((v) => v.name === want.name);
		if (there) {
			if (!isRight(there, want)) throw new NeoError("CONFLICT", other(want));
			continue;
		}
		if (want.path === null && !o.empty)
			throw new NeoError(
				"CONFLICT",
				`The volume ${want.name} with data of ${want.project} is gone from Docker. neod does not start the app with an empty one. Restore it in place from a backup. Without a backup, delete the app and make it again`,
			);
		if (want.path !== null && (await folderThere(want.path)) === false)
			throw new NeoError(
				"CONFLICT",
				`The folder ${want.path} with data of ${want.project} is not on its disk. neod does not start the app without it. When the right disk is not to be had any more, delete the app, make it again and restore its data from a backup`,
			);
		await makeVolume(docker, want);
		o.log?.(
			want.path === null
				? `made the volume ${want.name} anew`
				: `Docker had no volume ${want.name}: made it for ${want.path}`,
		);
	}
}

const texts = (of: unknown): Record<string, string> =>
	typeof of === "object" && of !== null
		? Object.fromEntries(
				// `compose config` writes every dollar twice
				Object.entries(of).map(([k, v]) => [
					k,
					String(v ?? "").replaceAll("$$", "$"),
				]),
			)
		: {};

/** The volumes a service mounts, by their key in the file: Compose makes no others. */
export const usedVolumes = (model: {
	services: Record<string, unknown>;
}): Set<string> =>
	new Set(
		Object.values(model.services).flatMap((service) => {
			const mounts = (service as { volumes?: unknown } | null)?.volumes;
			return (Array.isArray(mounts) ? mounts : []).flatMap(
				(m: { type?: unknown; source?: unknown }) =>
					m?.type === "volume" && typeof m.source === "string"
						? [m.source]
						: [],
			);
		}),
	);

/**
 * Before `up`: the volumes of the compose file Compose would not make. A volume with its labels for project and key and no hash (a kept copy
 * neod made, or one of an older Compose) stands for the key whatever its name is, and Docker then makes a plain one with the container: with
 * no label, so in no backup, and without the driver and options of the file. neod makes the volume as the file says. All others are
 * Compose's own.
 */
export async function readyNamed(
	docker: Volumes,
	project: string,
	/** Asked only when there is such a volume. */
	merged: () => Promise<ComposeModel>,
	log: (line: string) => void,
): Promise<void> {
	const all = await docker.volumes();
	const taken = new Set(
		all.flatMap((v) =>
			v.labels[PROJECT] === project && !v.labels[HASH] && v.labels[KEY]
				? [v.labels[KEY]]
				: [],
		),
	);
	if (taken.size === 0) return;
	const model = await merged();
	const { volumes } = model;
	const used = usedVolumes(model);
	for (const [key, value] of Object.entries(volumes ?? {})) {
		const def = (value ?? {}) as {
			name?: string;
			external?: unknown;
			driver?: string;
			driver_opts?: unknown;
			labels?: unknown;
		};
		if (def.external || !used.has(key) || !taken.has(key)) continue;
		const name = def.name || `${project}_${key}`;
		if (all.some((v) => v.name === name)) continue;
		if (def.driver && def.driver !== "local")
			throw new NeoError(
				"CONFLICT",
				`Docker has an older volume of ${project} for "${key}", which Compose would take for ${name}, and neod makes no volumes of the driver ${def.driver}. Nothing was started. Give "${key}" another name in the compose file`,
			);
		await docker.createVolume({
			name,
			driver: "local",
			options: texts(def.driver_opts),
			labels: { ...texts(def.labels), [PROJECT]: project, [KEY]: key },
		});
		log(
			`made the volume ${name}: Compose would have taken another one of ${project} for it`,
		);
	}
}
