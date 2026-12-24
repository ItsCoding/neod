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
	/** The newest edit of all pages. Without it, the newest of the versions given. */
	newestEdit?: number | null;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** A newest edit older than this makes the clock suspect. */
const SUSPECT = 400 * DAY;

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
 *
 * When the newest edit of all pages is over 400 days old the clock may have jumped ahead: then the rule is applied as of one
 * day after that edit, however late it says it is, so that nothing more than that day's worth ever goes.
 */
export function thinVersions(
	versions: readonly VersionStamp[],
	{ settings, now, timeZone, newestEdit }: ThinOptions,
): string[] {
	const rows = versions.filter(
		// A time that cannot be read is no reason to delete.
		(v) => v.name === null && Number.isFinite(new Date(v.at).getTime()),
	);
	// Newest first; of two equal times the higher id, so that the same one stays every time.
	rows.sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
	const newest =
		newestEdit ?? versions.reduce((max, v) => Math.max(max, v.at || 0), 0);
	const clock = now - newest > SUSPECT ? newest + DAY : now;

	const dayOf = localDays(timeZone);
	const today = dayOf(clock);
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
			clock - version.at <= settings.keepAllHours * HOUR ||
			(age <= settings.dailyDays && newestOfDay) ||
			(age > settings.dailyDays &&
				age <= settings.dailyDays + 7 * settings.weeklyWeeks &&
				newestOfWeek);
		if (!stays) gone.push(version.id);
	}
	return gone;
}
