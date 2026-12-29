// A day and a time of day in UTC, for the few sentences the server writes that the panel shows as they are. In the owner's
// date and time form; "Automatic" has no browser to ask here and stays ISO with the 24-hour clock.

import type { Regional } from "./desktop-prefs.js";

const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");

/** "2026-12-24", "24 Dec 2026" or "Dec 24, 2026". */
export function utcDay(ms: number, regional: Regional): string {
	const iso = new Date(ms).toISOString().slice(0, 10);
	if (regional.date !== "dmy" && regional.date !== "mdy") return iso;
	const [year, month = 1, day] = iso.split("-").map(Number);
	const name = MONTHS[month - 1];
	// British English writes "Sept", and so does the panel's day-month-year
	return regional.date === "dmy"
		? `${day} ${month === 9 ? "Sept" : name} ${year}`
		: `${name} ${day}, ${year}`;
}

const LONG = {
	en: {
		days: "Sunday Monday Tuesday Wednesday Thursday Friday Saturday",
		months:
			"January February March April May June July August September October November December",
		day: (n: number) => String(n),
	},
	de: {
		days: "Sonntag Montag Dienstag Mittwoch Donnerstag Freitag Samstag",
		months:
			"Januar Februar März April Mai Juni Juli August September Oktober November Dezember",
		day: (n: number) => `${n}.`,
	},
};

/** "Saturday, 2 January", for a page read by someone without neod, who has no settings to ask. */
export function utcLongDay(ms: number, lang: keyof typeof LONG): string {
	const at = new Date(ms);
	const words = LONG[lang];
	return `${words.days.split(" ")[at.getUTCDay()]}, ${words.day(at.getUTCDate())} ${words.months.split(" ")[at.getUTCMonth()]}`;
}

/** A time kept as "HH:MM" (a schedule): as it is, or "9:12 AM" where 12-hour is chosen. */
export function clockWords(clock: string, regional: Regional): string {
	const found = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(clock);
	if (!found || regional.time !== "12h") return clock;
	const hour = Number(found[1]);
	return `${hour % 12 || 12}:${found[2]} ${hour < 12 ? "AM" : "PM"}`;
}

/** "09:12" or "9:12 AM". */
export function utcTime(ms: number, regional: Regional): string {
	return clockWords(new Date(ms).toISOString().slice(11, 16), regional);
}
