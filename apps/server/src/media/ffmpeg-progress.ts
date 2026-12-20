// ffmpeg's `-progress pipe:1` output: `key=value` lines, a block ending with `progress=continue` (or `end`).

const KEYS = new Set([
	"frame",
	"fps",
	"bitrate",
	"total_size",
	"out_time_us",
	"out_time_ms",
	"out_time",
	"dup_frames",
	"drop_frames",
	"speed",
	"progress",
]);

export interface ProgressSnapshot {
	/** Seconds of the movie written so far. */
	outTimeSec: number;
	fps: number | null;
	/** Encoding speed as a multiple of real time. */
	speed: number | null;
	ended: boolean;
}

/** Whether a line is part of the progress block (and not a log line to keep). */
export function isProgressLine(line: string): boolean {
	const eq = line.indexOf("=");
	if (eq <= 0) return false;
	const key = line.slice(0, eq);
	return KEYS.has(key) || /^stream_\d+_\d+_q$/.test(key);
}

export class ProgressParser {
	private block: Record<string, string> = {};

	/** Feeds one line; returns a snapshot when it completes a block. */
	feed(line: string): ProgressSnapshot | null {
		if (!isProgressLine(line)) return null;
		const eq = line.indexOf("=");
		const key = line.slice(0, eq);
		this.block[key] = line.slice(eq + 1).trim();
		if (key !== "progress") return null;
		const b = this.block;
		this.block = {};
		// out_time_ms is microseconds too (an old ffmpeg bug kept in the name)
		const us = Number(b.out_time_us ?? b.out_time_ms);
		const fps = Number(b.fps);
		const speed = Number.parseFloat((b.speed ?? "").replace("x", ""));
		return {
			outTimeSec: Number.isFinite(us) && us > 0 ? us / 1_000_000 : 0,
			fps: Number.isFinite(fps) && fps > 0 ? fps : null,
			speed: Number.isFinite(speed) && speed > 0 ? speed : null,
			ended: b.progress === "end",
		};
	}
}

/** "38 min left", "2 h 5 min left", "less than a minute left"; null when the speed is unknown. */
export function timeLeftText(
	snap: ProgressSnapshot,
	durationSec: number,
): string | null {
	if (!snap.speed) return null;
	const sec = Math.max(0, durationSec - snap.outTimeSec) / snap.speed;
	const min = Math.round(sec / 60);
	if (sec < 60) return "less than a minute left";
	if (min < 120) return `${min} min left`;
	return `${Math.floor(min / 60)} h ${min % 60} min left`;
}
