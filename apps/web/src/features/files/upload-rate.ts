import { formatBytes } from "@/lib/format";

/** How long a finished upload stays in the tray before it goes (design rule 6: the end of a job is a result, not a leftover). */
export const AUTO_CLEAR_MS = 10_000;

/** Speed and time left need a second of data to mean anything. */
const MIN_ELAPSED_MS = 1000;

export type UploadStats = {
	/** 0 to 100, whole numbers. */
	percent: number;
	/** Bytes per second since the transfer started; null while it is too early to say. */
	speed: number | null;
	/** Seconds until the end at that speed; null without a speed. */
	etaSeconds: number | null;
};

/** What a transfer in progress says about itself. */
export function uploadStats(
	loaded: number,
	total: number,
	startedAt: number | undefined,
	now: number,
): UploadStats {
	const percent =
		total <= 0 ? 0 : Math.min(100, Math.floor((loaded / total) * 100));
	const elapsed = startedAt === undefined ? 0 : now - startedAt;
	if (loaded <= 0 || elapsed < MIN_ELAPSED_MS)
		return { percent, speed: null, etaSeconds: null };
	const speed = loaded / (elapsed / 1000);
	return {
		percent,
		speed,
		etaSeconds: Math.max(0, Math.ceil((total - loaded) / speed)),
	};
}

/** "5 s", "2 min", "1 h 5 min". */
export function formatDuration(seconds: number): string {
	if (seconds < 60) return `${Math.max(1, Math.round(seconds))} s`;
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return `${minutes} min`;
	const hours = Math.floor(minutes / 60);
	const rest = minutes % 60;
	return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/** "420 kB of 2.1 MB · 20% · 1.2 MB/s · 2 s left". */
export function progressText(
	loaded: number,
	total: number,
	stats: UploadStats,
): string {
	const parts = [
		`${formatBytes(loaded)} of ${formatBytes(total)}`,
		`${stats.percent}%`,
	];
	if (stats.speed !== null) parts.push(`${formatBytes(stats.speed)}/s`);
	if (stats.etaSeconds !== null)
		parts.push(`${formatDuration(stats.etaSeconds)} left`);
	return parts.join(" · ");
}
