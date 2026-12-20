import { describe, expect, it } from "vitest";
import { zonedToUtc } from "../backups/time.js";
import { computeDue } from "./schedule.js";

const zone = "Europe/Berlin";
const local = (y: number, mo: number, d: number, h = 0, mi = 0) =>
	zonedToUtc(y, mo, d, h, mi, zone);

const every = (everyDays: number, at = "04:00", weekdays?: number[]) => ({
	everyDays,
	at,
	...(weekdays ? { weekdays } : {}),
});

describe("computeDue", () => {
	it("is due inside the open slot of a weekly schedule (2026-11-08 04:30)", () => {
		const r = computeDue({
			schedule: every(7),
			windowMinutes: 120,
			lastRunAt: local(2026, 11, 1, 4, 2),
			now: local(2026, 11, 8, 4, 30),
			zone,
		});
		expect(r.dueSlot).toBe(local(2026, 11, 8, 4, 0));
		expect(r.nextSlot).toBe(local(2026, 11, 8, 4, 0));
	});

	it("tries a missed weekly slot on the next day (2026-11-08 06:01)", () => {
		const r = computeDue({
			schedule: every(7),
			windowMinutes: 120,
			lastRunAt: local(2026, 11, 1, 4, 2),
			now: local(2026, 11, 8, 6, 1),
			zone,
		});
		expect(r.dueSlot).toBeNull();
		expect(r.nextSlot).toBe(local(2026, 11, 9, 4, 0));
	});

	it("is not due before the first slot (no run, 03:59)", () => {
		const r = computeDue({
			schedule: every(1),
			windowMinutes: 120,
			lastRunAt: null,
			now: local(2026, 11, 23, 3, 59),
			zone,
		});
		expect(r.dueSlot).toBeNull();
		expect(r.nextSlot).toBe(local(2026, 11, 23, 4, 0));
	});

	it("is due at the exact start of the slot", () => {
		const r = computeDue({
			schedule: every(1),
			windowMinutes: 120,
			lastRunAt: null,
			now: local(2026, 11, 23, 4, 0),
			zone,
		});
		expect(r.dueSlot).toBe(local(2026, 11, 23, 4, 0));
	});

	it("only counts the chosen weekdays (Sunday)", () => {
		const r = computeDue({
			schedule: every(1, "04:00", [0]),
			windowMinutes: 120,
			lastRunAt: local(2026, 11, 22, 4, 5),
			now: local(2026, 11, 24, 4, 30),
			zone,
		});
		expect(r.dueSlot).toBeNull();
		expect(r.nextSlot).toBe(local(2026, 11, 29, 4, 0));
	});

	it("applies everyDays before the weekday filter (14 days, Sunday)", () => {
		const r = computeDue({
			schedule: every(14, "04:00", [0]),
			windowMinutes: 120,
			lastRunAt: local(2026, 11, 1, 4, 3),
			now: local(2026, 11, 2, 12, 0),
			zone,
		});
		expect(r.dueSlot).toBeNull();
		expect(r.nextSlot).toBe(local(2026, 11, 15, 4, 0));
	});

	it("is not due when a run already started in the open slot", () => {
		const r = computeDue({
			schedule: every(1),
			windowMinutes: 120,
			lastRunAt: local(2026, 11, 23, 4, 1),
			now: local(2026, 11, 23, 4, 30),
			zone,
		});
		expect(r.dueSlot).toBeNull();
		expect(r.nextSlot).toBe(local(2026, 11, 24, 4, 0));
	});

	it("keeps a window of 360 minutes open across midnight (22:00, now 01:00)", () => {
		const r = computeDue({
			schedule: every(1, "22:00"),
			windowMinutes: 360,
			lastRunAt: null,
			now: local(2026, 11, 24, 1, 0),
			zone,
		});
		expect(r.dueSlot).toBe(local(2026, 11, 23, 22, 0));
	});

	it("does not run a slot twice across midnight", () => {
		const r = computeDue({
			schedule: every(1, "22:00"),
			windowMinutes: 360,
			lastRunAt: local(2026, 11, 23, 22, 5),
			now: local(2026, 11, 24, 1, 0),
			zone,
		});
		expect(r.dueSlot).toBeNull();
		expect(r.nextSlot).toBe(local(2026, 11, 24, 22, 0));
	});

	it("moves a slot in the spring-forward gap to 03:00 local (2027-03-28 02:30)", () => {
		const r = computeDue({
			schedule: every(1, "02:30"),
			windowMinutes: 120,
			lastRunAt: null,
			now: local(2027, 3, 28, 0, 30),
			zone,
		});
		expect(r.dueSlot).toBeNull();
		expect(r.nextSlot).toBe(Date.UTC(2027, 2, 28, 1, 0));
	});

	it("takes the first 02:30 when the clock falls back (2026-10-25)", () => {
		const r = computeDue({
			schedule: every(1, "02:30"),
			windowMinutes: 120,
			lastRunAt: null,
			now: Date.UTC(2026, 9, 24, 23, 0),
			zone,
		});
		expect(r.nextSlot).toBe(Date.UTC(2026, 9, 25, 0, 30));
	});

	it("treats a lastRunAt in the future as now", () => {
		const now = local(2026, 11, 23, 12, 0);
		const r = computeDue({
			schedule: every(1),
			windowMinutes: 120,
			lastRunAt: now + 5 * 86_400_000,
			now,
			zone,
		});
		expect(r.dueSlot).toBeNull();
		expect(r.nextSlot).toBe(local(2026, 11, 24, 4, 0));
	});
});
