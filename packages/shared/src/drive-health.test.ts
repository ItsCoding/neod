import { describe, expect, test } from "vitest";
import { formatWritten } from "./bytes.js";
import {
	DriveRatingInput,
	DriveReading,
	estimateLife,
	type LifeInput,
	lifeText,
	lifeValue,
} from "./drive-health.js";

/** A healthy SSD counted for 30 days at 200 GB a day, 41.3 TB written, 71 % worn. */
const input = (over: Partial<LifeInput> = {}): LifeInput => ({
	failing: false,
	hasHealth: true,
	rotational: false,
	fullDays: 30,
	bytesPerDay: 200e9,
	wearPercent: 71,
	totalBytes: 41.3e12,
	ratingTb: null,
	...over,
});

const none = (kind: string, basis: string, ask = false) => ({
	kind,
	days: null,
	basis,
	ask,
});

describe("estimateLife", () => {
	test("a failing drive has no estimate, whatever else is known", () => {
		expect(
			estimateLife(input({ failing: true, hasHealth: false, fullDays: 0 })),
		).toEqual(none("failing", "A failing drive can stop at any time."));
	});

	test("without health data there is no estimate, also with a rating", () => {
		expect(
			estimateLife(input({ hasHealth: false, ratingTb: 300, fullDays: 0 })),
		).toEqual(
			none(
				"no-health",
				"Without health data neod cannot say how long this drive lasts.",
			),
		);
	});

	test("a hard disk does not wear out from writing", () => {
		expect(estimateLife(input({ rotational: true, fullDays: 0 }))).toEqual(
			none("hard-disk", "A hard disk does not wear out from writing."),
		);
		expect(estimateLife(input({ rotational: null })).kind).toBe("wear");
	});

	test("6 full days are not enough, 7 are", () => {
		expect(estimateLife(input({ fullDays: 6 }))).toEqual(
			none(
				"not-yet",
				"neod has counted for 6 days. It says how long a drive lasts after 7 days.",
			),
		);
		expect(estimateLife(input({ fullDays: 1 })).basis).toMatch(
			/^neod has counted for 1 day\. /,
		);
		expect(estimateLife(input({ fullDays: 0, bytesPerDay: null })).kind).toBe(
			"not-yet",
		);
		const seven = estimateLife(input({ fullDays: 7 }));
		expect(seven.kind).toBe("wear");
		expect(seven.basis).toContain("and the last 7 days (about 200 GB a day).");
	});

	test("below 50 MB a day almost nothing is written", () => {
		const idle = none(
			"idle",
			"Almost nothing was written to this drive in the last 30 days.",
		);
		expect(estimateLife(input({ bytesPerDay: 0 }))).toEqual(idle);
		expect(estimateLife(input({ bytesPerDay: 49_999_999 }))).toEqual(idle);
		const slow = estimateLife(input({ bytesPerDay: 50_000_000 }));
		expect(slow.kind).toBe("wear");
		expect(slow.basis).toContain("(under 0.1 GB a day).");
	});

	test("the wear figure and the total written give the days left", () => {
		const e = estimateLife(input());
		expect(e).toEqual({
			kind: "wear",
			days: (41.3e12 * 29) / 71 / 200e9,
			basis:
				"Based on the drive's own wear figure (71 % used after 41.3 TB) and the last 30 days (about 200 GB a day).",
			ask: false,
		});
		expect(lifeValue(e)).toBe("about 3 months");
	});

	test("a drive past its maker's wear figure is said so, without a time", () => {
		for (const wearPercent of [100, 140]) {
			const e = estimateLife(input({ wearPercent }));
			expect(e).toEqual(
				none(
					"past",
					`This drive says ${wearPercent} % of its expected life is used. It is past the maker's figure.`,
				),
			);
			expect(lifeValue(e)).toBe("No estimate");
		}
		// also before a rate is known, and without a total
		expect(
			estimateLife(
				input({ wearPercent: 100, totalBytes: null, fullDays: 0 }),
			).kind,
		).toBe("past");
		expect(estimateLife(input({ wearPercent: 100, bytesPerDay: 0 })).kind).toBe(
			"past",
		);
	});

	test("a rating that is already passed is said so, without a time", () => {
		const past = none(
			"past",
			"More was written to this drive than the maker's rating you typed in (30 TB). It is past the maker's figure.",
		);
		for (const wearPercent of [null, 1, 4])
			expect(estimateLife(input({ wearPercent, ratingTb: 30 }))).toEqual(past);
		expect(
			estimateLife(input({ wearPercent: null, ratingTb: 30, fullDays: 0 })),
		).toEqual(past);
		// a wear figure that is fine enough for a number is the drive's own word
		expect(estimateLife(input({ wearPercent: 71, ratingTb: 30 })).kind).toBe(
			"wear",
		);
	});

	test("a rating does not replace the drive's own wear figure", () => {
		expect(estimateLife(input({ ratingTb: 300 })).kind).toBe("wear");
	});

	test("at 2 % wear a result under 2 years is not shown", () => {
		// 1 TB at 2 %: 49 TB left, 245 days
		expect(estimateLife(input({ wearPercent: 2, totalBytes: 1e12 }))).toEqual(
			none("coarse", "The wear figure is still too coarse for a number.", true),
		);
		// a typed-in rating is used instead, as it was at 1 %
		for (const wearPercent of [1, 2, 4])
			expect(
				estimateLife(
					input({ wearPercent, totalBytes: 1e12, ratingTb: 300 }),
				),
			).toMatchObject({ kind: "rating", days: (300e12 - 1e12) / 200e9 });
		// 10 TB at 2 %: 490 TB left, 2450 days
		const long = estimateLife(input({ wearPercent: 2, totalBytes: 10e12 }));
		expect(long).toMatchObject({ kind: "wear", days: 2450 });
	});

	test("from 5 % wear a short result is shown", () => {
		// 1 TB at 5 %: 19 TB left, 95 days; at 4 % it is 120 days and still too coarse
		const e = estimateLife(input({ wearPercent: 5, totalBytes: 1e12 }));
		expect(e).toMatchObject({ kind: "wear", days: 95 });
		expect(estimateLife(input({ wearPercent: 4, totalBytes: 1e12 })).kind).toBe(
			"coarse",
		);
	});

	test("without a usable wear figure a typed-in rating gives the days", () => {
		for (const wearPercent of [null, 0, 1]) {
			const e = estimateLife(input({ wearPercent, ratingTb: 300 }));
			expect(e).toEqual({
				kind: "rating",
				days: (300e12 - 41.3e12) / 200e9,
				basis:
					"Based on the maker's rating you typed in (300 TB) and the last 30 days (about 200 GB a day).",
				ask: false,
			});
		}
	});

	test("wear 1 % is too little to work from and asks for the rating", () => {
		expect(estimateLife(input({ wearPercent: 1 }))).toEqual(
			none(
				"low-wear",
				"The drive still says 1 % worn, too little to work from.",
				true,
			),
		);
		// a rating would not help without the total
		expect(estimateLife(input({ wearPercent: 0, totalBytes: null })).ask).toBe(
			false,
		);
	});

	test("without a wear figure the maker's rating is asked for", () => {
		expect(estimateLife(input({ wearPercent: null }))).toEqual(
			none(
				"no-wear",
				"This drive does not say how worn it is. With the maker's rating neod can estimate.",
				true,
			),
		);
	});

	test("with neither there is nothing to say", () => {
		expect(
			estimateLife(
				input({ wearPercent: null, totalBytes: null, ratingTb: 300 }),
			),
		).toEqual(
			none(
				"nothing",
				"This drive does not say how worn it is or how much was written to it.",
			),
		);
	});

	// the sentence stands under the tiles "Wear" and "Total written": it must agree with both
	test("never says that a drive does not tell its wear next to its wear", () => {
		for (const wearPercent of [null, 0, 1, 2, 6, 99])
			for (const totalBytes of [null, 1e12])
				for (const ratingTb of [null, 300])
					for (const fullDays of [0, 30])
						for (const bytesPerDay of [null, 0, 200e9]) {
							const given = {
								wearPercent,
								totalBytes,
								ratingTb,
								fullDays,
								bytesPerDay,
							};
							const { basis } = estimateLife(input(given));
							const about = JSON.stringify(given);
							if (wearPercent !== null)
								expect(basis, about).not.toContain("does not say how worn");
							if (totalBytes !== null)
								expect(basis, about).not.toContain("how much was written");
						}
		expect(
			estimateLife(input({ wearPercent: 6, totalBytes: null })),
		).toEqual(
			none(
				"nothing",
				"This drive says 6 % worn, but not (yet) how much was written to it.",
			),
		);
	});
});

describe("lifeText", () => {
	test.each([
		[0, "about 1 week"],
		[10, "about 1 week"],
		[59, "about 8 weeks"],
		[60, "about 2 months"],
		[344, "about 11 months"],
		[345, "about 1 year"],
		[548, "about 1 ½ years"],
		[730, "about 2 years"],
		[5 * 365 - 1, "about 5 years"],
		[5 * 365, "about 5 years"],
		[7 * 365, "about 7 years"],
		[10 * 365, "about 10 years"],
		[10 * 365 + 1, "over 10 years"],
	])("%i days: %s", (days, words) => {
		expect(lifeText(days)).toBe(words);
	});

	test("the tile says Not yet only while days are still being counted", () => {
		expect(lifeValue({ kind: "not-yet", days: null })).toBe("Not yet");
		expect(lifeValue({ kind: "idle", days: null })).toBe("No estimate");
		expect(lifeValue({ kind: "rating", days: 0 })).toBe("about 1 week");
	});
});

describe("formatWritten", () => {
	test.each([
		[0, "0 GB"],
		[99_999_999, "under 0.1 GB"],
		[100_000_000, "0.1 GB"],
		[38.04e9, "38 GB"],
		[99.9e9, "99.9 GB"],
		[200.4e9, "200 GB"],
		[999.4e9, "999 GB"],
		[999.5e9, "1 TB"],
		[41.3e12, "41.3 TB"],
	])("%i bytes: %s", (bytes, words) => {
		expect(formatWritten(bytes)).toBe(words);
	});
});

describe("DriveReading", () => {
	const reading: DriveReading = {
		at: 1,
		state: "ok",
		reason: null,
		rotational: false,
		passed: true,
		wearPercent: 6,
		written: { bytes: 623_000_000_000, raw: 346_260 },
		temperatureC: 40,
		powerOnHours: 1396,
		powerCycles: 28,
		reallocated: 0,
		pending: 0,
		uncorrectable: 0,
		reportedUncorrectable: null,
		crcErrors: 0,
		mediaErrors: null,
		criticalWarning: null,
		sparePercent: 100,
		spareLimit: 50,
		failedNow: false,
		selfTest: "never",
		values: [{ name: "Wear_Leveling_Count", value: "100" }],
	};

	test("holds a fixed list of fields: nothing with a serial number gets through", () => {
		expect(DriveReading.safeParse(reading).success).toBe(true);
		for (const extra of ["serialNumber", "wwn", "firmware", "model"])
			expect(
				DriveReading.safeParse({ ...reading, [extra]: "x" }).success,
				extra,
			).toBe(false);
	});

	test("refuses more than 64 values, long texts and numbers above 2^53", () => {
		for (const bad of [
			{ values: Array.from({ length: 65 }, () => reading.values[0]) },
			{ values: [{ name: "x", value: "y".repeat(65) }] },
			{ written: { bytes: 2 ** 53 + 2, raw: null } },
			{ reason: "anything a tool printed" },
		])
			expect(DriveReading.safeParse({ ...reading, ...bad }).success).toBe(
				false,
			);
	});

	test("a rating is a number of TB up to 100,000 or null", () => {
		const of = (ratingTb: unknown) =>
			DriveRatingInput.safeParse({
				box: "local",
				key: "0123456789abcdef",
				ratingTb,
			}).success;
		expect([of(300), of(0.5), of(null), of(100_000)]).toEqual([
			true,
			true,
			true,
			true,
		]);
		expect([of(0), of(-1), of(100_001), of(Number.NaN), of("300")]).toEqual([
			false,
			false,
			false,
			false,
			false,
		]);
	});
});
