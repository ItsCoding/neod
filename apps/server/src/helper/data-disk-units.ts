import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
	DATA_SLOTS,
	DataDiskFs,
	DataFsUuid,
	type DataSlot,
	dataDiskUnit,
} from "@neo/shared";
import type { RunChild } from "./limits.js";
import { createUnitStore, UNIT_MARKER, type UnitStore } from "./units.js";

// The units of data disks: one mount unit per slot and, per disk, a drop-in that gives a missing disk ten seconds of a boot.
// They hold slots and file system ids, no names, so they are on the readable root also with the state lock.

const MOUNT_UNIT = /^srv-disks-disk[1-8]\.mount$/;
const TIMEOUT_DROP_IN =
	/^dev-disk-by\\x2duuid-[0-9a-f]{8}(\\x2d[0-9a-f]{4}){3}\\x2d[0-9a-f]{12}\.device\.d\/50-neo-timeout\.conf$/;

export const createDataDiskUnitStore = (opts: {
	dir: string;
	run?: RunChild;
}): UnitStore =>
	createUnitStore({
		// Longer than the unit's own `TimeoutSec`: a big disk with a long journal takes a while to mount.
		timeoutMs: 150_000,
		...opts,
		allow: [MOUNT_UNIT, TIMEOUT_DROP_IN],
	});

/** The device unit systemd makes for `/dev/disk/by-uuid/<uuid>` (a `-` in a path is written `\x2d`). */
export const deviceUnit = (uuid: string): string =>
	`dev-disk-by\\x2duuid-${uuid.replaceAll("-", "\\x2d")}.device`;

export const dropInName = (uuid: string): string =>
	`${deviceUnit(uuid)}.d/50-neo-timeout.conf`;

export const DROP_IN_TEXT = `${UNIT_MARKER}\n[Unit]\nJobRunningTimeoutSec=10s\n`;

export interface DataUnit {
	uuid: string;
	fsType: DataDiskFs;
	removable: boolean;
}

/**
 * `WantedBy`, never `RequiredBy`: a disk that is not there or does not mount must not stop a start of the host. A removable disk
 * is also wanted by its device, so plugging it in mounts it again. Options: nothing on a data disk runs with another user's
 * rights and no device file on it works.
 */
export function renderDataUnit(
	slot: DataSlot,
	unit: DataUnit,
	root: string,
): string {
	const options = [
		"noatime",
		"nosuid",
		"nodev",
		...(unit.fsType === "ext4" ? ["errors=remount-ro"] : []),
	];
	return [
		UNIT_MARKER,
		"# neod data disk (change it in Disk > Drives)",
		"[Unit]",
		`Description=neod data disk ${slot}`,
		"[Mount]",
		`What=/dev/disk/by-uuid/${DataFsUuid.parse(unit.uuid)}`,
		`Where=${root}/${slot}`,
		`Type=${DataDiskFs.parse(unit.fsType)}`,
		`Options=${options.join(",")}`,
		"TimeoutSec=120",
		"[Install]",
		"WantedBy=local-fs.target",
		...(unit.removable ? [`WantedBy=${deviceUnit(unit.uuid)}`] : []),
		"",
	].join("\n");
}

/** What a unit neod wrote says; null when it does not read as one of these. */
export function parseDataUnit(text: string): DataUnit | null {
	const uuid = /^What=\/dev\/disk\/by-uuid\/(.+)$/m.exec(text)?.[1];
	const fsType = DataDiskFs.safeParse(/^Type=(.+)$/m.exec(text)?.[1]);
	if (!DataFsUuid.safeParse(uuid).success || !fsType.success) return null;
	return {
		uuid: uuid as string,
		fsType: fsType.data,
		removable: /^WantedBy=dev-disk-by/m.test(text),
	};
}

/**
 * The file system ids the data disks of this host are mounted by. Read from whatever is at the units' names, also a unit that
 * was changed by hand: its disk stays locked. A masked unit (a link to /dev/null) reads as empty.
 */
export async function readDataDiskUuids(
	dir: string,
): Promise<ReadonlySet<string>> {
	const out = new Set<string>();
	for (const slot of DATA_SLOTS) {
		const text = await readFile(join(dir, dataDiskUnit(slot)), "utf8").catch(
			() => "",
		);
		const uuid = /^What=(?:\/dev\/disk\/by-uuid\/|UUID=)(\S+)\s*$/m.exec(
			text,
		)?.[1];
		if (DataFsUuid.safeParse(uuid).success) out.add(uuid as string);
	}
	return out;
}
