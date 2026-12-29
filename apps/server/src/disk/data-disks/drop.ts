import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { HelperClient } from "@neo/host";
import {
	DATA_DISK_FOLDER,
	type DataSlot,
	type DropSettings,
	dataDiskPath,
	NeoError,
} from "@neo/shared";
import type { DropDisks, DropDiskTarget } from "../../drop/files/target.js";
import type { DataDisks, DiskUser } from "./service.js";

// Drop on a data disk (`{ kind: "disk" }`): its folder `neod/drop` there, and what the data disks have to know of it.

/** Drop asks before every file operation, and an answer of the helper is good for this long. */
const GOOD_MS = 10_000;

/**
 * What neod knows of the disk Drop was put on; null when it does not know that one any more. Another disk that has its place by now is
 * not Drop's: the owner has not chosen it, nor been told whether it is encrypted.
 */
export function dropDisk(
	target: DropSettings["target"],
	disks: Pick<DataDisks, "about"> | undefined,
): ReturnType<DataDisks["about"]> {
	if (target.kind !== "disk") return null;
	const about = disks?.about(target.disk) ?? null;
	return about?.diskId === target.diskId ? about : null;
}

/** Drop's files are on a disk that is not there. Not for a disk nobody has looked at since neod started. */
export function dropAway(
	target: DropSettings["target"],
	disks: Pick<DataDisks, "about"> | undefined,
): boolean {
	if (target.kind !== "disk") return false;
	const about = dropDisk(target, disks);
	return about === null || (about.state !== "ready" && about.state !== null);
}

export function dropOnDisks(o: {
	disks: () => DataDisks | undefined;
	helper: Pick<HelperClient, "call">;
	clock: () => number;
	/** The mock host has no /srv/disks: its disks are folders below this one. */
	mockRoot?: string | undefined;
}): DropDisks {
	const asked = new Map<string, number>();
	return {
		async ready(target: DropDiskTarget) {
			const { disk: slot, diskId } = target;
			const disks = o.disks();
			if (!disks) throw new Error("the data disks are not looked at yet");
			const known = () => {
				const about = dropDisk({ kind: "disk", ...target }, disks);
				if (!about)
					throw new NeoError(
						"UNAVAILABLE",
						"neod does not know the disk Drop kept its files on any more. Choose another place in Drop's settings.",
					);
				return about;
			};
			const at = asked.get(diskId);
			const fresh =
				known().state === "ready" &&
				at !== undefined &&
				o.clock() - at < GOOD_MS;
			if (!fresh) {
				asked.delete(diskId);
				await disks.ensureMounted(slot);
				known();
				await o.helper.call("datadisk.folder", { slot, folder: "drop" });
				await disks.lookAt(slot);
				asked.set(diskId, o.clock());
			}
			const about = known();
			const mount = `${o.mockRoot ?? ""}${dataDiskPath(slot)}`;
			const folder = join(mount, DATA_DISK_FOLDER, "drop");
			if (o.mockRoot !== undefined)
				await mkdir(folder, { recursive: true, mode: 0o700 });
			return {
				name: about.name,
				mount,
				folder,
				encrypted: about.encrypted,
				since: `${slot}:${about.readyAt ?? 0}`,
			};
		},
	};
}

/** Drop as a user of a data disk: it is not taken from under Drop, and Drop lets go of one that left. */
export function dropDiskUse(o: {
	target: () => DropSettings["target"];
	disks: () => Pick<DataDisks, "about"> | undefined;
	letGo: () => Promise<void>;
}): DiskUser {
	const usedBy = async (slot: DataSlot): Promise<string[]> => {
		const target = o.target();
		return target.kind === "disk" &&
			target.disk === slot &&
			dropDisk(target, o.disks()) !== null
			? ["Drop"]
			: [];
	};
	return {
		kind: "drop",
		usedBy,
		async letGo(slot) {
			const target = o.target();
			// also when Drop has another place by now: its file process may still have the old one open
			if (target.kind !== "disk" || target.disk === slot) await o.letGo();
		},
	};
}
