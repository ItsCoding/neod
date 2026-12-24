import { describe, expect, it } from "vitest";
import {
	NOTES_VERSIONS_DEFAULTS,
	NotesVersionsSettings,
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
	newestEdit: string = now,
) =>
	thinVersions(versions, {
		settings: { ...NOTES_VERSIONS_DEFAULTS, ...settings },
		now: at(now),
		timeZone,
		newestEdit: at(newestEdit),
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

	describe("after a clock that jumped", () => {
		const list = [
			v("a", "2026-06-10T09:00:00Z"),
			v("b", "2026-06-10T18:00:00Z"),
			v("c", "2026-06-15T10:00:00Z"),
			v("d", "2026-06-15T11:00:00Z"),
		];
		const newest = "2026-06-15T11:00:00Z";

		it("thins no further than a day after the newest edit, however often", () => {
			const gone = thin(list, "2040-01-01T00:00:00Z", {}, "UTC", newest);
			expect(gone).toEqual(["a", "c"]);
			const rest = list.filter((x) => !gone.includes(x.id));
			expect(thin(rest, "2041-01-01T00:00:00Z", {}, "UTC", newest)).toEqual([]);
		});

		it("goes by the clock while the newest edit is at most 400 days old", () => {
			const after = (days: number) =>
				new Date(at(newest) + days * DAY).toISOString();
			expect(thin(list, after(100), {}, "UTC", newest)).toEqual(["a", "c"]);
			expect(thin(list, after(400), {}, "UTC", newest)).toEqual([
				"a",
				"b",
				"c",
				"d",
			]);
		});

		it("takes the newest of the list when the newest edit is not known", () => {
			const gone = thinVersions(list, {
				settings: NOTES_VERSIONS_DEFAULTS,
				now: at("2040-01-01T00:00:00Z"),
				timeZone: "UTC",
			}).sort();
			expect(gone).toEqual(["a", "c"]);
		});
	});
});
