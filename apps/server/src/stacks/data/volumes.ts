import { lstat } from "node:fs/promises";
import type { DockerDriver, VolumeRecord } from "@neo/host";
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

const other = (want: DataVolume) =>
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
async function folderThere(path: string): Promise<boolean | null> {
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
	o: { log?: (line: string) => void; empty?: boolean } = {},
): Promise<void> {
	if (wanted.length === 0) return;
	const all = await docker.volumes();
	for (const want of wanted) {
		const there = all.find((v) => v.name === want.name);
		if (there) {
			if (!isRight(there, want)) throw new NeoError("CONFLICT", other(want));
			continue;
		}
		if (want.path === null && !o.empty)
			throw new NeoError(
				"CONFLICT",
				`The volume ${want.name} with data of ${want.project} is gone from Docker. neod does not start the app with an empty one. Restore it in place from a backup`,
			);
		if (want.path !== null && (await folderThere(want.path)) === false)
			throw new NeoError(
				"CONFLICT",
				`The folder ${want.path} with data of ${want.project} is not on its disk. neod does not start the app without it`,
			);
		await makeVolume(docker, want);
		o.log?.(
			want.path === null
				? `made the volume ${want.name} anew`
				: `Docker did not know the volume ${want.name} any more: made it again for ${want.path}`,
		);
	}
}
