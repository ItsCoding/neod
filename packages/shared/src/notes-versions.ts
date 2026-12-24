import { z } from "zod";

// How long kept versions of a page stay: the setting, and the rule that says which ones are thinned out. Pure.

/** The setting `notes.versions`. */
export const NotesVersionsSettings = z.object({
	/** While a page is edited, one version is kept every this many minutes. */
	everyMinutes: z.number().int().min(1).max(120).default(10),
	/** All versions of this long stay. */
	keepAllHours: z.number().int().min(1).max(720).default(24),
	/** Then the newest of each day, back to this many days. */
	dailyDays: z.number().int().min(0).max(365).default(30),
	/** Then the newest of each week, for this many further weeks. */
	weeklyWeeks: z.number().int().min(0).max(520).default(52),
});
export type NotesVersionsSettings = z.infer<typeof NotesVersionsSettings>;

export const NOTES_VERSIONS_DEFAULTS: NotesVersionsSettings =
	NotesVersionsSettings.parse({});

/** What the rule needs to know of one version. */
export interface VersionStamp {
	id: string;
	/** When it was kept, epoch milliseconds: what the rule goes by. */
	at: number;
	/** A version with a name (not null) is never thinned. */
	name: string | null;
	/** When its content was last changed: says how long that content had stood. */
	changedAt?: number;
	/** Why it was kept. */
	reason?: NoteVersionReason;
	/** When its name was taken away: from then it stays as long as a new one. */
	unnamedAt?: number | null;
}

export interface ThinOptions {
	settings: NotesVersionsSettings;
	/** Epoch milliseconds. */
	now: number;
	/** IANA name, such as `Europe/Berlin`: says where a day ends. An unknown one counts as UTC. */
	timeZone: string;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const STALLED = 400 * DAY;
/** Kept before something that takes text away. */
const BEFORE_A_LOSS = new Set(["deletion", "ai", "restore"]);

/**
 * The "now" that thinning goes by, so that a clock that jumped far ahead cannot wipe the versions at once: it moves on from
 * the one of the last run by at most a day (the runs are hourly), and a real clock that is earlier wins. Without a last run it
 * starts no later than a day after `oldest`, the oldest version there is. A last run left more than `STALLED` behind
 * `newest` (the clock was far in the past then) starts from `oldest` again, so that thinning does not stand still for years.
 */
export function thinningClock(
	previous: number | null,
	now: number,
	oldest?: number | null,
	newest?: number | null,
): number {
	let from =
		previous !== null && Number.isFinite(previous)
			? previous
			: (oldest ?? null);
	// Never past the oldest one, so that a `newest` from a clock far ahead moves nothing.
	if (from !== null && newest != null && newest - from > STALLED)
		from = Math.max(from, oldest ?? from);
	return from === null ? now : Math.min(now, from + DAY);
}

/** The number of the local calendar day of a time, counted from 1970-01-01. */
function localDays(timeZone: string): (at: number) => number {
	const format = (zone: string) =>
		new Intl.DateTimeFormat("en-US", {
			timeZone: zone,
			year: "numeric",
			month: "numeric",
			day: "numeric",
		});
	let formatter: Intl.DateTimeFormat;
	try {
		formatter = format(timeZone);
	} catch {
		formatter = format("UTC");
	}
	return (at) => {
		const part: Record<string, number> = {};
		for (const { type, value } of formatter.formatToParts(at))
			part[type] = Number(value);
		return (
			Date.UTC(part.year ?? 1970, (part.month ?? 1) - 1, part.day ?? 1) / DAY
		);
	};
}

/**
 * The ids of the versions of ONE page that are to be removed. All of the last `keepAllHours` stay (also one that just lost
 * its name), then for `dailyDays` the newest per local day, then for `weeklyWeeks` the newest per week (from Monday), then
 * none. Beside these newest ones stay: the state from before a day's first edit, as long as that day's newest; a state that
 * had stood for more than a day, through days and weeks; one kept before a loss, through the days. Named ones always stay.
 */
export function thinVersions(
	versions: readonly VersionStamp[],
	{ settings, now, timeZone }: ThinOptions,
): string[] {
	const rows = versions.filter(
		// A time that cannot be read is no reason to delete.
		(v) => v.name === null && Number.isFinite(new Date(v.at).getTime()),
	);
	// Newest first; of two equal times the higher id, so that the same one stays every time.
	rows.sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
	const dayOf = localDays(timeZone);
	const today = dayOf(now);
	// Day 0 was a Thursday.
	const weekOf = (day: number) => Math.floor((day + 3) / 7);
	const days = new Set<number>();
	/** The day of each week's newest one. */
	const weeks = new Map<number, number>();
	const gone: string[] = [];
	const recent = settings.keepAllHours * HOUR;
	for (const version of rows) {
		const day = dayOf(version.at);
		const week = weekOf(day);
		const newestOfDay = !days.has(day);
		const newestOfWeek = !weeks.has(week);
		days.add(day);
		if (newestOfWeek) weeks.set(week, day);
		const { changedAt } = version;
		const known = changedAt !== undefined && Number.isFinite(changedAt);
		const stood = known && version.at - changedAt > DAY;
		const beforeTheDay = known && dayOf(Math.min(changedAt, version.at)) < day;
		const age = today - day;
		const daily =
			age <= settings.dailyDays &&
			(newestOfDay ||
				stood ||
				beforeTheDay ||
				BEFORE_A_LOSS.has(version.reason ?? ""));
		const weekly =
			age > settings.dailyDays &&
			age <= settings.dailyDays + 7 * settings.weeklyWeeks &&
			(newestOfWeek || stood || (beforeTheDay && weeks.get(week) === day));
		const unnamed =
			version.unnamedAt != null && now - version.unnamedAt <= recent;
		if (!(now - version.at <= recent || unnamed || daily || weekly))
			gone.push(version.id);
	}
	return gone;
}

/** A page nested deeper than this cannot be kept as a version; the same limit as the page backup's. */
export const NOTES_VERSION_MAX_DEPTH = 128;

/** What a person is told about such a page. */
export const NOTES_TOO_DEEP =
	"This page is nested too deeply, so no version of it can be kept.";

/** Whether the content of a page is nested too deeply to be kept. */
export function isTooDeepForVersion(content: unknown): boolean {
	const stack: [unknown, number][] = [[content, 0]];
	while (stack.length > 0) {
		const [value, depth] = stack.pop() as [unknown, number];
		if (depth > NOTES_VERSION_MAX_DEPTH) return true;
		if (value !== null && typeof value === "object")
			for (const item of Object.values(value)) stack.push([item, depth + 1]);
	}
	return false;
}

/** Blocks of text: with nothing written in them there is nothing to see. */
const PLAIN = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6"]);

/**
 * Whether a page has no visible content: nothing, or only empty paragraphs and headings (a page nothing was written on is
 * a bare text outside any block). A list item, a divider, a picture or an empty table can be seen.
 */
export function isBlankPage(blocks: readonly unknown[]): boolean {
	const stack = [...blocks];
	while (stack.length > 0) {
		const node = stack.pop() as {
			type?: unknown;
			text?: unknown;
			children?: unknown;
			listStyleType?: unknown;
		};
		if (typeof node?.text === "string") {
			if (node.text.trim() !== "") return false;
		} else if (
			!PLAIN.has(node?.type as string) ||
			node.listStyleType !== undefined ||
			!Array.isArray(node.children)
		)
			return false;
		else stack.push(...node.children);
	}
	return true;
}

/** The most characters of the name the owner gives a version. */
export const NOTES_VERSION_NAME_MAX = 120;

export const NoteVersionReason = z.enum(["edit", "deletion", "restore", "ai"]);
export type NoteVersionReason = z.infer<typeof NoteVersionReason>;

const VersionId = z.string().regex(/^[a-z0-9]{12}$/);
const VersionName = z.string().trim().min(1).max(NOTES_VERSION_NAME_MAX);

/** One kept version as the list shows it (no content). */
export const NoteVersionInfo = z.object({
	id: VersionId,
	noteId: VersionId,
	/** When this content was last changed. */
	at: z.number(),
	/** The name of the device that changed it last; null when it is not known. */
	device: z.string().nullable(),
	reason: NoteVersionReason,
	name: z.string().nullable(),
	/** Bytes of the page as JSON. */
	size: z.number(),
});
export type NoteVersionInfo = z.infer<typeof NoteVersionInfo>;

export const NoteVersionContent = NoteVersionInfo.extend({
	content: z.array(z.unknown()),
});
export type NoteVersionContent = z.infer<typeof NoteVersionContent>;

export const NoteVersionIdInput = z.object({ id: VersionId });
export const NoteVersionPageInput = z.object({ noteId: VersionId });
export const NoteVersionKeepInput = z.object({
	id: VersionId,
	name: VersionName,
});
export const NoteVersionKeepNowInput = z.object({
	noteId: VersionId,
	name: VersionName,
});

/** The settings and what the versions take up. */
export const NotesVersionsState = z.object({
	settings: NotesVersionsSettings,
	/** Bytes the kept versions take in the database. */
	bytes: z.number(),
	versions: z.number(),
	pages: z.number(),
	named: z.number(),
});
export type NotesVersionsState = z.infer<typeof NotesVersionsState>;
