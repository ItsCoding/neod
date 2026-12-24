import { hostname } from "node:os";
import type { DriveCounts } from "../../diskuse/contract.js";
import { type DriveHealthDeps, DriveHealthService } from "./service.js";

// The drive health put together for the app. `app.ts` calls `createDriveHealth` once; `start` and `stop` go to onReady/onClose.

/**
 * What stands in while nothing counts: no days, no own total, no change of drives. The counting of disk use (the `DriveCounts` of
 * `diskuse/contract.ts`) replaces it.
 */
export const NO_COUNTS: DriveCounts = {
	driveDays: () => [],
	ownCount: () => ({ bytes: 0, countedSince: null }),
	rate: () => ({ fullDays: 0, bytesPerDay: null }),
	onDisks: () => () => {},
};

export function createDriveHealth(
	deps: Omit<DriveHealthDeps, "counts" | "serverName"> &
		Partial<Pick<DriveHealthDeps, "counts" | "serverName">>,
): DriveHealthService {
	return new DriveHealthService({
		...deps,
		counts: deps.counts ?? NO_COUNTS,
		serverName: deps.serverName ?? hostname,
	});
}
