import type { RawSystemFacts } from "@neo/host";
import type { ActivityRow, SystemFacts } from "@neo/shared";
import { forecastFill, type UsedPoint } from "./forecast.js";

/** SMART needs a root helper operation (`smartctl`), which this build does not have; the panel says so instead of guessing. */
export const SMART_UNAVAILABLE =
	"Disk health (SMART) needs a read-only helper operation that this version of neod does not have yet. Check it with smartctl on the host.";

/** The raw readings plus the fill forecast of each disk (`usedPoints` gives a mount's used bytes of the last 7 days). */
export function buildSystemFacts(
	raw: RawSystemFacts,
	usedPoints: (mount: string) => UsedPoint[],
): SystemFacts {
	return {
		at: raw.at,
		cpuCount: raw.cpuCount,
		load: raw.load,
		memory: raw.memory,
		swap: raw.swap,
		pressure: raw.pressure,
		uptimeSeconds: raw.uptimeSeconds,
		disks: raw.mounts.map((m) => ({
			...m,
			forecast: forecastFill(usedPoints(m.mount), m.totalBytes, raw.at),
		})),
		sensors: raw.sensors,
		failedUnits: raw.failedUnits,
		smart: { available: false, reason: SMART_UNAVAILABLE },
	};
}

/** The disks as rows of the history table (kind `disk`, key: the mount point). */
export function diskRows(raw: RawSystemFacts): ActivityRow[] {
	return raw.mounts.map((m) => ({
		kind: "disk",
		key: m.mount,
		name: m.mount,
		stack: null,
		service: null,
		cpuPct: 0,
		memBytes: 0,
		ioReadBps: 0,
		ioWriteBps: 0,
		netRxBps: 0,
		netTxBps: 0,
		usedBytes: m.usedBytes,
		totalBytes: m.totalBytes,
		pids: null,
		state: null,
	}));
}
