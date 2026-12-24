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
	/** Epoch milliseconds. */
	at: number;
	/** A version with a name (not null) is never thinned. */
	name: string | null;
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

/**
 * The "now" that thinning goes by, so that a clock that jumped far ahead cannot wipe the versions at once: it moves on from
 * the one of the last run by at most a day (the runs are hourly), and a real clock that is earlier wins. Without a last run it
 * starts no later than a day after `oldest`, the oldest version there is.
 */
export function thinningClock(
	previous: number | null,
	now: number,
	oldest?: number | null,
): number {
	const from =
		previous !== null && Number.isFinite(previous)
			? previous
			: (oldest ?? null);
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
 * The ids of the versions of ONE page that are to be removed: all of the last `keepAllHours` stay, then the newest per local
 * day for `dailyDays`, then the newest per week (from Monday) for `weeklyWeeks`, then none. Named ones always stay.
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
	const days = new Set<number>();
	const weeks = new Set<number>();
	const gone: string[] = [];
	for (const version of rows) {
		const day = dayOf(version.at);
		// Day 0 was a Thursday.
		const week = Math.floor((day + 3) / 7);
		const newestOfDay = !days.has(day);
		const newestOfWeek = !weeks.has(week);
		days.add(day);
		weeks.add(week);
		const age = today - day;
		const stays =
			now - version.at <= settings.keepAllHours * HOUR ||
			(age <= settings.dailyDays && newestOfDay) ||
			(age > settings.dailyDays &&
				age <= settings.dailyDays + 7 * settings.weeklyWeeks &&
				newestOfWeek);
		if (!stays) gone.push(version.id);
	}
	return gone;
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
