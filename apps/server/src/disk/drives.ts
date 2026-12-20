import type { HostDrivers } from "@neo/host";
import { DriveList, NeoError } from "@neo/shared";

// The Drives page's read of the host (Disk > Drives, docs/superpowers/specs/2026-12-15-backups-overview-disk-design.md, 5): one call
// of the root helper's read-only `disk.drives`, checked again here before the page sees it. Reads that arrive while one is running
// share its answer, so a few open windows never start more than one `lsblk` at a time.

const inFlight = new WeakMap<object, Promise<DriveList>>();

export function listDrives(helper: HostDrivers["helper"]): Promise<DriveList> {
	const running = inFlight.get(helper);
	if (running) return running;
	const read = (async (): Promise<DriveList> => {
		const answer = await helper.call("disk.drives", {});
		const parsed = DriveList.safeParse(answer);
		if (!parsed.success)
			throw new NeoError(
				"UNAVAILABLE",
				"The helper gave no readable list of drives",
			);
		return parsed.data;
	})().finally(() => inFlight.delete(helper));
	inFlight.set(helper, read);
	return read;
}
