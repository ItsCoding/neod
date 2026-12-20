// What a server backup writes into its job's log (the "Show log" of a run): durations and sizes in words, text from the server made
// safe, and the log of an rsync run (its progress as one line every few seconds, the statistics as they come). The job service
// redacts every line again when it writes it (`appendLog`); nothing here is a secret, and no command line is ever logged.

const LINE_MAX = 300;

/** A server's text is data: printable ASCII only (the rest becomes `?`), and one line is cut to 300 characters. */
export const cleanRemote = (text: string): string =>
	text.replace(/[^\x20-\x7e]/g, "?").slice(0, LINE_MAX);

/** `0.4 s`, `12 s`, `3 min 5 s`, `1 h 2 min`. */
export function durationWords(ms: number): string {
	if (!(ms > 0)) return "0 s";
	if (ms < 10_000) return `${(ms / 1000).toFixed(1)} s`;
	const s = Math.round(ms / 1000);
	if (s < 60) return `${s} s`;
	if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60} s`;
	return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
}

/** `1.5 KB` (binary units, as the rest of the app shows sizes). */
export function bytesWords(bytes: number): string {
	if (!(bytes >= 1024)) return `${Math.max(0, Math.round(bytes))} B`;
	const units = ["KB", "MB", "GB", "TB"];
	let value = bytes / 1024;
	let i = 0;
	while (value >= 1024 && i < units.length - 1) {
		value /= 1024;
		i += 1;
	}
	return `${value.toFixed(1)} ${units[i]}`;
}

/** `  1,234,567  45%   12.34MB/s    0:00:12 (xfr#5, to-chk=10/100)` of `rsync --info=progress2`. */
const PROGRESS = /^\s*([0-9][0-9,.]*)\s+(\d{1,3})%\s+(\S+\/s)\s+\S+/;

export function parseRsyncProgress(
	line: string,
): { bytes: number; percent: number; speed: string } | null {
	const found = PROGRESS.exec(line);
	if (!found) return null;
	const bytes = Number((found[1] as string).replace(/[,.]/g, ""));
	const percent = Number(found[2]);
	if (!Number.isSafeInteger(bytes) || percent > 100) return null;
	return { bytes, percent, speed: found[3] as string };
}

/** How often the log gets a progress line, and how often the job's bar moves. */
export const PROGRESS_LOG_MS = 5000;
export const PROGRESS_BAR_MS = 1000;
/** The lines of rsync kept to word a failure (its complaints come before its statistics). */
export const KEEP_LINES = 1000;
/** The most lines of rsync (besides progress) one run writes to the log. */
const LOG_LINES_MAX = 1000;

/**
 * The lines of one rsync run: a progress line becomes `copied 3.8 MB (40%), 10.00MB/s` in the log at most every 5 seconds and
 * moves the bar at most every second; every other line (the statistics, a complaint) is cleaned and logged as it comes. `lines()`
 * are the cleaned lines that were not progress, for the words of a failure.
 */
export function rsyncLogger(deps: {
	clock: () => number;
	log: (line: string) => void;
	progress: (percent: number) => void;
}) {
	let loggedAt: number | null = null;
	let barAt: number | null = null;
	const kept: string[] = [];
	let logged = 0;
	return {
		onLine(raw: string): void {
			const now = deps.clock();
			const progress = parseRsyncProgress(raw);
			if (progress) {
				if (barAt === null || now - barAt >= PROGRESS_BAR_MS) {
					barAt = now;
					deps.progress(Math.min(99, progress.percent));
				}
				if (loggedAt === null || now - loggedAt >= PROGRESS_LOG_MS) {
					loggedAt = now;
					deps.log(
						`copied ${bytesWords(progress.bytes)} (${progress.percent}%), ${progress.speed}`,
					);
				}
				return;
			}
			const line = cleanRemote(raw);
			if (line.trim() === "") return;
			// the first lines are the ones that word a failure (its complaints come before the statistics)
			if (kept.length < KEEP_LINES) kept.push(line);
			// a tree full of unreadable files must not fill the log: the first lines say what is wrong
			if (logged < LOG_LINES_MAX) deps.log(line);
			else if (logged === LOG_LINES_MAX)
				deps.log("(more lines of rsync are not logged)");
			logged += 1;
		},
		lines: (): readonly string[] => kept,
	};
}
