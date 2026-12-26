import type {
	HISTORY_STEPS,
	HistoryShare,
	HistoryUser,
	HistoryUserNas,
	ProcessHistoryTop,
} from "@neo/shared";
import {
	formatShortDate,
	formatTime,
	formatWeekdayDate,
	zoneParts,
} from "@/lib/format";
import { appLabel, count, plural, QUIET_BYTES, sizeText } from "./texts";

/**
 * The words and the times of the History part (design 5.4). Three things are never said the same way: a program that was
 * likely, bytes nobody is named for although everything was looked at ("Not named"), and bytes nobody is named for because
 * neod could not look ("Not known"). Time that was not recorded is said, so that it does not read as quiet. All times are
 * in the host's time zone.
 */

export type HistoryRange = "1h" | "24h" | "7d";
type Step = (typeof HISTORY_STEPS)[number];

export const RANGE_OPTIONS: { value: HistoryRange; label: string }[] = [
	{ value: "1h", label: "Last hour" },
	{ value: "24h", label: "Last 24 hours" },
	{ value: "7d", label: "Last 7 days" },
];

const MINUTE_MS = 60_000;

/** Bar widths in minutes; a narrow layout takes wide bars, so that one can be tapped. */
const RANGES: Record<
	HistoryRange,
	{ minutes: number; step: Step; narrow: Step }
> = {
	"1h": { minutes: 60, step: 1, narrow: 2 },
	"24h": { minutes: 1440, step: 5, narrow: 30 },
	// two minutes short of the 7 days: the server counts them back from its "now", which is past `to`
	"7d": { minutes: 10_078, step: 20, narrow: 180 },
};

/** neod writes a minute when the next one has begun, at its first look then. */
const WRITTEN_AFTER_MS = 15_000;

export interface Span {
	from: number;
	to: number;
}

export interface HistoryWindow extends Span {
	step: Step;
}

/**
 * The range that ends with the last minute neod has written. Its bars start at round times of the host, so the span is
 * short of the range by less than a bar: the server takes no more than the 7 days it keeps, and shows nothing older.
 */
export function historyWindow(
	range: HistoryRange,
	narrow: boolean,
	now: number,
	timeZone?: string,
): HistoryWindow {
	const { minutes, ...steps } = RANGES[range];
	const step = narrow ? steps.narrow : steps.step;
	const to = Math.floor((now - WRITTEN_AFTER_MS) / MINUTE_MS) * MINUTE_MS;
	const earliest = to - minutes * MINUTE_MS;
	// ponytail: across a change of the host's clock (summer time) the bars before it are an hour off round; the labels
	// follow the real times.
	const offset = zoneParts(earliest, timeZone).offsetMs;
	const stepMs = step * MINUTE_MS;
	const from = Math.ceil((earliest + offset) / stepMs) * stepMs - offset;
	return { from, to, step };
}

/** The two ends of a span: the time, and the day too when the ends are not on the same one. */
export function spanText(span: Span, timeZone?: string): [string, string] {
	const days =
		formatShortDate(span.from, timeZone) !== formatShortDate(span.to, timeZone);
	const end = (at: number) =>
		days
			? `${formatWeekdayDate(at, timeZone)} ${formatTime(at, timeZone)}`
			: formatTime(at, timeZone);
	return [end(span.from), end(span.to)];
}

const total = (
	shares: readonly HistoryShare[],
	of: (s: HistoryShare) => number,
) => shares.reduce((n, s) => n + of(s), 0);

/** What a span or a bar says about how much of it was seen. */
type Coverage = Pick<
	ProcessHistoryTop,
	| "recordedMinutes"
	| "recordedSeconds"
	| "shareSeconds"
	| "processSeconds"
	| "partialMinutes"
>;

/** Under a minute is the slack of the looks, not something to say. */
const short = (top: Coverage, seconds: number): boolean =>
	top.recordedSeconds - seconds >= 60;

const missingMinutes = (top: Coverage, span: Span): number =>
	Math.round((span.to - span.from) / MINUTE_MS) - top.recordedMinutes;

/**
 * Every minute recorded and the share counters read in them: only then is a sentence about the NAS about the whole span.
 * Those sentences come from the counters alone, so what was not seen of the programs is left to the notes.
 */
const countersWhole = (top: Coverage, span: Span): boolean =>
	missingMinutes(top, span) <= 0 && !short(top, top.shareSeconds);

/** The counters whole, and the programs seen in all of it too. */
export const seenWhole = (top: Coverage, span: Span): boolean =>
	countersWhole(top, span) &&
	!short(top, top.processSeconds) &&
	top.partialMinutes === 0;

/**
 * The sentence for the span, the first that fits. `when` stands under it, where the sentence has no times. `keptFrom`:
 * the oldest moment neod still kept when it was asked; the chart can be older than that by then.
 */
export function headline(
	top: ProcessHistoryTop,
	span: Span,
	timeZone?: string,
	keptFrom = 0,
): { line: string; when: string | null } {
	const [x, y] = spanText(span, timeZone);
	if (top.recordedMinutes === 0)
		return {
			line:
				span.to <= keptFrom
					? "This time is older than the 7 days neod keeps."
					: "Nothing was recorded in this time.",
			when: `${x} to ${y}`,
		};
	const said = (rest: string, whole = countersWhole(top, span)) => ({
		line: `${whole ? `From ${x} to ${y}` : `In what was recorded from ${x} to ${y},`} ${rest}`,
		when: null,
	});
	// without share counters an empty sum says nothing
	if (top.shareSeconds === 0)
		return said(
			"neod could not read the share counters, so it is not known whether this server used the NAS.",
			// that it says so itself; only missing minutes are left to say
			missingMinutes(top, span) <= 0,
		);
	const read = total(top.shares, (s) => s.readBytes);
	const written = total(top.shares, (s) => s.writeBytes);
	const requests = total(top.shares, (s) => s.requests);
	if (read + written >= QUIET_BYTES)
		return said(
			`this server read ${sizeText(read)} from and wrote ${sizeText(written)} to the NAS.`,
		);
	if (requests === 0) return said("this server did not use the NAS.");
	if (requests <= total(top.shares, (s) => s.neodChecks))
		return said("only neod's own share check touched the NAS.");
	return said(
		"this server moved no data on the NAS, but listed folders or checked files there.",
	);
}

/**
 * The sentence for a second box's span, as `headline`: it has no NAS shares, so it is about who the biggest users were.
 */
export function boxHeadline(
	box: string,
	top: ProcessHistoryTop,
	span: Span,
	timeZone?: string,
	keptFrom = 0,
): { line: string; when: string | null } {
	if (top.recordedMinutes === 0) return headline(top, span, timeZone, keptFrom);
	const [x, y] = spanText(span, timeZone);
	const from =
		missingMinutes(top, span) <= 0
			? `From ${x} to ${y}`
			: `In what was recorded from ${x} to ${y},`;
	const rest =
		top.users.length > 0
			? `these were the biggest users of ${box}.`
			: top.processSeconds === 0
				? `neod could not see the programs of ${box}.`
				: `no program of ${box} moved data.`;
	return { line: `${from} ${rest}`, when: null };
}

/** What was not seen of the span; `keptFrom` as for `headline`. */
export function coverageNotes(
	top: ProcessHistoryTop,
	span: Span,
	keptFrom = 0,
): string[] {
	if (top.recordedMinutes === 0) return [];
	const notes: string[] = [];
	const minutes = Math.round((span.to - span.from) / MINUTE_MS);
	const missing = missingMinutes(top, span);
	if (missing > 0) {
		// what neod has removed was recorded once: those minutes are not counted as "not recorded"
		const older = Math.max(0, Math.ceil((keptFrom - span.from) / MINUTE_MS));
		if (older > 0)
			notes.push(
				"The start of this time is older than the 7 days neod keeps; what is said here is about the rest.",
			);
		const lost = missing - older;
		if (lost > 0)
			notes.push(
				`${count(lost)} of these ${count(minutes)} minutes ${lost === 1 ? "was" : "were"} not recorded; what is said here is about the rest.`,
			);
	}
	if (top.shareSeconds > 0 && short(top, top.shareSeconds))
		notes.push(
			"The share counters could be read in only part of the recorded time.",
		);
	if (top.processSeconds > 0 && short(top, top.processSeconds))
		notes.push(
			"neod could see the programs in only part of the recorded time.",
		);
	if (top.partialMinutes > 0)
		notes.push(
			`In ${plural(top.partialMinutes, "minute")} neod could not look at every process, so names and files can be missing.`,
		);
	return notes;
}

/** What an empty list of users means, when it does not mean that nothing ran. */
export const noUsers = (top: ProcessHistoryTop): string | null =>
	top.users.length === 0 && top.processSeconds === 0 && top.recordedSeconds > 0
		? "neod could not see the programs in this time."
		: null;

export interface Reason {
	share: string;
	/** `unnamed`: looked and nobody fits. `unknown`: could not look. */
	kind: "likely" | "unnamed" | "unknown" | "open";
	/** A program named at the start of the line; else empty. */
	program: string;
	text: string;
	/** Programs that had files open, named between `text` and `after`. */
	programs: string[];
	after: string;
}

/** From this many requests beyond neod's checks a share without data gets a line: a folder scan. */
const SCAN_REQUESTS = 1000;

const reason = (
	share: string,
	kind: Reason["kind"],
	text: string,
	over: Partial<Reason> = {},
): Reason => ({
	share,
	kind,
	program: "",
	text,
	programs: [],
	after: "",
	...over,
});

/** A share with data has lines about its bytes; one without has a line only for a folder scan. */
const movedData = (s: HistoryShare): boolean =>
	s.readBytes + s.writeBytes >= QUIET_BYTES;

/**
 * The minutes to say on a badge in the table of users. The badge is the strongest a program had in any minute, the
 * sentence names one only for a real part of a share's bytes: where the sentence does not name it, the badge says for
 * how long, so that one minute does not read as the whole time. Null: the badge as it is.
 */
export function badgeMinutes(
	shares: readonly HistoryShare[],
	user: HistoryUser,
	use: HistoryUserNas,
): number | null {
	if (use.certainty === "open") return null;
	const share = shares.find((s) => s.share === use.share);
	const likely = share && movedData(share) ? share.likely : null;
	const named =
		use.certainty === "likely" &&
		likely?.program === user.program &&
		likely.app.kind === user.app.kind &&
		likely.app.name === user.app.name &&
		likely.app.service === user.app.service;
	return named ? null : use.minutes;
}

function dataReasons(s: HistoryShare): Reason[] {
	const found: Reason[] = [];
	if (s.likely) {
		const { program, app, minutesOpen } = s.likely;
		const of = app.kind === "unknown" ? "" : ` (${appLabel(app)})`;
		found.push(
			reason(
				s.share,
				"likely",
				`${of} on ${s.share}, with its files open in ${plural(minutesOpen, "minute")}.`,
				{ program },
			),
		);
	}
	if (s.unnamedBytes >= QUIET_BYTES)
		found.push(
			reason(
				s.share,
				"unnamed",
				`${sizeText(s.unnamedBytes)} on ${s.share}: no program had a file open there that fits.`,
			),
		);
	if (s.unknownBytes >= QUIET_BYTES)
		found.push(
			reason(
				s.share,
				"unknown",
				`${sizeText(s.unknownBytes)} on ${s.share}: neod could not look at every process then, so the program is not known.`,
			),
		);
	return found;
}

function scanReasons(s: HistoryShare, whole: boolean): Reason[] {
	const asked = s.requests - s.neodChecks;
	if (asked < SCAN_REQUESTS) return [];
	const none = whole ? "No data" : "In what was recorded, no data";
	const text = `${none} on ${s.share}, but ${count(asked)} requests for folder lists and file details.`;
	const unlooked = s.unknownRequests > 0;
	const couldNot = " neod could not look at every process then, so";
	if (s.openPrograms.length > 0)
		return [
			reason(s.share, "open", text, {
				programs: s.openPrograms,
				after: ` had files open there.${unlooked ? `${couldNot} there may have been more.` : ""}`,
			}),
		];
	return [
		unlooked
			? reason(
					s.share,
					"unknown",
					`${text}${couldNot} it is not known who had files open there.`,
				)
			: reason(s.share, "unnamed", text),
	];
}

/** The lines under the sentence, in the server's order of the shares: most data first. */
export const reasons = (top: ProcessHistoryTop, span: Span): Reason[] => {
	const whole = countersWhole(top, span);
	return top.shares.flatMap((s) =>
		movedData(s) ? dataReasons(s) : scanReasons(s, whole),
	);
};

export const shareRow = (s: HistoryShare): string =>
	`${s.share}: ${sizeText(s.readBytes)} read, ${sizeText(s.writeBytes)} written, ${plural(s.requests, "request")} (of these ${plural(s.neodChecks, "neod check")})`;

/** An amount in the table of users: under 500 B, or not known, is "–". */
export const amountText = (bytes: number): string =>
	bytes < QUIET_BYTES ? "–" : sizeText(bytes);

const FILES_MAX = 5;

/** The files of one program, at most 5 over all its shares, and how many more were seen. */
export function filesSeen(user: HistoryUser): {
	files: { key: string; text: string; title?: string }[];
	more: number;
} {
	const all = user.nas.flatMap((use) =>
		use.files.map(({ path, place }) => ({
			key: `${use.share} ${place} ${path}`,
			text: `${use.share}${place === "app" ? ":" : " ›"} ${path}`,
			...(place === "app"
				? {
						title:
							"the path as the app sees it; its place inside the share is not known",
					}
				: {}),
		})),
	);
	const files = all.slice(0, FILES_MAX);
	const unlisted = user.nas.reduce((n, use) => n + use.more, 0);
	return { files, more: all.length - files.length + unlisted };
}
