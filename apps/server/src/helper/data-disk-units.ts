import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
	DATA_SLOTS,
	DataDiskFs,
	DataFsUuid,
	type DataSlot,
	dataDiskMapper,
	dataDiskOpenUnit,
	dataDiskUnit,
} from "@neo/shared";
import { DISK_KEYS_DIR, diskKeyPath } from "./disk-key-child.js";
import type { RunChild } from "./limits.js";
import { createUnitStore, UNIT_MARKER, type UnitStore } from "./units.js";

// The units of data disks: one mount unit per slot and, per disk, a drop-in that gives a missing disk ten seconds of a boot.
// An encrypted disk has a second unit, which opens it before the mount, and a drop-in for the opened volume. That unit is
// written per slot like the mount unit, not a template of the installer: the id of the volume then stands in the unit, the
// marker says it is neod's, and it goes with the mount unit when the disk does.
// They hold slots and ids, no names and no key, so they are on the readable root also with the state lock.

const MOUNT_UNIT = /^srv-disks-disk[1-8]\.mount$/;
const OPEN_UNIT = /^neo-data-disk-open@disk[1-8]\.service$/;
const VOLUME_DROP_IN =
	/^dev-mapper-neo\\x2ddisk[1-8]\.device\.d\/50-neo-timeout\.conf$/;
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
		allow: [MOUNT_UNIT, OPEN_UNIT, TIMEOUT_DROP_IN, VOLUME_DROP_IN],
	});

export const CRYPTSETUP = "/usr/sbin/cryptsetup";

/** Opens the volume on `device` under the slot's fixed name. The key is named by its path. Discards as on the system disk. */
export const openArgs = (slot: DataSlot, device: string): string[] => [
	"open",
	"--batch-mode",
	"--type",
	"luks2",
	"--allow-discards",
	"--key-slot",
	"0",
	"--key-file",
	diskKeyPath(slot),
	"--",
	device,
	dataDiskMapper(slot),
];

/** The device unit systemd makes for `/dev/disk/by-uuid/<uuid>` (a `-` in a path is written `\x2d`). */
export const deviceUnit = (uuid: string): string =>
	`dev-disk-by\\x2duuid-${uuid.replaceAll("-", "\\x2d")}.device`;

export const dropInName = (uuid: string): string =>
	`${deviceUnit(uuid)}.d/50-neo-timeout.conf`;

export const DROP_IN_TEXT = `${UNIT_MARKER}\n[Unit]\nJobRunningTimeoutSec=10s\n`;

/**
 * The same for the opened volume of an encrypted disk. Its ten seconds begin when the opening has ended, so a disk that takes
 * long to open is not given up; when the opening fails, the wait for the volume ends with it.
 */
export const volumeDropInName = (slot: DataSlot): string =>
	`dev-mapper-${dataDiskMapper(slot).replaceAll("-", "\\x2d")}.device.d/50-neo-timeout.conf`;
export const volumeDropInText = (slot: DataSlot): string =>
	[
		UNIT_MARKER,
		"[Unit]",
		`Requires=${dataDiskOpenUnit(slot)}`,
		`After=${dataDiskOpenUnit(slot)}`,
		"JobRunningTimeoutSec=10s",
		"",
	].join("\n");

export interface DataUnit {
	/** The file system id. */
	uuid: string;
	/** The id of the encrypted volume the file system is in; null for a disk that is not encrypted. */
	volume: string | null;
	fsType: DataDiskFs;
	removable: boolean;
}

/** The id the disk's partition shows whether it is open or not: the volume's when it is encrypted. */
export const shownId = (unit: Pick<DataUnit, "uuid" | "volume">): string =>
	unit.volume ?? unit.uuid;

/**
 * `WantedBy`, never `RequiredBy`: a disk that is not there or does not mount must not stop a start of the host. A removable disk
 * is also wanted by its device, so plugging it in mounts it again. Options: nothing on a data disk runs with another user's
 * rights and no device file on it works.
 *
 * The start of the host waits a minute at most for a disk that is there and answers badly (`JobRunningTimeoutSec`). That ends the
 * wait, not the mount: one that finishes a long journal goes on and is there later, and so does an unmount that writes a lot.
 *
 * An encrypted disk is mounted by the name of its opened volume, not by the file system id. A stick that only carries the id is
 * kept out by that. A full copy of the disk is not: it has the same header, so the same key opens it, and at a start either can be
 * found by the id. Two disks with one id are refused when a disk is connected, started or set up again, not while the host starts.
 * The ids stand in the unit as notes.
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
		...(unit.volume === null
			? []
			: [
					`# file system ${DataFsUuid.parse(unit.uuid)}`,
					`# encrypted volume ${DataFsUuid.parse(unit.volume)}`,
				]),
		"[Unit]",
		`Description=neod data disk ${slot}`,
		"JobRunningTimeoutSec=60s",
		...(unit.volume === null
			? []
			: [
					`Requires=${dataDiskOpenUnit(slot)}`,
					`After=${dataDiskOpenUnit(slot)}`,
				]),
		"[Mount]",
		unit.volume === null
			? `What=/dev/disk/by-uuid/${DataFsUuid.parse(unit.uuid)}`
			: `What=/dev/mapper/${dataDiskMapper(slot)}`,
		`Where=${root}/${slot}`,
		`Type=${DataDiskFs.parse(unit.fsType)}`,
		`Options=${options.join(",")}`,
		"TimeoutSec=120",
		"[Install]",
		"WantedBy=local-fs.target",
		...(unit.removable ? [`WantedBy=${deviceUnit(shownId(unit))}`] : []),
		"",
	].join("\n");
}

/**
 * Opens the volume of a slot with this system's key. It belongs to the disk (`BindsTo`): when that goes, the mount, which needs
 * this unit, is taken off and the volume closed. No default dependencies: they would put it after the mounts it comes before.
 * Nothing wants it but the mount unit, so a disk that is missing or does not open costs that mount and nothing else. The key
 * needs no stretching, so a disk that is not open after half a minute answers badly: the start of the host does not wait longer.
 */
export function renderOpenUnit(slot: DataSlot, volume: string): string {
	const id = DataFsUuid.parse(volume);
	const name = dataDiskMapper(slot);
	return [
		UNIT_MARKER,
		"# neod data disk (change it in Disk > Drives)",
		"[Unit]",
		`Description=neod opens the encrypted data disk ${slot}`,
		"DefaultDependencies=no",
		"IgnoreOnIsolate=yes",
		`BindsTo=${deviceUnit(id)}`,
		`After=${deviceUnit(id)}`,
		`RequiresMountsFor=${DISK_KEYS_DIR}`,
		"Conflicts=umount.target",
		"Before=umount.target",
		"[Service]",
		"Type=oneshot",
		"RemainAfterExit=yes",
		`ExecStart=${CRYPTSETUP} ${openArgs(slot, `/dev/disk/by-uuid/${id}`).join(" ")}`,
		`ExecStop=${CRYPTSETUP} close -- ${name}`,
		"TimeoutStartSec=30",
		"TimeoutStopSec=10",
		"",
	].join("\n");
}

/** What a unit neod wrote says; null when it does not read as one of these. */
export function parseDataUnit(text: string): DataUnit | null {
	const encrypted = /^What=\/dev\/mapper\/neo-disk[1-8]$/m.test(text);
	const uuid = (
		encrypted ? /^# file system (.+)$/m : /^What=\/dev\/disk\/by-uuid\/(.+)$/m
	).exec(text)?.[1];
	const volume = encrypted
		? /^# encrypted volume (.+)$/m.exec(text)?.[1]
		: null;
	if (volume !== null && !DataFsUuid.safeParse(volume).success) return null;
	const fsType = DataDiskFs.safeParse(/^Type=(.+)$/m.exec(text)?.[1]);
	if (!DataFsUuid.safeParse(uuid).success || !fsType.success) return null;
	return {
		uuid: uuid as string,
		volume: volume as string | null,
		fsType: fsType.data,
		removable: /^WantedBy=dev-disk-by/m.test(text),
	};
}

/**
 * The ids the data disks of this host are known by: the file system's, and for an encrypted disk also the volume's, which is
 * what its partition shows while it is closed. Read from whatever is at the units' names, also a unit that
 * was changed by hand: its disk stays locked. A masked unit (a link to /dev/null) reads as empty.
 */
export async function readDataDiskUuids(
	dir: string,
): Promise<ReadonlySet<string>> {
	const out = new Set<string>();
	for (const slot of DATA_SLOTS) {
		const read = (name: string) =>
			readFile(join(dir, name), "utf8").catch(() => "");
		const mount = await read(dataDiskUnit(slot));
		const opens = await read(dataDiskOpenUnit(slot));
		for (const [text, pattern] of [
			[mount, /^What=(?:\/dev\/disk\/by-uuid\/|UUID=)(\S+)\s*$/m],
			[mount, /^# file system (\S+)\s*$/m],
			[mount, /^# encrypted volume (\S+)\s*$/m],
			[opens, /^ExecStart=.*\/dev\/disk\/by-uuid\/(\S+)/m],
		] as const) {
			const id = pattern.exec(text)?.[1];
			if (DataFsUuid.safeParse(id).success) out.add(id as string);
		}
	}
	return out;
}
