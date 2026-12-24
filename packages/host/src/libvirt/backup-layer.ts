import { NeoError } from "@neo/shared";

// What every driver checks of a backup snapshot's arguments, and what can be told of a layer from the bytes of its file and from
// a machine's definition.

/** A merge that no later try will do: somebody has to change the machine first. */
export class MergeRefused extends NeoError {
	constructor(message: string) {
		super("CONFLICT", message);
	}
}

/** The id of a backup run is a job id. It names a file and goes into a snapshot name, so nothing else gets through. */
export const BACKUP_RUN_ID = /^[a-z0-9]{12}$/;
/** A drive target as libvirt names it (`vda`, `sda`, `hdb`). */
export const DRIVE_TARGET_NAME = /^[a-z]{2,4}[a-z0-9]*$/;

export function backupRunId(id: string): string {
	if (!BACKUP_RUN_ID.test(id))
		throw new NeoError("INVALID", "The backup id is not valid");
	return id;
}

export function checkBackupTargets(targets: string[]): void {
	if (targets.length === 0)
		throw new NeoError("INVALID", "A backup snapshot needs at least one disk");
	for (const target of targets)
		if (!DRIVE_TARGET_NAME.test(target))
			throw new NeoError(
				"INVALID",
				`Invalid disk name: ${target.slice(0, 40)}`,
			);
	if (new Set(targets).size !== targets.length)
		throw new NeoError("INVALID", "A disk is listed twice");
}

/** The namespace of the metadata neod puts on a machine that was off and that it starts, paused, only to merge a backup's layer. */
export const MERGE_URI = "urn:neod:backup-merge";

/** Why a machine that sits on a layer is not removed with its disks kept: the kept disk would end at the backup. */
export const keptOnLayer = (name: string): string =>
	`${name} still runs on the working layer of a backup, so its disks are not complete without it. neod merges it first: try again in a few minutes, or delete the machine together with its disks`;

/** Why the definition of a machine that sits on a layer is not removed: nothing else names the layer. */
export const retireOnLayer = (name: string): string =>
	`${name} still runs on the working layer of a backup, so its definition is not removed. neod merges it first: try again in a few minutes`;

/** Whether one of these disks of a definition is a backup's layer, or leans on one. */
export const onBackupLayer = (
	disks: { path: string; volume: string | null; backing: string[] }[],
): boolean =>
	disks.some((d) =>
		[d.path, d.volume ?? "", ...d.backing].some((file) =>
			file.includes(".neo-bk-"),
		),
	);

/** How much of a layer is read to see whether anything was written into it (the L1 table of a layer lies near its start). */
export const LAYER_HEAD_BYTES = 4 * 1024 * 1024;

const QCOW2_MAGIC = 0x514649fb;

/**
 * Whether nothing was ever written into a layer: a qcow2 image without internal snapshots whose L1 table is all zeros (every
 * cluster a guest writes, zeroes or discards gets an entry), or a file of no bytes. Anything that cannot be told is "not empty".
 */
export function isEmptyLayer(head: Buffer): boolean {
	if (head.length === 0) return true;
	if (head.length < 72 || head.readUInt32BE(0) !== QCOW2_MAGIC) return false;
	if (head.readUInt32BE(60) !== 0) return false;
	const entries = head.readUInt32BE(36);
	const table = head.readBigUInt64BE(40);
	const end = table + 8n * BigInt(entries);
	if (end > BigInt(head.length)) return false;
	for (let at = Number(table); at < Number(end); at += 8)
		if (head.readBigUInt64BE(at) !== 0n) return false;
	return true;
}

/** The run of the merge mark in a definition (`<neomerge:merge xmlns:neomerge="…" run="…"/>`), or null. */
export function mergeMarkOf(xml: string): string | null {
	const element = new RegExp(`<[^<>]*${MERGE_URI}[^<>]*>`).exec(xml)?.[0];
	return element
		? (/\brun=['"]([a-z0-9]{12})['"]/.exec(element)?.[1] ?? null)
		: null;
}
