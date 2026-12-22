import type { BoxView } from "@neo/shared";
import {
	HW_PARTS,
	type HwPart,
	type HwPlan,
	type HwRun,
	type HwRunState,
	type HwVerdict,
	hwEstimateMinutes,
	hwMemoryTestBytes,
} from "@neo/shared";
import type { IconName } from "@/components/icons";
import type { BadgeKind } from "@/components/ui/badge";
import { formatBytes } from "@/lib/format";

// What the screens of the hardware check say, apart from the words the server already hands out (`summary`, `HW_COPY`). Kept free
// of React so a test can look at every sentence.

export const PART_LABEL: Record<HwPart, string> = {
	memory: "Memory",
	disk: "Disk",
	cpu: "Processor",
	network: "Network",
};

export const PART_ICON: Record<HwPart, IconName> = {
	memory: "memory",
	disk: "hard-drive",
	cpu: "cpu",
	network: "network",
};

/** The order the parts run in and are listed in. */
export const PART_ORDER: readonly HwPart[] = HW_PARTS;

export const sortParts = (parts: readonly HwPart[]): HwPart[] =>
	PART_ORDER.filter((part) => parts.includes(part));

/** "memory, disk and processor": the parts in a sentence. */
export function partsInWords(parts: readonly HwPart[]): string {
	const names = sortParts(parts).map((p) => PART_LABEL[p].toLowerCase());
	if (names.length <= 1) return names.join("");
	return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The part of the badge the verdict gets. */
export const VERDICT_BADGE: Record<
	HwVerdict,
	{ kind: BadgeKind; icon: IconName; label: string }
> = {
	good: { kind: "success", icon: "check-circle", label: "Good" },
	warning: { kind: "warn", icon: "alert-triangle", label: "Watch" },
	bad: { kind: "error", icon: "x-circle", label: "Bad" },
	unknown: { kind: "neutral", icon: "circle", label: "Not shown" },
};

/** How a run that did not end well is called, in a word. */
export const RUN_STATE_BADGE: Record<
	Exclude<HwRunState, "succeeded" | "running">,
	{ kind: BadgeKind; icon: IconName; label: string }
> = {
	failed: { kind: "error", icon: "x-circle", label: "Failed" },
	cancelled: { kind: "neutral", icon: "x-circle", label: "Cancelled" },
	interrupted: { kind: "warn", icon: "alert-triangle", label: "Interrupted" },
};

/** The badge of a whole run: its verdict when it ran to its end, its end when it did not. */
export function runBadge(run: Pick<HwRun, "state" | "verdict">) {
	if (run.state === "running")
		return { kind: "info", icon: "loader", label: "Running" } as const;
	if (run.state === "succeeded") return VERDICT_BADGE[run.verdict ?? "unknown"];
	return RUN_STATE_BADGE[run.state];
}

/** The parts that can be asked for on this screen: the three of the box, and the network when there is a box to measure against. */
export function availableParts(hasPeer: boolean): HwPart[] {
	return hasPeer ? [...PART_ORDER] : PART_ORDER.filter((p) => p !== "network");
}

/** The box at the other end of the network part: the other box that answers, this one for an added box. */
export function peerOf(
	box: BoxView,
	boxes: readonly BoxView[],
): BoxView | undefined {
	return boxes.find((b) => b.id !== box.id && b.link === "online");
}

/** What a card of a part says about what the check does with this box (the words of the approved mock, with the real figures). */
export type PartFacts = {
	/** The text under the part's name. */
	text: string;
	/** Why the part cannot be chosen; the card is off and says so. */
	off?: string;
	minutes: number;
};

/**
 * How much memory a check would test on this box. The box's own figure of free memory is the better one (the plan only guesses for
 * a box other than this one), so it wins when the box has reported it.
 */
export function memoryTestBytes(
	plan: HwPlan | undefined,
	box: Pick<BoxView, "memoryFreeBytes">,
): number {
	return box.memoryFreeBytes !== null
		? hwMemoryTestBytes(box.memoryFreeBytes)
		: (plan?.memoryTestBytes ?? 0);
}

export function partFacts(
	part: HwPart,
	o: {
		plan: HwPlan | undefined;
		box: BoxView;
		peer: BoxView | undefined;
	},
): PartFacts {
	const { plan, box, peer } = o;
	const minutes = (memoryBytes: number, diskBytes: number) =>
		hwEstimateMinutes({ parts: [part], memoryBytes, diskBytes });
	if (part === "memory") {
		// the box's own number of free memory is the better one: the plan only guesses for a box other than this one
		const free = box.memoryFreeBytes ?? plan?.memoryAvailableBytes ?? null;
		const test = memoryTestBytes(plan, box);
		if (free !== null && test === 0)
			return {
				text: `Only ${formatBytes(free)} of memory is free. That is too little to test, and memory that is in use cannot be tested.`,
				off: `Too little free memory: ${formatBytes(free)}.`,
				minutes: 0,
			};
		return {
			text:
				free === null
					? "Tests the free memory and keeps some for what is running. It cannot test memory that is in use."
					: `Tests ${formatBytes(test)} of the ${formatBytes(free)} that are free and keeps ${formatBytes(Math.max(0, free - test))} for what is running. It cannot test memory that is in use.`,
			minutes: minutes(test, 0),
		};
	}
	if (part === "disk") {
		const write = plan?.diskWriteBytes ?? 0;
		if (plan && write === 0)
			return {
				text: "There is not enough free space for the test files.",
				off: "Not enough free space for a test.",
				minutes: 0,
			};
		return {
			text: `Reads its health, then writes ${plan ? `about ${formatBytes(write)} of ` : ""}test files, reads them back and removes them. This tests the part that was written, not the whole disk.`,
			minutes: minutes(0, write),
		};
	}
	if (part === "cpu")
		return {
			text: "Measures speed on one core and on all cores, and watches heat and slowing down.",
			minutes: minutes(0, 0),
		};
	if (box.link !== "online")
		return {
			text: "Measures the speed between the two boxes.",
			off: `${box.name} is not online.`,
			minutes: 0,
		};
	if (!peer)
		return {
			text: "Measures the speed between the two boxes.",
			off: "Needs a second box that is online.",
			minutes: 0,
		};
	return {
		text: `Measures the speed between ${box.name} and ${peer.name}, through the ssh connection.`,
		minutes: minutes(0, 0),
	};
}

/** About how long the chosen parts take (the server's guess, `hwEstimateMinutes`) with the sizes of the plan. */
export function minutesFor(
	parts: readonly HwPart[],
	plan: HwPlan | undefined,
	box: BoxView,
): number {
	return hwEstimateMinutes({
		parts,
		memoryBytes: memoryTestBytes(plan, box),
		diskBytes: plan?.diskWriteBytes ?? 0,
	});
}

/** "about 40 minutes", "about 1 hour 20 minutes". */
export function minutesText(minutes: number): string {
	if (minutes < 90) return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
	const hours = Math.floor(minutes / 60);
	const rest = minutes % 60;
	const h = `${hours} ${hours === 1 ? "hour" : "hours"}`;
	return rest === 0 ? h : `${h} ${rest} minutes`;
}

/** The Debian packages the chosen parts need that the box lacks (the plan names them for all four parts). */
export function packagesFor(
	parts: readonly HwPart[],
	plan: HwPlan | undefined,
): string[] {
	if (!plan) return [];
	const needed = new Set<string>();
	for (const part of parts) {
		if (part === "memory") needed.add("memtester");
		if (part === "disk") {
			needed.add("smartmontools");
			needed.add("fio");
		}
		if (part === "cpu") needed.add("sysbench");
	}
	return plan.installPackages.filter((name) => needed.has(name)).sort();
}

/** The running machines of a box in a phrase: "1 machine", "3 machines". */
export const machinesText = (count: number): string =>
	`${count} ${count === 1 ? "machine" : "machines"}`;

/**
 * Minutes left of a running check, from how far it is and how long it has run; null while it is too early to say.
 */
export function minutesLeft(
	percent: number,
	startedAt: number,
	now: number,
): number | null {
	if (percent < 5) return null;
	const elapsed = Math.max(0, now - startedAt);
	return Math.max(
		1,
		Math.round((elapsed * (100 - percent)) / percent / 60_000),
	);
}

/** Which part a running check is at and which are done or waiting, from the part it reports. */
export function partStates(
	parts: readonly HwPart[],
	current: HwPart | null,
	installing: boolean,
): Record<HwPart, "done" | "run" | "wait"> {
	const order = sortParts(parts);
	const at = current ? order.indexOf(current) : -1;
	const result = {} as Record<HwPart, "done" | "run" | "wait">;
	for (const part of PART_ORDER) {
		const i = order.indexOf(part);
		if (installing || (at < 0 && !current)) result[part] = "wait";
		else if (i < at) result[part] = "done";
		else if (i === at) result[part] = "run";
		else result[part] = "wait";
	}
	return result;
}

const sameDay = (a: Date, b: Date) =>
	a.getFullYear() === b.getFullYear() &&
	a.getMonth() === b.getMonth() &&
	a.getDate() === b.getDate();

/** "today at 09:12", "yesterday at 21:40", else "14 Dec 09:12": when a check ran. */
export function whenText(
	at: number,
	now: number,
	clock: (ms: number) => string,
	date: (ms: number) => string,
): string {
	const moment = new Date(at);
	const today = new Date(now);
	if (sameDay(moment, today)) return `today at ${clock(at)}`;
	const yesterday = new Date(now - 86_400_000);
	if (sameDay(moment, yesterday)) return `yesterday at ${clock(at)}`;
	return `${date(at)} ${clock(at)}`;
}

/** How long a run took, in minutes (at least one). */
export const runMinutes = (
	run: Pick<HwRun, "startedAt" | "endedAt">,
): number =>
	run.endedAt === null
		? 0
		: Math.max(1, Math.round((run.endedAt - run.startedAt) / 60_000));

export const cap = (text: string): string =>
	text.slice(0, 1).toUpperCase() + text.slice(1);

/** The banner on top of a result: how the check went in a sentence the owner can act on. */
export type Outcome = {
	kind: "success" | "warn" | "error" | "info";
	title: string;
	text: string;
};

export function outcomeOf(run: HwRun): Outcome {
	const result = run.result ?? {};
	const shown = sortParts(run.parts).filter(
		(part) => result[part] !== undefined,
	);
	const verdictOf = (part: HwPart): HwVerdict =>
		result[part]?.verdict ?? "unknown";
	const names = (verdict: HwVerdict) =>
		partsInWords(shown.filter((part) => verdictOf(part) === verdict));
	const count = (verdict: HwVerdict) =>
		shown.filter((part) => verdictOf(part) === verdict).length;
	const measured =
		shown.length > 0 ? " What it measured before is shown below." : "";
	if (run.state === "failed")
		return {
			kind: "error",
			title: "The check did not finish",
			text: `${run.message ?? "It stopped before it was done."}${measured}`,
		};
	if (run.state === "cancelled")
		return {
			kind: "info",
			title: "The check was cancelled",
			text: `${run.message ?? "It was stopped before it was done."} The test files were removed.${measured}`,
		};
	if (run.state === "interrupted")
		return {
			kind: "warn",
			title: "The check was interrupted",
			text: `${run.message ?? "The box was lost before it was done."}${measured}`,
		};
	const bad = count("bad");
	if (bad > 0) {
		const warning = count("warning");
		return {
			kind: "error",
			title: `${bad} ${bad === 1 ? "problem" : "problems"} found: ${names("bad")}`,
			text: `Do not move machines to ${run.boxName} until this is solved.${warning > 0 ? ` ${warning === 1 ? "One more part is" : `${warning} more parts are`} worth watching.` : ""}`,
		};
	}
	const warning = count("warning");
	if (warning > 0)
		return {
			kind: "warn",
			title: "Worth watching",
			text: `Nothing is broken, but ${names("warning")} ${warning === 1 ? "is" : "are"} worth a look. Read what ${warning === 1 ? "it says" : "each says"} below.`,
		};
	if (count("unknown") > 0 || shown.length === 0 || run.verdict !== "good")
		return {
			kind: "warn",
			title: "Not everything could be shown",
			text:
				shown.length === 0
					? "The check ended, but gave no result for the parts you chose."
					: `${count("unknown") > 0 ? `${cap(names("unknown"))} could not be judged. ` : ""}Read what each part says below. Nothing here shows that the hardware is wrong.`,
		};
	return {
		kind: "success",
		title: "Everything looks fine",
		text: `${run.boxName} passed every part you chose.`,
	};
}

/**
 * The run a result is compared with when the owner presses Compare: the newest finished check of the other box when there is
 * one (this box against that one), else the newest earlier check of the same box (this box against itself).
 */
export function compareWith(
	run: Pick<HwRun, "id" | "box" | "startedAt">,
	all: readonly HwRun[],
): HwRun | undefined {
	const others = all
		.filter((r) => r.id !== run.id && r.result !== null)
		.sort((a, b) => b.startedAt - a.startedAt);
	const usable = (r: HwRun) => r.state === "succeeded";
	// only a check that ran to its end: a failed, cancelled or running one gives "Nothing to compare"
	return (
		others.find((r) => r.box !== run.box && usable(r)) ??
		others.find(
			(r) => r.box === run.box && r.startedAt < run.startedAt && usable(r),
		)
	);
}
