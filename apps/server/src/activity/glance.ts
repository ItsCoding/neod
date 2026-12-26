import type {
	ActivityGlanceValues,
	ActivitySnapshot,
	HardwareLive,
} from "@neo/shared";

// The few numbers Home shows of a computer, out of the newest round there already is: nothing is read for them.

/** The processor's sensor by the names of `HardwareLive.temps`: AMD's `Tctl`, else Intel's package sensor. */
const PROCESSOR_TEMPS = ["Tctl", "coretemp Package id 0"];

/** Null before there is a round with the computer's own row. */
export function glanceValues(
	snapshot: ActivitySnapshot | null,
	hardware: HardwareLive | null,
): ActivityGlanceValues | null {
	const host = snapshot?.rows.find((r) => r.kind === "host");
	if (!snapshot || !host) return null;
	let disk: ActivityGlanceValues["disk"] = null;
	let fullest = -1;
	for (const row of snapshot.rows) {
		if (row.kind !== "disk" || row.usedBytes === null || !row.totalBytes)
			continue;
		const share = row.usedBytes / row.totalBytes;
		if (share <= fullest) continue;
		fullest = share;
		disk = {
			mount: row.key,
			usedBytes: row.usedBytes,
			totalBytes: row.totalBytes,
		};
	}
	const temp = PROCESSOR_TEMPS.map((name) =>
		hardware?.temps.find((t) => t.name === name),
	).find((t) => t !== undefined);
	return {
		at: snapshot.at,
		cpuPct: host.cpuPct,
		memUsedBytes: host.memBytes,
		memTotalBytes: host.totalBytes ?? snapshot.memTotalBytes,
		tempC: temp?.celsius ?? null,
		disk,
	};
}
