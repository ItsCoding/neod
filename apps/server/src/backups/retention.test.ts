import { DEFAULT_RETENTION } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { selectToKeep } from "./retention.js";

const DAY = 86_400_000;
const at = (y: number, mo: number, d: number, h = 3) =>
	Date.UTC(y, mo - 1, d, h, 30);
const ids = (set: Set<string>) => [...set].sort();
const make = (times: number[]) =>
	times.map((t, i) => ({ id: `b${i}`, createdAt: t }));

describe("selectToKeep", () => {
	test("nothing in, nothing kept", () => {
		expect(selectToKeep([], DEFAULT_RETENTION, "UTC").size).toBe(0);
	});

	test("the newest backup is kept even with a policy of zero", () => {
		const list = make([at(2026, 11, 1), at(2026, 11, 2)]);
		expect(
			ids(selectToKeep(list, { daily: 0, weekly: 0, monthly: 0 }, "UTC")),
		).toEqual(["b1"]);
	});

	test("7 daily keeps the newest backup of each of the last 7 days that have one", () => {
		// 10 daily backups, Nov 1..10.
		const list = make(
			Array.from({ length: 10 }, (_, i) => at(2026, 11, 1 + i)),
		);
		const keep = selectToKeep(list, { daily: 7, weekly: 0, monthly: 0 }, "UTC");
		expect(ids(keep)).toEqual(["b3", "b4", "b5", "b6", "b7", "b8", "b9"]);
	});

	test("two backups on one day keep only the later one for the daily slot", () => {
		const list = make([
			at(2026, 11, 5, 1),
			at(2026, 11, 5, 23),
			at(2026, 11, 4),
		]);
		expect(
			ids(selectToKeep(list, { daily: 2, weekly: 0, monthly: 0 }, "UTC")),
		).toEqual(["b1", "b2"]);
	});

	test("gaps do not use up slots: the last N days that have backups", () => {
		const list = make([at(2026, 11, 1), at(2026, 10, 20), at(2026, 10, 1)]);
		expect(
			ids(selectToKeep(list, { daily: 2, weekly: 0, monthly: 0 }, "UTC")),
		).toEqual(["b0", "b1"]);
	});

	test("weekly keeps the newest of each of the last weeks (Monday to Sunday)", () => {
		// Sun 1 Nov, Mon 2 Nov, Wed 4 Nov, Sun 25 Oct, Mon 26 Oct.
		const list = make([
			at(2026, 11, 1),
			at(2026, 11, 2),
			at(2026, 11, 4),
			at(2026, 10, 25),
			at(2026, 10, 26),
		]);
		const keep = selectToKeep(list, { daily: 0, weekly: 2, monthly: 0 }, "UTC");
		// Newest overall b2 (Wed 4 Nov, week of 2 Nov); then week of 26 Oct: its newest is Sun 1 Nov = b0.
		expect(ids(keep)).toEqual(["b0", "b2"]);
	});

	test("monthly keeps the newest of each of the last months", () => {
		const list = make([
			at(2026, 11, 3),
			at(2026, 11, 20),
			at(2026, 10, 31),
			at(2026, 9, 1),
			at(2026, 8, 15),
		]);
		const keep = selectToKeep(list, { daily: 0, weekly: 0, monthly: 3 }, "UTC");
		expect(ids(keep)).toEqual(["b1", "b2", "b3"]);
	});

	test("the three kinds add up, the default policy on a hundred days keeps about 14", () => {
		const list = make(
			Array.from({ length: 100 }, (_, i) => at(2026, 1, 1) + i * DAY),
		);
		const keep = selectToKeep(list, DEFAULT_RETENTION, "UTC");
		expect(keep.size).toBeGreaterThanOrEqual(7 + 3);
		expect(keep.size).toBeLessThanOrEqual(7 + 4 + 6);
		expect(keep.has("b99")).toBe(true);
	});

	test("ties on the same instant are broken by id, so the result is stable", () => {
		const list = [
			{ id: "z", createdAt: 5 },
			{ id: "a", createdAt: 5 },
		];
		expect(
			ids(selectToKeep(list, { daily: 1, weekly: 0, monthly: 0 }, "UTC")),
		).toEqual(["a"]);
	});

	test("days follow the host zone, also across the daylight saving change", () => {
		// 23:30 UTC on 28 Oct and 00:30 UTC on 29 Oct are both 29 Oct in Tokyo and different days in New York.
		const list = make([
			Date.UTC(2026, 9, 28, 23, 30),
			Date.UTC(2026, 9, 29, 0, 30),
		]);
		expect(
			selectToKeep(list, { daily: 2, weekly: 0, monthly: 0 }, "Asia/Tokyo")
				.size,
		).toBe(1);
		expect(
			selectToKeep(
				list,
				{ daily: 2, weekly: 0, monthly: 0 },
				"America/New_York",
			).size,
		).toBe(1);
		const nyDays = make([
			Date.UTC(2026, 9, 29, 3, 30),
			Date.UTC(2026, 9, 29, 5, 30),
		]);
		expect(
			selectToKeep(
				nyDays,
				{ daily: 2, weekly: 0, monthly: 0 },
				"America/New_York",
			).size,
		).toBe(2);
		// A DST week (Europe/Berlin changes on 25 Oct 2026): one backup per day, the 7 newest days are kept.
		const week = make(
			Array.from({ length: 9 }, (_, i) => Date.UTC(2026, 9, 21 + i, 1, 30)),
		);
		expect(
			selectToKeep(week, { daily: 7, weekly: 0, monthly: 0 }, "Europe/Berlin")
				.size,
		).toBe(7);
	});
});
