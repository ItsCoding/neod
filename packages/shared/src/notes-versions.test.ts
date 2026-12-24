import { describe, expect, it } from "vitest";
import {
	NOTES_VERSIONS_DEFAULTS,
	NotesVersionsSettings,
	thinningClock,
	thinVersions,
	type VersionStamp,
} from "./notes-versions.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const at = (iso: string) => Date.parse(iso);
const v = (
	id: string,
	iso: string,
	name: string | null = null,
): VersionStamp => ({
	id,
	at: at(iso),
	name,
});

const thin = (
	versions: VersionStamp[],
	now: string,
	settings: Partial<NotesVersionsSettings> = {},
	timeZone = "UTC",
) =>
	thinVersions(versions, {
		settings: { ...NOTES_VERSIONS_DEFAULTS, ...settings },
		now: at(now),
		timeZone,
	}).sort();

describe("NotesVersionsSettings", () => {
	it("has the defaults", () => {
		expect(NotesVersionsSettings.parse({})).toEqual({
			everyMinutes: 10,
			keepAllHours: 24,
			dailyDays: 30,
			weeklyWeeks: 52,
		});
		expect(NOTES_VERSIONS_DEFAULTS).toEqual(NotesVersionsSettings.parse({}));
	});

	it.each([
		["everyMinutes", 1, 120],
		["keepAllHours", 1, 720],
		["dailyDays", 0, 365],
		["weeklyWeeks", 0, 520],
	])("holds %s between %i and %i", (key, min, max) => {
		const ok = (value: number) =>
			NotesVersionsSettings.safeParse({ [key]: value }).success;
		expect([ok(min), ok(max), ok(min - 1), ok(max + 1), ok(min + 0.5)]).toEqual(
			[true, true, false, false, false],
		);
	});
});

describe("thinVersions", () => {
	it("takes an empty list", () => {
		expect(thin([], "2026-06-15T12:00:00Z")).toEqual([]);
	});

	it("keeps everything recent", () => {
		const list = [
			v("a", "2026-06-15T11:00:00Z"),
			v("b", "2026-06-15T11:10:00Z"),
			v("c", "2026-06-14T12:00:00Z"),
		];
		expect(thin(list, "2026-06-15T12:00:00Z")).toEqual([]);
	});

	it("keeps the newest of each day after that", () => {
		const list = [
			v("a", "2026-06-10T09:00:00Z"),
			v("b", "2026-06-10T18:00:00Z"),
			v("c", "2026-06-11T08:00:00Z"),
		];
		expect(thin(list, "2026-06-15T12:00:00Z")).toEqual(["a"]);
	});

	it("drops an older one of a day whose newest is still recent", () => {
		const list = [
			v("a", "2026-06-14T01:00:00Z"),
			v("b", "2026-06-14T23:00:00Z"),
		];
		expect(thin(list, "2026-06-15T12:00:00Z")).toEqual(["a"]);
	});

	it("keeps the newest of each week (from Monday) after the days, then nothing", () => {
		const list = [
			v("mon", "2026-03-02T10:00:00Z"),
			v("sun", "2026-03-08T10:00:00Z"),
			v("next", "2026-03-09T10:00:00Z"),
			v("old", "2024-01-01T10:00:00Z"),
		];
		expect(thin(list, "2026-06-15T12:00:00Z")).toEqual(["mon", "old"]);
	});

	it("counts the weeks after the days", () => {
		const list = [v("a", "2026-06-01T10:00:00Z")];
		const now = "2026-06-15T12:00:00Z";
		expect(thin(list, now, { dailyDays: 7, weeklyWeeks: 1 })).toEqual([]);
		expect(thin(list, now, { dailyDays: 6, weeklyWeeks: 1 })).toEqual(["a"]);
		expect(thin(list, now, { dailyDays: 14, weeklyWeeks: 0 })).toEqual([]);
		expect(thin(list, now, { dailyDays: 0, weeklyWeeks: 0 })).toEqual(["a"]);
	});

	it("always keeps named ones, which do not stand in for the others", () => {
		const list = [
			v("a", "2020-01-01T10:00:00Z", "before the move"),
			v("b", "2026-06-10T09:00:00Z"),
			v("c", "2026-06-10T18:00:00Z", ""),
		];
		expect(thin(list, "2026-06-15T12:00:00Z")).toEqual([]);
	});

	it("keeps one of two equal times, always the same one", () => {
		const list = [
			v("a", "2026-06-10T09:00:00Z"),
			v("b", "2026-06-10T09:00:00Z"),
		];
		expect(thin(list, "2026-06-15T12:00:00Z")).toEqual(["a"]);
		expect(thin([...list].reverse(), "2026-06-15T12:00:00Z")).toEqual(["a"]);
	});

	it("splits days at a month end and at the turn of the year", () => {
		const list = [
			v("jan", "2026-01-31T23:50:00Z"),
			v("feb", "2026-02-01T00:10:00Z"),
			v("y25", "2025-12-31T23:50:00Z"),
			v("y26", "2026-01-01T00:10:00Z"),
		];
		expect(thin(list, "2026-02-05T12:00:00Z", { dailyDays: 60 })).toEqual([]);
		// Saturday and Sunday here, Wednesday and Thursday there: each pair is one week.
		expect(thin(list, "2026-03-20T12:00:00Z")).toEqual(["jan", "y25"]);
	});

	it("goes by the local day", () => {
		// 23:30 and 00:30 UTC: two days in UTC, one day (5 June) in Berlin.
		const list = [
			v("a", "2026-06-04T23:30:00Z"),
			v("b", "2026-06-05T00:30:00Z"),
		];
		expect(thin(list, "2026-06-15T12:00:00Z")).toEqual([]);
		expect(thin(list, "2026-06-15T12:00:00Z", {}, "Europe/Berlin")).toEqual([
			"a",
		]);
	});

	it("follows the switch to and from summer time in Europe/Berlin", () => {
		const spring = [
			// 29 March 2026: 00:30 local (UTC+1) and 23:30 local (UTC+2), then 00:30 of the 30th.
			v("a", "2026-03-28T23:30:00Z"),
			v("b", "2026-03-29T21:30:00Z"),
			v("c", "2026-03-29T22:30:00Z"),
		];
		expect(thin(spring, "2026-04-05T12:00:00Z", {}, "Europe/Berlin")).toEqual([
			"a",
		]);
		const autumn = [
			// 25 October 2026: 00:30 local (UTC+2) and 23:30 local (UTC+1).
			v("a", "2026-10-24T22:30:00Z"),
			v("b", "2026-10-25T22:30:00Z"),
			v("c", "2026-10-25T23:30:00Z"),
		];
		expect(thin(autumn, "2026-11-05T12:00:00Z", {}, "Europe/Berlin")).toEqual([
			"a",
		]);
	});

	it("falls back to UTC for a time zone it does not know", () => {
		const list = [
			v("a", "2026-06-04T23:30:00Z"),
			v("b", "2026-06-05T00:30:00Z"),
		];
		expect(thin(list, "2026-06-15T12:00:00Z", {}, "Nowhere/Nothing")).toEqual(
			[],
		);
	});

	it("never removes a version with a time it cannot read", () => {
		const list = [{ id: "a", at: Number.NaN, name: null }];
		expect(thin(list, "2026-06-15T12:00:00Z")).toEqual([]);
	});

	it("thins nothing more when run again", () => {
		for (const zone of ["UTC", "Europe/Berlin"]) {
			let list: VersionStamp[] = Array.from({ length: 4000 }, (_, i) => ({
				id: String(i).padStart(5, "0"),
				at: at("2026-06-15T12:00:00Z") - i * 5 * HOUR - (i % 7) * 60_000,
				name: i % 97 === 0 ? "kept" : null,
			}));
			const now = "2026-06-15T12:00:00Z";
			const gone = new Set(thin(list, now, {}, zone));
			expect(gone.size).toBeGreaterThan(0);
			list = list.filter((x) => !gone.has(x.id));
			expect(thin(list, now, {}, zone)).toEqual([]);
			// A later run ends where a single late run would have.
			const later = "2027-03-01T12:00:00Z";
			const twice = list.filter(
				(x) => !thin(list, later, {}, zone).includes(x.id),
			);
			const all = Array.from({ length: 4000 }, (_, i) => ({
				id: String(i).padStart(5, "0"),
				at: at(now) - i * 5 * HOUR - (i % 7) * 60_000,
				name: i % 97 === 0 ? "kept" : null,
			}));
			const goneAtOnce = new Set(thin(all, later, {}, zone));
			expect(twice).toEqual(all.filter((x) => !goneAtOnce.has(x.id)));
		}
	});
});

describe("thinningClock", () => {
	const now = at("2026-06-15T12:00:00Z");

	it("moves on by at most a day per run, however far the clock jumped", () => {
		const jumped = at("2040-01-01T00:00:00Z");
		const first = thinningClock(now, jumped);
		expect(first).toBe(now + DAY);
		expect(thinningClock(first, jumped)).toBe(now + 2 * DAY);
	});

	it("is the real clock when that is not more than a day ahead", () => {
		expect(thinningClock(now, now + HOUR)).toBe(now + HOUR);
		expect(thinningClock(now, now + DAY)).toBe(now + DAY);
	});

	it("goes back with a real clock that is earlier: it wins", () => {
		expect(thinningClock(now + 400 * DAY, now)).toBe(now);
	});

	it("catches up after a server that was off", () => {
		let clock = now;
		const real = now + 10 * DAY + HOUR;
		for (let run = 0; run < 11; run += 1) clock = thinningClock(clock, real);
		expect(clock).toBe(real);
	});

	it("starts at the real clock, but no later than a day after the oldest version", () => {
		expect(thinningClock(null, now)).toBe(now);
		expect(thinningClock(null, now, now - HOUR)).toBe(now);
		expect(thinningClock(null, now + 9000 * DAY, now)).toBe(now + DAY);
	});

	it("takes a stored value it cannot read as none", () => {
		expect(thinningClock(Number.NaN, now)).toBe(now);
	});
});

describe("after a clock that jumped", () => {
	it("costs at most a day of thinning per run", () => {
		const list = [
			v("a", "2026-06-10T09:00:00Z"),
			v("b", "2026-06-10T18:00:00Z"),
			v("c", "2026-06-15T10:00:00Z"),
			v("d", "2026-06-15T11:00:00Z"),
		];
		const gone = thinVersions(list, {
			settings: NOTES_VERSIONS_DEFAULTS,
			now: thinningClock(
				at("2026-06-15T11:00:00Z"),
				at("2040-01-01T00:00:00Z"),
			),
			timeZone: "UTC",
		}).sort();
		expect(gone).toEqual(["a", "c"]);
	});
});

describe("what else thinning keeps", () => {
	const kept = (
		id: string,
		keptAt: string,
		more: Partial<VersionStamp> = {},
	): VersionStamp => ({ ...v(id, keptAt), ...more });

	it("keeps a state that had stood for more than a day, through the days and the weeks", () => {
		// untouched for a year, then edited at 08:00 and 08:10
		const list = [
			kept("year-old", "2026-06-15T08:00:00Z", {
				changedAt: at("2025-06-01T10:00:00Z"),
			}),
			kept("10min", "2026-06-15T08:10:00Z", {
				changedAt: at("2026-06-15T08:05:00Z"),
			}),
		];
		for (const now of ["2026-06-17T12:00:00Z", "2026-12-01T12:00:00Z"])
			expect(thin(list, now), now).toEqual([]);
		expect(thin(list, "2029-01-01T12:00:00Z")).toEqual(["10min", "year-old"]);
	});

	it("keeps the state from before a day's first edit as long as that day's newest", () => {
		const list = [
			// last changed the evening before, so it had not stood for a day
			kept("before", "2026-06-10T08:00:00Z", {
				changedAt: at("2026-06-09T20:00:00Z"),
			}),
			kept("between", "2026-06-10T08:10:00Z", {
				changedAt: at("2026-06-10T08:05:00Z"),
			}),
			kept("newest", "2026-06-10T18:00:00Z", {
				changedAt: at("2026-06-10T17:00:00Z"),
			}),
		];
		for (const now of ["2026-06-15T12:00:00Z", "2026-09-01T12:00:00Z"])
			expect(thin(list, now), now).toEqual(["between"]);
	});

	it.each(["deletion", "ai", "restore"] as const)(
		"keeps one from before a %s through the days, then treats it like the others",
		(reason) => {
			const list = [
				kept("safety", "2026-06-10T09:00:00Z", { reason }),
				kept("newest", "2026-06-10T18:00:00Z", { reason: "edit" }),
			];
			expect(thin(list, "2026-06-15T12:00:00Z")).toEqual([]);
			expect(thin(list, "2026-09-01T12:00:00Z")).toEqual(["safety"]);
		},
	);

	it("keeps one that lost its name for as long as a new one, and no other in its place", () => {
		const list = [
			kept("real", "2026-06-10T18:00:00Z"),
			kept("unnamed", "2026-06-10T09:00:00Z", {
				unnamedAt: at("2026-09-01T11:00:00Z"),
			}),
		];
		expect(thin(list, "2026-09-01T12:00:00Z")).toEqual([]);
		expect(thin(list, "2026-09-03T12:00:00Z")).toEqual(["unnamed"]);
	});

	it("on random pages keeps the state from before a day's first edit while the day's newest is there", () => {
		let seed = 7;
		const random = () => {
			seed = (seed * 48_271) % 2_147_483_647;
			return seed / 2_147_483_647;
		};
		const day = (t: number) => Math.floor(t / DAY);
		for (let page = 0; page < 40; page += 1) {
			let time = at("2026-01-01T00:00:00Z");
			let list: VersionStamp[] = [];
			const first = new Map<number, string>();
			const newest = new Map<number, string>();
			for (let i = 0; i < 300; i += 1) {
				const changedAt = time;
				time += Math.ceil(random() ** 4 * 40 * HOUR);
				const id = String(i).padStart(4, "0");
				list.push({ id, at: time, changedAt, name: null, reason: "edit" });
				if (day(changedAt) < day(time)) first.set(day(time), id);
				newest.set(day(time), id);
			}
			for (let now = time; now < time + 500 * DAY; now += 9 * DAY) {
				const gone = new Set(
					thinVersions(list, {
						settings: NOTES_VERSIONS_DEFAULTS,
						now,
						timeZone: "UTC",
					}),
				);
				list = list.filter((x) => !gone.has(x.id));
				const there = new Set(list.map((x) => x.id));
				for (const [d, id] of first)
					if (there.has(newest.get(d) as string))
						expect(there.has(id), `page ${page} day ${d}`).toBe(true);
			}
		}
	});
});

describe("a moment left far in the past by a wrong clock", () => {
	const now = at("2026-06-15T12:00:00Z");
	const stalled = at("1970-01-02T00:00:00Z");

	it("jumps forward to the oldest version, as a first run does", () => {
		expect(thinningClock(stalled, now, now - 90 * DAY, now - HOUR)).toBe(
			now - 89 * DAY,
		);
	});

	it("moves a day per run when it is not that far behind", () => {
		expect(thinningClock(now - 300 * DAY, now, now - 400 * DAY, now)).toBe(
			now - 299 * DAY,
		);
	});

	it("does not jump ahead with a version from a clock far ahead", () => {
		expect(thinningClock(now, now + 900 * DAY, now - DAY, now + 900 * DAY)).toBe(
			now + DAY,
		);
	});
});
