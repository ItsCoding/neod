import { describe, expect, test } from "vitest";
import {
	countStates,
	deriveNextRun,
	deriveState,
	deriveStrip,
	type StateInput,
	type StateRun,
} from "./state.js";

const utc = (d: number, h = 0, mi = 0, mo = 12) =>
	Date.UTC(2026, mo - 1, d, h, mi);
// Tuesday 2026-12-15 12:00 UTC
const NOW = utc(15, 12);

const base = (over: Partial<StateInput> = {}): StateInput => ({
	now: NOW,
	zone: "UTC",
	enabled: true,
	plan: { at: "02:30", days: [] },
	planSavedAt: null,
	runs: [],
	everSucceeded: false,
	...over,
});
const run = (
	startedAt: number,
	result: StateRun["result"] = "succeeded",
): StateRun => ({ startedAt, result });

describe("deriveState: a part that is switched on but not in the newest backup (its own state, RB3 I3)", () => {
	test("is incomplete, however recent the backup is", () => {
		const input = base({ runs: [run(utc(15, 2, 30))] });
		expect(deriveState(input).state).toBe("protected");
		expect(deriveState({ ...input, incomplete: true }).state).toBe(
			"incomplete",
		);
		expect(deriveState({ ...input, incomplete: false }).state).toBe(
			"protected",
		);
	});

	test("changes nothing for the other states", () => {
		expect(deriveState(base({ incomplete: true })).state).toBe("never");
		expect(
			deriveState(
				base({
					incomplete: true,
					enabled: false,
					runs: [run(utc(14, 2, 30))],
				}),
			).state,
		).toBe("off");
		expect(
			deriveState(
				base({
					incomplete: true,
					runs: [run(utc(14, 2, 30)), run(utc(15, 2, 30), "failed")],
				}),
			).state,
		).toBe("failed");
		// a backup that is running now is not called overdue
		expect(
			deriveState(
				base({
					incomplete: true,
					runs: [run(utc(14, 2, 30)), run(utc(15, 11, 59), "running")],
				}),
			),
		).toMatchObject({ state: "protected", running: true });
	});
});

describe("deriveState", () => {
	test("never: no successful backup, enabled or not", () => {
		expect(deriveState(base()).state).toBe("never");
		expect(deriveState(base({ enabled: false })).state).toBe("never");
		expect(deriveState(base({ plan: null })).state).toBe("never");
	});

	test("off: switched off but some backups exist", () => {
		expect(
			deriveState(base({ enabled: false, runs: [run(utc(14, 2, 30))] })).state,
		).toBe("off");
		expect(
			deriveState(base({ enabled: false, everSucceeded: true })).state,
		).toBe("off");
		// a failure does not make a switched-off item "failed"
		expect(
			deriveState(
				base({
					enabled: false,
					everSucceeded: true,
					runs: [run(utc(15, 2, 30), "failed")],
				}),
			).state,
		).toBe("off");
	});

	test("failed: the newest finished run failed; a later success clears it", () => {
		const failed = base({
			everSucceeded: true,
			runs: [run(utc(14, 2, 30)), run(utc(15, 2, 30), "failed")],
		});
		expect(deriveState(failed).state).toBe("failed");
		expect(
			deriveState({ ...failed, runs: [...failed.runs, run(utc(15, 9, 0))] })
				.state,
		).toBe("protected");
		// interrupted counts as failed
		expect(
			deriveState(
				base({
					everSucceeded: true,
					runs: [run(utc(15, 2, 30), "interrupted")],
				}),
			).state,
		).toBe("failed");
		// a failed first try: it was tried, so it is failed rather than never
		expect(
			deriveState(base({ runs: [run(utc(15, 2, 30), "failed")] })).state,
		).toBe("failed");
	});

	test("a running backup shows beside the state; the newest finished run still decides", () => {
		const out = deriveState(
			base({
				everSucceeded: true,
				runs: [run(utc(14, 2, 30), "failed"), run(utc(15, 11, 0), "running")],
			}),
		);
		expect(out).toEqual({ state: "failed", running: true });
		expect(
			deriveState(
				base({
					everSucceeded: true,
					runs: [run(utc(14, 2, 30)), run(utc(15, 2, 30), "running")],
				}),
			),
		).toEqual({ state: "protected", running: true });
	});

	test("overdue only after the 2 hour grace, with no run started since the planned time", () => {
		const yesterday = [run(utc(14, 2, 30))];
		// planned today 02:30
		expect(
			deriveState(base({ now: utc(15, 4, 30), runs: yesterday })).state,
		).toBe("protected");
		expect(
			deriveState(base({ now: utc(15, 4, 31), runs: yesterday })).state,
		).toBe("overdue");
		expect(deriveState(base({ runs: yesterday })).state).toBe("overdue");
		// a run started at or after the planned time satisfies it
		expect(
			deriveState(base({ runs: [...yesterday, run(utc(15, 2, 30))] })).state,
		).toBe("protected");
		expect(
			deriveState(base({ runs: [...yesterday, run(utc(15, 3, 10))] })).state,
		).toBe("protected");
		// a schedule saved after the planned time waits for the next one
		expect(
			deriveState(base({ runs: yesterday, planSavedAt: utc(15, 9, 0) })).state,
		).toBe("protected");
		// while it runs it is not overdue
		expect(
			deriveState(
				base({ runs: [run(utc(14, 2, 30)), run(utc(15, 11, 59), "running")] }),
			).state,
		).toBe("protected");
		// no plan, no overdue
		expect(deriveState(base({ runs: yesterday, plan: null })).state).toBe(
			"protected",
		);
	});

	test("a weekly item next to a daily one", () => {
		// Monday the 14th 02:30 was the last planned time of the weekly item
		const monday = [run(utc(14, 2, 30, 12) + 5_000)];
		const weekly = base({
			plan: { at: "02:30", days: ["mon"] },
			runs: monday,
		});
		const daily = base({ plan: { at: "02:30", days: [] }, runs: monday });
		expect(deriveState(weekly).state).toBe("protected");
		expect(deriveState(daily).state).toBe("overdue");
		// the weekly item with last week's run only is overdue
		expect(deriveState({ ...weekly, runs: [run(utc(7, 2, 30))] }).state).toBe(
			"overdue",
		);
		// still fine on Sunday evening (the next Monday has not come)
		expect(
			deriveState({ ...weekly, now: utc(20, 22, 0), runs: monday }).state,
		).toBe("protected");
	});

	test("a run started before the planned time of a time zone is read in that zone", () => {
		const zone = "Europe/Berlin"; // UTC+1 in December: 02:30 local = 01:30 UTC
		const s = base({
			zone,
			now: utc(15, 12),
			runs: [run(utc(15, 1, 31))],
		});
		expect(deriveState(s).state).toBe("protected");
		expect(deriveState({ ...s, runs: [run(utc(15, 1, 29))] }).state).toBe(
			"overdue",
		);
	});
});

describe("deriveNextRun", () => {
	test("is the next planned time of an enabled item", () => {
		expect(
			deriveNextRun({
				now: NOW,
				zone: "UTC",
				enabled: true,
				plan: { at: "02:30", days: [] },
			}),
		).toBe(utc(16, 2, 30));
		expect(
			deriveNextRun({
				now: NOW,
				zone: "UTC",
				enabled: false,
				plan: { at: "02:30", days: [] },
			}),
		).toBeNull();
		expect(
			deriveNextRun({ now: NOW, zone: "UTC", enabled: true, plan: null }),
		).toBeNull();
	});
});

describe("deriveStrip", () => {
	test("28 cells, oldest first, today last", () => {
		const strip = deriveStrip(base());
		expect(strip).toHaveLength(28);
	});

	test("done, failed, running, skipped and none", () => {
		const input = base({
			everSucceeded: true,
			runs: [
				run(utc(14, 2, 30)), // yesterday done
				run(utc(13, 2, 30), "failed"), // failed
				run(utc(12, 2, 30), "failed"), // a failed and a success the same day: done
				run(utc(12, 9, 0)),
				run(utc(15, 11, 30), "running"), // today running
			],
		});
		const strip = deriveStrip(input);
		expect(strip[27]).toBe("running"); // 15th
		expect(strip[26]).toBe("done"); // 14th
		expect(strip[25]).toBe("failed"); // 13th
		expect(strip[24]).toBe("done"); // 12th
		expect(strip[23]).toBe("skipped"); // 11th: planned, nothing ran
		expect(strip[0]).toBe("skipped");
	});

	test("today's planned time that is not over its grace yet is none, afterwards skipped", () => {
		const early = deriveStrip(base({ now: utc(15, 4, 0), enabled: true }));
		expect(early[27]).toBe("none");
		const late = deriveStrip(base({ now: utc(15, 4, 31), enabled: true }));
		expect(late[27]).toBe("skipped");
	});

	test("a switched-off or unplanned item has none for days nothing ran", () => {
		const off = deriveStrip(
			base({
				enabled: false,
				runs: [run(utc(14, 2, 30))],
				everSucceeded: true,
			}),
		);
		expect(off[26]).toBe("done");
		expect(off[25]).toBe("none");
		expect(deriveStrip(base({ plan: null })).every((c) => c === "none")).toBe(
			true,
		);
	});

	test("days before the schedule was saved are none, a weekly item skips only its days", () => {
		const saved = deriveStrip(
			base({ planSavedAt: utc(10, 9, 0), runs: [run(utc(14, 2, 30))] }),
		);
		expect(saved[22]).toBe("none"); // 10th: planned 02:30 is before the save
		expect(saved[23]).toBe("skipped"); // 11th
		const weekly = deriveStrip(base({ plan: { at: "02:30", days: ["mon"] } }));
		// Mondays in the window: 14th, 7th, Nov 30th, Nov 23rd
		const skipped = weekly
			.map((c, i) => (c === "skipped" ? i : -1))
			.filter((i) => i >= 0);
		expect(skipped).toEqual([5, 12, 19, 26]);
	});

	test("a skipped run counts as a skipped day", () => {
		const strip = deriveStrip(
			base({ runs: [run(utc(13, 2, 30), "skipped")], enabled: false }),
		);
		expect(strip[25]).toBe("skipped");
	});
});

describe("countStates", () => {
	test("has every state and counts the list", () => {
		expect(
			countStates(["protected", "protected", "failed", "never", "off"]),
		).toEqual({
			protected: 2,
			incomplete: 0,
			overdue: 0,
			failed: 1,
			never: 1,
			off: 1,
			signin: 0,
		});
		expect(countStates([])).toEqual({
			protected: 0,
			incomplete: 0,
			overdue: 0,
			failed: 0,
			never: 0,
			off: 0,
			signin: 0,
		});
	});
});

describe("deriveState: incomplete and overdue together (RB3 I3)", () => {
	test("a planned run that did not happen is overdue, the more urgent word", () => {
		const input = base({ runs: [run(utc(13, 2, 30))], incomplete: true });
		expect(deriveState(input).state).toBe("overdue");
	});

	test("counts have a place for it", () => {
		expect(countStates(["incomplete", "protected"])).toMatchObject({
			incomplete: 1,
			protected: 1,
		});
	});
});
