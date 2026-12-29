import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
	DataFsUuid,
	DataSlot,
	DOCKER_STORE_UNIT,
	dataDiskMapper,
	dataDiskUnit,
} from "@neo/shared";
import type { RunChild } from "./limits.js";
import { createUnitStore, UNIT_MARKER, type UnitStore } from "./units.js";

// The units that keep Docker's store on a data disk: one that puts it at Docker's path (install/docker/neo-docker-store.sh), and a
// drop-in for containerd, for Docker and for its socket that makes them wait for it and stops them with it. No file of a package is
// changed, so an update of Docker keeps the place.
//
// The drop-in of containerd decides: only containerd opens the store, and while it is not there nothing wants the unit. It is written
// right after the unit and removed right before it, the others come later and go earlier: with one of those alone Docker would bring
// the store in after containerd had started on the old one.

export const STORE_SCRIPT = "/usr/local/lib/neo/docker/neo-docker-store.sh";
const DROP_IN = "60-neo-docker-store.conf";
export const CONTAINERD_DROP_IN = `containerd.service.d/${DROP_IN}`;
/** Written after containerd's and removed before it. */
export const DOCKER_DROP_INS = [
	`docker.service.d/${DROP_IN}`,
	`docker.socket.d/${DROP_IN}`,
] as const;

export const createDockerStoreUnits = (opts: {
	dir: string;
	run?: RunChild;
}): UnitStore =>
	createUnitStore({
		// a stop of the store waits for a disk that writes slowly
		timeoutMs: 150_000,
		...opts,
		allow: [
			/^neo-docker-store\.service$/,
			/^(?:containerd\.service|docker\.service|docker\.socket)\.d\/60-neo-docker-store\.conf$/,
		],
	});

/** The device a data disk's own unit mounts. */
export type StoreDevice =
	{ uuid: string; volume: null } | { uuid: string; volume: string };

export const deviceOf = (slot: DataSlot, unit: StoreDevice): string =>
	unit.volume === null
		? `/dev/disk/by-uuid/${DataFsUuid.parse(unit.uuid)}`
		: `/dev/mapper/${dataDiskMapper(slot)}`;

/**
 * Ordered like the unit of the state lock's binds, after them: no default dependencies, since docker.socket waits for this unit and
 * starts before basic.target. `Wants` for the disk, not `Requires`: with it a missing disk would end this unit without a word,
 * while the script says which disk is missing. `PartOf`: when the disk or the binds are stopped, Docker is stopped first.
 */
export function renderStoreUnit(slot: DataSlot, device: string): string {
	const disk = dataDiskUnit(slot);
	return [
		UNIT_MARKER,
		"# neod: Docker's images on a data disk (change it in Disk > Drives)",
		"[Unit]",
		`Description=neod puts Docker's images on the data disk ${slot} in place`,
		"DefaultDependencies=no",
		"Requires=sysinit.target",
		`Wants=${disk}`,
		`After=sysinit.target local-fs.target ${disk} neo-state-binds.service`,
		`PartOf=${disk} neo-state-binds.service`,
		"Conflicts=shutdown.target",
		"Before=containerd.service docker.service docker.socket shutdown.target umount.target",
		"[Service]",
		"Type=oneshot",
		"RemainAfterExit=yes",
		`ExecStart=${STORE_SCRIPT} up ${slot} ${device}`,
		`ExecStop=${STORE_SCRIPT} down`,
		"TimeoutStartSec=60",
		"TimeoutStopSec=90",
		"",
	].join("\n");
}

/** `BindsTo` and `After`: not started unless the store is in place, and stopped when it goes. */
export const renderDropIn = (name: string): string =>
	[
		UNIT_MARKER,
		"# neod: Docker's images are on a data disk (change it in Disk > Drives)",
		"[Unit]",
		`BindsTo=${DOCKER_STORE_UNIT}`,
		`After=${DOCKER_STORE_UNIT}`,
		...(name === CONTAINERD_DROP_IN
			? ["[Service]", `ExecStartPre=${STORE_SCRIPT} check`]
			: []),
		"",
	].join("\n");

/** The place a unit neod wrote names; null when it does not read as one. */
export function parseStoreUnit(text: string): DataSlot | null {
	const slot = /^ExecStart=\S+ up (\S+) \/dev\/\S+$/m.exec(text)?.[1];
	const found = DataSlot.safeParse(slot);
	return found.success ? found.data : null;
}

/**
 * The data disk Docker's store is on, read from whatever is at the names: also from units somebody changed, as long as they name
 * a disk. That disk is not taken out of use.
 */
export async function readDockerStoreSlot(
	dir: string,
): Promise<DataSlot | null> {
	const read = (name: string) =>
		readFile(join(dir, name), "utf8").catch(() => "");
	if ((await read(CONTAINERD_DROP_IN)) === "") return null;
	const unit = await read(DOCKER_STORE_UNIT);
	const named = /\bup (disk[1-8])\b/.exec(unit)?.[1];
	return named ? DataSlot.parse(named) : null;
}
