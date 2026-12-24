import { DEFAULT_RETENTION, type RetentionPolicy } from "@neo/shared";
import { describe, expect, test } from "vitest";
import {
	type CleanupEntry,
	type CleanupRule,
	keptUntil,
	planCleanup,
	selectToKeep,
} from "./retention.js";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const utc = (y: number, mo: number, d: number, h = 2, min = 0) =>
	Date.UTC(y, mo - 1, d, h, min);

const entry = (
	id: string,
	at: number,
	over: Partial<CleanupEntry> = {},
): CleanupEntry => ({
	id,
	at,
	trigger: "scheduled",
	known: true,
	state: "good",
	keep: "auto",
	...over,
});

const rule = (over: Partial<CleanupRule> = {}): CleanupRule => ({
	policy: DEFAULT_RETENTION,
	zone: "UTC",
	now: utc(2027, 1, 20, 18),
	since: 0,
	before: { zone: "UTC", keepOldest: false },
	...over,
});

const ONE_DAY: RetentionPolicy = { daily: 1, weekly: 0, monthly: 0 };

/** A pseudo random number from 0 to 1, the same in every run. */
const random = (seed: number) => {
	let s = seed;
	return () => {
		s = (s * 48_271) % 2_147_483_647;
		return s / 2_147_483_647;
	};
};

describe("a year of nightly backups with manual ones in between", () => {
	const POLICIES: RetentionPolicy[] = [
		DEFAULT_RETENTION,
		{ daily: 1, weekly: 0, monthly: 0 },
		{ daily: 0, weekly: 3, monthly: 0 },
		{ daily: 3, weekly: 0, monthly: 12 },
		{ daily: 0, weekly: 0, monthly: 0 },
		{ daily: 14, weekly: 8, monthly: 1 },
	];
	const cases = POLICIES.flatMap((policy) =>
		[false, true].map((keepOldest) => ({ policy, keepOldest })),
	);

	/**
	 * Today's rule and the new one, each run after every backup on what it left itself. `changed`: the rule becomes that one
	 * half way through.
	 */
	function live(
		seed: number,
		policy: RetentionPolicy,
		keepOldest: boolean,
		changed?: RetentionPolicy,
	) {
		const next = random(seed);
		let old: CleanupEntry[] = [];
		let now: CleanupEntry[] = [];
		for (let day = 0; day < 365; day++) {
			const night = utc(2027, 1, 1) + day * DAY;
			const made: CleanupEntry[] = [];
			// a night now and then is missed
			if (next() > 0.05) made.push(entry(`s${day}`, night));
			if (next() > 0.8)
				made.push(entry(`m${day}`, night + 16 * HOUR, { trigger: "manual" }));
			if (next() > 0.97)
				made.push(entry(`e${day}`, night - HOUR, { trigger: "manual" }));
			const current = changed && day > 180 ? changed : policy;
			for (const backup of made) {
				old.push(backup);
				now.push(backup);
				const keep = selectToKeep(
					old.map((e) => ({ id: e.id, createdAt: e.at })),
					current,
					"UTC",
					{ keepOldest },
				);
				old = old.filter((e) => keep.has(e.id));
				const drop = new Set(
					planCleanup(
						now,
						rule({
							policy: current,
							now: backup.at,
							before: { zone: "UTC", keepOldest },
						}),
					),
				);
				for (const gone of now.filter((e) => drop.has(e.id)))
					if (gone.trigger === "manual") {
						// the only way one the owner started goes: its time is over
						expect(backup.at).toBeGreaterThanOrEqual(
							keptUntil(gone, current, "UTC") as number,
						);
					}
				now = now.filter((e) => !drop.has(e.id));
				const left = new Set(now.map((e) => e.id));
				for (const e of old)
					if (e.trigger === "scheduled" || backup.at < span(e, current))
						expect(left.has(e.id), `${e.id} after ${backup.id}`).toBe(true);
			}
		}
		return { old, now };
	}
	const span = (e: CleanupEntry, policy: RetentionPolicy) =>
		keptUntil(e, policy, "UTC") as number;

	test.each(cases)(
		"nothing today's rule keeps is missing, except a manual one whose time is over ($policy, oldest $keepOldest)",
		({ policy, keepOldest }) => {
			for (const seed of [1, 7, 4242]) live(seed, policy, keepOldest);
		},
	);

	test.each(POLICIES.flatMap((from) => POLICIES.map((to) => ({ from, to }))))(
		"also when the rule changes half way ($from to $to)",
		({ from, to }) => {
			live(99, from, true, to);
		},
	);

	test("the manual backups of a year do stay for the longest span", () => {
		const { now } = live(3, DEFAULT_RETENTION, false);
		const manual = now.filter((e) => e.trigger === "manual");
		expect(manual.length).toBeGreaterThan(20);
	});
});

describe("who takes a place in the schedule's rule", () => {
	test("one the owner started takes none and never causes another one to go", () => {
		const list = [
			entry("old", utc(2027, 1, 19)),
			entry("night", utc(2027, 1, 20)),
			entry("evening", utc(2027, 1, 20, 18), { trigger: "manual" }),
		];
		expect(planCleanup(list, rule({ policy: ONE_DAY }))).toEqual(["old"]);
	});

	test("one with a time of its own takes none either", () => {
		const list = [
			entry("earlier", utc(2027, 1, 20, 1)),
			entry("night", utc(2027, 1, 20, 2), { keep: "forever" }),
		];
		expect(planCleanup(list, rule({ policy: ONE_DAY }))).toEqual([]);
	});

	test("a failed run never takes the place of a good one; the failed one goes by the same rule later", () => {
		const list = [
			entry("good", utc(2027, 1, 20, 1)),
			entry("failed", utc(2027, 1, 20, 2), { state: "failed" }),
		];
		expect(planCleanup(list, rule({ policy: ONE_DAY }))).toEqual([]);
		const later = [...list, entry("next", utc(2027, 1, 21))];
		expect(
			planCleanup(later, rule({ policy: ONE_DAY, now: utc(2027, 1, 21) })),
		).toEqual(["good", "failed"]);
	});

	test("a run that is still going stays", () => {
		const list = [
			entry("going", utc(2027, 1, 19), { state: "running" }),
			entry("night", utc(2027, 1, 20)),
		];
		expect(planCleanup(list, rule({ policy: ONE_DAY }))).toEqual([]);
	});

	test("the newest good one and the newest good scheduled one stay, whatever the rule says", () => {
		const none = { daily: 0, weekly: 0, monthly: 0 };
		const list = [
			entry("scheduled", utc(2026, 1, 1), { keep: "7d" }),
			entry("good", utc(2026, 1, 2), { trigger: "manual" }),
			entry("failed", utc(2026, 1, 3), { state: "failed" }),
		];
		expect(planCleanup(list, rule({ policy: none }))).toEqual([]);
	});

	test("two backups of the same instant: one of them takes the place, the same one every time", () => {
		const list = [entry("b", utc(2027, 1, 20)), entry("a", utc(2027, 1, 20))];
		const drop = planCleanup(list, rule({ policy: ONE_DAY }));
		expect(drop).toEqual(["b"]);
		expect(planCleanup([...list].reverse(), rule({ policy: ONE_DAY }))).toEqual(
			drop,
		);
	});

	test("a day is the server's day, also on the night the clock changes", () => {
		// 25 October 2026, Europe/Berlin: 23:30 UTC on the 24th is 01:30 of the 25th, as is 22:30 UTC on the 25th (23:30)
		const list = [
			entry("first", utc(2026, 10, 24, 23, 30)),
			entry("last", utc(2026, 10, 25, 22, 30)),
		];
		expect(
			planCleanup(
				list,
				rule({
					policy: ONE_DAY,
					zone: "Europe/Berlin",
					before: { zone: "Europe/Berlin", keepOldest: false },
				}),
			),
		).toEqual(["first"]);
	});

	test("a clock that was set back removes nothing that was not removed before", () => {
		const list = [
			entry("manual", utc(2027, 1, 19), { trigger: "manual" }),
			entry("week", utc(2027, 1, 19), { keep: "7d" }),
			entry("night", utc(2027, 1, 20)),
		];
		expect(planCleanup(list, rule({ now: utc(2025, 1, 1) }))).toEqual([]);
	});
});

describe("what no rule may remove", () => {
	test("a backup no row knows stays, and takes no place", () => {
		const list = [
			entry("night", utc(2027, 1, 20, 1)),
			entry("unknown", utc(2027, 1, 20, 2), { known: false, trigger: null }),
			entry("older", utc(2027, 1, 10), { known: false, trigger: null }),
		];
		expect(planCleanup(list, rule({ policy: ONE_DAY }))).toEqual([]);
	});

	test("the copy before an update is left to the updates", () => {
		const list = [
			entry("copy", utc(2025, 1, 1), { trigger: "pre-update" }),
			entry("night", utc(2027, 1, 20)),
		];
		expect(planCleanup(list, rule({ policy: ONE_DAY }))).toEqual([]);
	});

	test("the copy before an update never takes a scheduled backup's place", () => {
		const list = [
			entry("night", utc(2027, 1, 20, 2)),
			entry("copy", utc(2027, 1, 20, 12), { trigger: "pre-update" }),
		];
		expect(planCleanup(list, rule({ policy: ONE_DAY }))).toEqual([]);
	});
});

describe("how long one backup stays", () => {
	const at = utc(2026, 8, 31, 12);
	test.each([
		[{ daily: 7, weekly: 4, monthly: 6 }, utc(2027, 2, 28, 12)],
		[{ daily: 7, weekly: 4, monthly: 0 }, at + 28 * DAY],
		[{ daily: 7, weekly: 0, monthly: 0 }, at + 7 * DAY],
		// the longest span of the rule, not the coarsest field that is set
		[{ daily: 60, weekly: 0, monthly: 1 }, at + 60 * DAY],
		[{ daily: 0, weekly: 0, monthly: 0 }, at],
	])("a manual one stays for the rule's longest span (%o)", (policy, until) => {
		expect(
			keptUntil({ at, trigger: "manual", keep: "auto" }, policy, "UTC"),
		).toBe(until);
	});

	test("a scheduled one and the copy before an update have no time of their own; a choice gives any of them one", () => {
		for (const trigger of ["scheduled", "pre-update"] as const) {
			expect(
				keptUntil({ at, trigger, keep: "auto" }, DEFAULT_RETENTION, "UTC"),
			).toBeNull();
			expect(
				keptUntil({ at, trigger, keep: "30d" }, DEFAULT_RETENTION, "UTC"),
			).toBe(at + 30 * DAY);
			expect(
				keptUntil({ at, trigger, keep: "forever" }, DEFAULT_RETENTION, "UTC"),
			).toBe("forever");
		}
	});

	test.each([
		["7d", 7],
		["30d", 30],
		["90d", 90],
	] as const)("%s goes when its days are over, not before", (keep, days) => {
		const made = utc(2027, 1, 1);
		const list = [
			entry("chosen", made, { trigger: "manual", keep }),
			entry("night", utc(2027, 6, 1)),
		];
		const due = made + days * DAY;
		expect(planCleanup(list, rule({ now: due - 1 }))).toEqual([]);
		expect(planCleanup(list, rule({ now: due }))).toEqual(["chosen"]);
	});

	test("until the owner deletes it: never", () => {
		const list = [
			entry("kept", utc(2020, 1, 1), { trigger: "manual", keep: "forever" }),
			entry("night", utc(2027, 1, 20)),
		];
		expect(planCleanup(list, rule())).toEqual([]);
	});

	test("an item with only manual backups: each goes after the span, the newest stays", () => {
		const list = [
			entry("a", utc(2025, 1, 1), { trigger: "manual" }),
			entry("b", utc(2025, 2, 1), { trigger: "manual" }),
		];
		expect(planCleanup(list, rule())).toEqual(["a"]);
		expect(planCleanup(list.slice(1), rule())).toEqual([]);
	});
});

describe("backups from before this rule", () => {
	const since = utc(2027, 1, 1);
	// restic counted days in UTC and kept the oldest while a place was free
	const before = { zone: "UTC", keepOldest: true };

	test("one the old rule would keep stays, though its time as a manual one is over", () => {
		const list = [
			entry("by-hand", utc(2025, 3, 1), { trigger: "manual" }),
			entry("night", utc(2027, 1, 20)),
		];
		expect(planCleanup(list, rule({ since, before }))).toEqual([]);
		expect(planCleanup(list, rule({ since: 0, before }))).toEqual(["by-hand"]);
	});

	test("one the old rule drops too goes", () => {
		const list = [
			entry("by-hand", utc(2025, 3, 1), { trigger: "manual" }),
			entry("night", utc(2027, 1, 20)),
		];
		expect(planCleanup(list, rule({ since, before, policy: ONE_DAY }))).toEqual(
			["by-hand"],
		);
	});

	test("a row that does not say who started it counts as manual and stays while the old rule would keep it", () => {
		const list = [
			entry("unsaid", utc(2027, 1, 2), { trigger: null }),
			entry("night", utc(2027, 1, 20)),
		];
		const late = utc(2028, 1, 1);
		expect(planCleanup(list, rule({ since, before, now: late }))).toEqual([]);
		expect(
			planCleanup(list, rule({ since, before, now: late, policy: ONE_DAY })),
		).toEqual(["unsaid"]);
	});

	test("days counted in UTC until now: the monthly one restic kept does not go on the day the server's zone takes over", () => {
		// nightly at 00:30 Berlin: the newest of July in UTC is the run of 1 August, Berlin time
		const list = [
			entry("july", utc(2026, 7, 31, 22, 30)),
			entry("august", utc(2026, 8, 31, 12)),
		];
		const monthly = { daily: 0, weekly: 0, monthly: 2 };
		expect(
			planCleanup(
				list,
				rule({ since, before, zone: "Europe/Berlin", policy: monthly }),
			),
		).toEqual([]);
	});

	test("a choice the owner makes for an old one counts", () => {
		const list = [
			entry("by-hand", utc(2026, 12, 1), { trigger: "manual", keep: "7d" }),
			entry("night", utc(2027, 1, 20)),
		];
		expect(planCleanup(list, rule({ since, before }))).toEqual(["by-hand"]);
	});
});

describe("restic's habit of keeping the oldest", () => {
	const list = [1, 2, 3].map((d) => ({
		id: `d${d}`,
		createdAt: utc(2027, 1, d),
	}));
	test("while a place is free the oldest stays", () => {
		const keep = selectToKeep(
			list,
			{ daily: 1, weekly: 0, monthly: 6 },
			"UTC",
			{ keepOldest: true },
		);
		expect([...keep].sort()).toEqual(["d1", "d3"]);
	});
	test("with every place taken it goes", () => {
		const keep = selectToKeep(list, ONE_DAY, "UTC", { keepOldest: true });
		expect([...keep]).toEqual(["d3"]);
	});
});
