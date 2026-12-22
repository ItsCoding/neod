import { describe, expect, it } from "vitest";
import { lastCheckText } from "./HwLastLine";
import {
	availableParts,
	compareWith,
	memoryTestBytes,
	minutesFor,
	minutesLeft,
	minutesText,
	outcomeOf,
	packagesFor,
	partFacts,
	partStates,
	partsInWords,
	peerOf,
	runBadge,
	runMinutes,
	whenText,
} from "./model";
import {
	cpu,
	disk,
	GB,
	LOCAL,
	memory,
	NOW,
	network,
	plan,
	run,
	SECOND,
} from "./test-fixtures";

const clock = (ms: number) => new Date(ms).toISOString().slice(11, 16);
const date = (ms: number) => new Date(ms).toISOString().slice(5, 10);

describe("the parts of a check in words", () => {
	it("lists them in the order they run, whatever order they were given in", () => {
		expect(partsInWords(["cpu", "memory", "disk"])).toBe(
			"memory, disk and processor",
		);
		expect(partsInWords(["network"])).toBe("network");
		expect(partsInWords(["disk", "memory"])).toBe("memory and disk");
	});

	it("offers the network part only with a box to measure against", () => {
		expect(availableParts(false)).toEqual(["memory", "disk", "cpu"]);
		expect(availableParts(true)).toEqual(["memory", "disk", "cpu", "network"]);
	});

	it("measures against the other box that answers, not against one that is away", () => {
		expect(peerOf(LOCAL, [LOCAL, SECOND])?.id).toBe(SECOND.id);
		expect(peerOf(SECOND, [LOCAL, SECOND])?.id).toBe("local");
		expect(
			peerOf(LOCAL, [LOCAL, { ...SECOND, link: "offline" }]),
		).toBeUndefined();
		expect(peerOf(LOCAL, [LOCAL])).toBeUndefined();
	});
});

describe("what a part says about the box", () => {
	it("memory: what is tested of what is free, from the figure the box reported", () => {
		const facts = partFacts("memory", {
			plan: plan(),
			box: LOCAL,
			peer: undefined,
		});
		// 12 GB free: 20 % (2.4 GB) kept back, 9.6 GB tested
		expect(facts.text).toBe(
			"Tests 9.6 GB of the 12 GB that are free and keeps 2.4 GB for what is running. It cannot test memory that is in use.",
		);
		expect(facts.off).toBeUndefined();
	});

	it("memory on a box where one machine holds 28 of 31 GB: only what is free, and the card says so", () => {
		const facts = partFacts("memory", {
			plan: plan(),
			box: SECOND,
			peer: undefined,
		});
		// 3 GB free, 2 GiB kept back: a little under 1 GB is tested, whatever the plan guessed
		expect(facts.text).toContain("Tests 852 MB of the 3 GB that are free");
		expect(memoryTestBytes(plan({ memoryTestBytes: 20 * GB }), SECOND)).toBe(
			memoryTestBytes(plan({ memoryTestBytes: 1 }), SECOND),
		);
	});

	it("memory is off when too little is free to test anything", () => {
		const tiny = { ...SECOND, memoryFreeBytes: 1.5 * GB };
		const facts = partFacts("memory", {
			plan: plan(),
			box: tiny,
			peer: undefined,
		});
		expect(facts.off).toBe("Too little free memory: 1.5 GB.");
		expect(facts.text).toContain("cannot be tested");
	});

	it("memory falls back to the plan when the box has not reported its free memory", () => {
		const unknown = { ...LOCAL, memoryFreeBytes: null };
		expect(memoryTestBytes(plan({ memoryTestBytes: 5 * GB }), unknown)).toBe(
			5 * GB,
		);
	});

	it("disk: says it tests the part that was written, not the whole disk, and how much it writes", () => {
		const facts = partFacts("disk", {
			plan: plan(),
			box: LOCAL,
			peer: undefined,
		});
		expect(facts.text).toContain("writes about 10 GB of test files");
		expect(facts.text).toContain(
			"tests the part that was written, not the whole disk",
		);
		expect(facts.text).not.toMatch(/holds less|16 places|spread/i);
	});

	it("disk is off when there is no room for a test", () => {
		const facts = partFacts("disk", {
			plan: plan({ diskWriteBytes: 0 }),
			box: LOCAL,
			peer: undefined,
		});
		expect(facts.off).toBe("Not enough free space for a test.");
	});

	it("network is off without a second box, and names both boxes with one", () => {
		expect(
			partFacts("network", { plan: plan(), box: LOCAL, peer: undefined }).off,
		).toBe("Needs a second box that is online.");
		expect(
			partFacts("network", { plan: plan(), box: LOCAL, peer: SECOND }).text,
		).toBe(
			"Measures the speed between neo-host and box-2, through the ssh connection.",
		);
	});
});

describe("how long and what it installs", () => {
	it("adds up the chosen parts only", () => {
		const p = plan();
		const all = minutesFor(["memory", "disk", "cpu"], p, LOCAL);
		const memoryOnly = minutesFor(["memory"], p, LOCAL);
		expect(memoryOnly).toBeLessThan(all);
		expect(minutesFor(["cpu"], p, LOCAL)).toBe(3);
	});

	it("says minutes, and hours past an hour and a half", () => {
		expect(minutesText(1)).toBe("1 minute");
		expect(minutesText(24)).toBe("24 minutes");
		expect(minutesText(120)).toBe("2 hours");
		expect(minutesText(135)).toBe("2 hours 15 minutes");
	});

	it("names only the packages the chosen parts need", () => {
		const p = plan({
			installPackages: ["fio", "memtester", "smartmontools", "sysbench"],
		});
		expect(packagesFor(["cpu"], p)).toEqual(["sysbench"]);
		expect(packagesFor(["disk"], p)).toEqual(["fio", "smartmontools"]);
		expect(packagesFor(["memory", "cpu", "network"], p)).toEqual([
			"memtester",
			"sysbench",
		]);
		expect(
			packagesFor(["disk"], plan({ installPackages: ["sysbench"] })),
		).toEqual([]);
		expect(packagesFor(["disk"], undefined)).toEqual([]);
	});
});

describe("a running check", () => {
	it("says no time left before it has got anywhere, then a guess from how far it is", () => {
		expect(minutesLeft(2, NOW - 60_000, NOW)).toBeNull();
		// a quarter done after 10 minutes: 30 more
		expect(minutesLeft(25, NOW - 10 * 60_000, NOW)).toBe(30);
		expect(minutesLeft(99.9, NOW - 60 * 60_000, NOW)).toBe(1);
	});

	it("marks the parts before the one it is at as done and the ones after it as waiting", () => {
		expect(partStates(["memory", "disk", "cpu"], "disk", false)).toMatchObject({
			memory: "done",
			disk: "run",
			cpu: "wait",
		});
		// while the packages are installed nothing has started
		expect(partStates(["memory", "disk"], null, true)).toMatchObject({
			memory: "wait",
			disk: "wait",
		});
	});
});

describe("when a check ran", () => {
	it("says today, yesterday, or the date", () => {
		expect(whenText(NOW - HOUR_MS, NOW, clock, date)).toBe("today at 11:00");
		expect(whenText(NOW - 24 * HOUR_MS, NOW, clock, date)).toBe(
			"yesterday at 12:00",
		);
		expect(whenText(NOW - 5 * 24 * HOUR_MS, NOW, clock, date)).toBe(
			"12-17 12:00",
		);
	});

	it("measures how long a check took, at least a minute, and nothing for one that has not ended", () => {
		expect(runMinutes({ startedAt: 0, endedAt: 24 * 60_000 })).toBe(24);
		expect(runMinutes({ startedAt: 0, endedAt: 5_000 })).toBe(1);
		expect(runMinutes({ startedAt: 0, endedAt: null })).toBe(0);
	});
});

const HOUR_MS = 3_600_000;

describe("how a check went", () => {
	it("good: every part passed", () => {
		const o = outcomeOf(run());
		expect(o).toMatchObject({
			kind: "success",
			title: "Everything looks fine",
		});
		expect(o.text).toBe("neo-host passed every part you chose.");
	});

	it("bad: names what is wrong and says not to move machines there", () => {
		const o = outcomeOf(
			run({
				verdict: "bad",
				boxName: "box-2",
				result: {
					memory: memory(),
					disk: disk({ verdict: "bad", readBack: "bad" }),
					cpu: cpu({ verdict: "warning" }),
				},
			}),
		);
		expect(o.kind).toBe("error");
		expect(o.title).toBe("1 problem found: disk");
		expect(o.text).toContain(
			"Do not move machines to box-2 until this is solved.",
		);
		expect(o.text).toContain("One more part is worth watching.");
	});

	it("warning: nothing is broken", () => {
		const o = outcomeOf(
			run({
				verdict: "warning",
				result: { memory: memory(), cpu: cpu({ verdict: "warning" }) },
				parts: ["memory", "cpu"],
			}),
		);
		expect(o).toMatchObject({ kind: "warn", title: "Worth watching" });
		expect(o.text).toContain(
			"Nothing is broken, but processor is worth a look",
		);
	});

	it("unknown: says what could not be judged, and that nothing shows the hardware is wrong", () => {
		const o = outcomeOf(
			run({
				verdict: "unknown",
				result: {
					memory: memory({ verdict: "unknown" }),
					disk: disk({ verdict: "unknown" }),
					cpu: cpu(),
				},
			}),
		);
		expect(o.title).toBe("Not everything could be shown");
		expect(o.text).toContain("Memory and disk could not be judged.");
		expect(o.text).toContain("Nothing here shows that the hardware is wrong.");
	});

	it("a check that did not run to its end is never fine, and says why", () => {
		const failed = outcomeOf(
			run({
				state: "failed",
				verdict: "unknown",
				message: "The check stopped unexpectedly",
			}),
		);
		expect(failed).toMatchObject({
			kind: "error",
			title: "The check did not finish",
		});
		expect(failed.text).toContain("The check stopped unexpectedly");
		expect(failed.text).toContain("What it measured before is shown below.");
		const cancelled = outcomeOf(
			run({
				state: "cancelled",
				verdict: null,
				message: "Cancelled",
				result: null,
			}),
		);
		expect(cancelled.title).toBe("The check was cancelled");
		expect(cancelled.text).toContain("The test files were removed.");
		expect(cancelled.text).not.toContain("What it measured before");
		const interrupted = outcomeOf(
			run({ state: "interrupted", verdict: null, message: "The box was lost" }),
		);
		expect(interrupted.kind).toBe("warn");
	});

	it("a check with no result for the parts asked is not fine either", () => {
		const o = outcomeOf(run({ result: {}, verdict: "good" }));
		expect(o.title).toBe("Not everything could be shown");
	});

	it("the badge of a run is its verdict, or how it ended", () => {
		expect(runBadge(run()).label).toBe("Good");
		expect(runBadge(run({ verdict: "bad" })).label).toBe("Bad");
		expect(runBadge(run({ verdict: "warning" })).label).toBe("Watch");
		expect(runBadge(run({ state: "cancelled", verdict: null })).label).toBe(
			"Cancelled",
		);
		expect(runBadge(run({ state: "failed", verdict: "unknown" })).label).toBe(
			"Failed",
		);
	});
});

describe("what a result is compared with", () => {
	const mine = run({ id: "aaaaaaaaaaaaaaa1", startedAt: NOW });
	const earlier = run({ id: "aaaaaaaaaaaaaaa2", startedAt: NOW - 5 * HOUR_MS });
	const other = run({
		id: "aaaaaaaaaaaaaaa3",
		box: SECOND.id,
		boxName: "box-2",
		startedAt: NOW - 20 * HOUR_MS,
	});

	it("is the other box's newest finished check when there is one", () => {
		expect(compareWith(mine, [mine, earlier, other])?.id).toBe(other.id);
	});

	it("is its own earlier check otherwise, and nothing when there is none", () => {
		expect(compareWith(mine, [mine, earlier])?.id).toBe(earlier.id);
		expect(compareWith(mine, [mine])).toBeUndefined();
		// a later check of the same box is not "earlier"
		const later = run({ id: "aaaaaaaaaaaaaaa4", startedAt: NOW + HOUR_MS });
		expect(compareWith(mine, [mine, later])).toBeUndefined();
	});

	it("passes over a check that did not finish while a good one exists", () => {
		const failed = run({
			id: "aaaaaaaaaaaaaaa5",
			box: SECOND.id,
			boxName: "box-2",
			state: "failed",
			startedAt: NOW - HOUR_MS,
		});
		expect(compareWith(mine, [mine, failed, earlier])?.id).toBe(earlier.id);
	});

	it("never offers a check that failed, was cancelled or still runs, even when it is the only one", () => {
		for (const state of ["failed", "cancelled", "interrupted"] as const) {
			const bad = run({
				id: "aaaaaaaaaaaaaaa6",
				box: SECOND.id,
				boxName: "box-2",
				state,
				verdict: null,
				startedAt: NOW - HOUR_MS,
			});
			expect(compareWith(mine, [mine, bad])).toBeUndefined();
		}
		const running = run({
			id: "aaaaaaaaaaaaaaa7",
			state: "running",
			verdict: null,
			result: null,
			endedAt: null,
			startedAt: NOW - HOUR_MS,
		});
		expect(compareWith(mine, [mine, running])).toBeUndefined();
	});
});

describe("a check that runs now", () => {
	const running = run({
		state: "running",
		verdict: null,
		result: null,
		endedAt: null,
	});

	it("has a badge that says it runs, not 'Not shown'", () => {
		expect(runBadge(running).label).toBe("Running");
	});

	it("is told as running on the box's card, not as 'not everything could be judged'", () => {
		expect(lastCheckText(running)).toBe("A check is running now.");
		expect(lastCheckText(running)).not.toMatch(/judged/);
	});

	it("says 'looks' for one part and 'look' for several", () => {
		expect(lastCheckText(run({ parts: ["memory"] }))).toMatch(
			/Memory looks fine\./,
		);
		expect(lastCheckText(run())).toMatch(
			/Memory, disk and processor look fine\./,
		);
	});
});

describe("network results", () => {
	it("keep the words the server gave", () => {
		expect(network().note).toContain("ssh");
	});
});
