import {
	ComposeProjectName,
	RemoteBackupPath,
	RemoteContainerName,
	RemoteVolumeName,
	VolumeMount,
} from "@neo/shared";
import { z } from "zod";

// What a server snapshot says about itself (B6): the manifest is a small file in the staged folder of the snapshot (`/dumps/
// .neo-server.json`), next to the database dumps. A restore reads it to know which server paths the snapshot holds (the snapshot
// itself only has the mirror's `/mirror/<server path>`), and which of them are volumes or the project's folder.

export const MANIFEST_FILE = ".neo-server.json";
/**
 * Where each volume of the snapshot was mounted, in a file of its own beside the manifest: a restore matches an unnamed volume
 * by it after a redeploy gave it another name. Not part of the manifest, which the release before reads strictly.
 */
export const VOLUMES_FILE = ".neo-volumes.json";
export const VolumePlaces = z.strictObject({
	v: z.literal(1),
	volumes: z.record(RemoteVolumeName, z.array(VolumeMount).max(20)),
});
export type VolumePlaces = z.infer<typeof VolumePlaces>;

/** Parses the text of that file; no place is known when it is not one of ours. */
export function parsePlaces(text: string): VolumePlaces["volumes"] {
	try {
		const parsed = VolumePlaces.safeParse(JSON.parse(text));
		return parsed.success ? parsed.data.volumes : {};
	} catch {
		return {};
	}
}

/** Where the staged folder (dumps and manifest) and the mirror are inside the restic container and in every snapshot. */
export const MIRROR_MOUNT = "/mirror";
export const STAGE_MOUNT = "/dumps";

/** The tag of a project snapshot whose manifest has no project folder: the restore sheet reads it from the list of backups. */
export const NO_PROJECT_DIR_TAG = "no-project-dir";

export const ServerManifest = z.strictObject({
	v: z.literal(1),
	kind: z.enum(["server-folders", "server-project", "server-container"]),
	project: ComposeProjectName.nullable(),
	/** The container of a `server-container` snapshot (absent in snapshots made before containers were backed up). */
	container: RemoteContainerName.nullable().optional(),
	roots: z
		.array(
			z.strictObject({
				path: RemoteBackupPath,
				what: z.enum(["folder", "project-dir", "bind", "volume"]),
				name: RemoteVolumeName.nullable(),
			}),
		)
		.max(500),
	/** The project was stopped while its files were copied. */
	stopped: z.boolean(),
});
export type ServerManifest = z.infer<typeof ServerManifest>;

/** The path of a server path inside a snapshot. */
export const snapshotPathOf = (serverPath: string): string =>
	`${MIRROR_MOUNT}${serverPath}`;

/** The server path of a path of the snapshot's mirror; null for anything else. */
export function serverPathOf(snapshotPath: string): string | null {
	if (!snapshotPath.startsWith(`${MIRROR_MOUNT}/`)) return null;
	const path = RemoteBackupPath.safeParse(
		snapshotPath.slice(MIRROR_MOUNT.length),
	);
	return path.success ? path.data : null;
}

/** The root a server path lies in (or is), when the snapshot holds it. */
export function rootOf(
	manifest: ServerManifest,
	path: string,
): ServerManifest["roots"][number] | undefined {
	return manifest.roots.find(
		(r) => path === r.path || path.startsWith(`${r.path}/`),
	);
}

/** Parses the text of a manifest; null when it is not one of ours. */
export function parseManifest(text: string): ServerManifest | null {
	try {
		const parsed = ServerManifest.safeParse(JSON.parse(text));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}
