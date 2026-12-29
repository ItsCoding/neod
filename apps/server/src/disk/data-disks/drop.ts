import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { HelperClient } from "@neo/host";
import {
	DATA_DISK_FOLDER,
	type DataSlot,
	type DropSettings,
	dataDiskPath,
} from "@neo/shared";
import type { DropDisks } from "../../drop/files/target.js";
import type { DataDisks, DiskUser } from "./service.js";

// Drop on a data disk (`{ kind: "disk" }`): its folder `neod/drop` there, and what the data disks have to know of it.

/** Drop asks before every file operation, and an answer of the helper is good for this long. */
const GOOD_MS = 10_000;

export function dropOnDisks(o: {
	disks: () => DataDisks | undefined;
	helper: Pick<HelperClient, "call">;
	clock: () => number;
	/** The mock host has no /srv/disks: its disks are folders below this one. */
	mockRoot?: string | undefined;
}): DropDisks {
	const asked = new Map<DataSlot, number>();
	return {
		async ready(slot) {
			const disks = o.disks();
			if (!disks) throw new Error("the data disks are not looked at yet");
			const at = asked.get(slot);
			const fresh =
				at !== undefined &&
				o.clock() - at < GOOD_MS &&
				disks.about(slot)?.state === "ready";
			if (!fresh) {
				asked.delete(slot);
				await disks.ensureMounted(slot);
				await o.helper.call("datadisk.folder", {
					slot,
					folder: "drop",
				});
				await disks.lookAt(slot);
				asked.set(slot, o.clock());
			}
			const mount = `${o.mockRoot ?? ""}${dataDiskPath(slot)}`;
			const folder = join(mount, DATA_DISK_FOLDER, "drop");
			if (o.mockRoot !== undefined)
				await mkdir(folder, { recursive: true, mode: 0o700 });
			const about = disks.about(slot);
			return {
				name: about?.name ?? slot,
				mount,
				folder,
				encrypted: about?.encrypted ?? false,
				since: `${slot}:${about?.readyAt ?? 0}`,
			};
		},
	};
}

/** Drop as a user of a data disk: it is not taken from under Drop, and Drop lets go of one that left. */
export function dropDiskUse(o: {
	target: () => DropSettings["target"];
	letGo: () => Promise<void>;
}): DiskUser {
	const usedBy = async (slot: DataSlot): Promise<string[]> => {
		const target = o.target();
		return target.kind === "disk" && target.disk === slot ? ["Drop"] : [];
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
