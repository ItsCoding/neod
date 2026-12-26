import {
	BACKUP_KIND_ORDER,
	type BackupItemKind,
	type BackupItemState,
	type BackupItemView,
	type BackupRunView,
	type ItemSchedule,
	type RetentionPolicy,
	type StripCell,
	WEEKDAYS,
	type Weekday,
} from "@neo/shared";
import type { IconName } from "@/components/icons";
import type { BadgeKind } from "@/components/ui/badge";
import type { StatusKind } from "@/components/ui/status-dot";
import {
	formatBytes,
	formatClock,
	formatDate,
	formatShortDate,
} from "@/lib/format";

// Pure helpers of the Backups app: the words for states and kinds, the filter of the Overview, the order of its sections and the
// days of the Timeline. No React here, so every rule has a plain test.

export const STATE_LABEL: Record<BackupItemState, string> = {
	protected: "Protected",
	incomplete: "Incomplete",
	overdue: "Overdue",
	failed: "Failed",
	never: "Never backed up",
	off: "Off",
	signin: "Sign in needed",
};

/** The states in the order the coverage strip shows them (`signin` only while something needs it). */
export const COVERAGE_ORDER: readonly BackupItemState[] = [
	"protected",
	"incomplete",
	"overdue",
	"failed",
	"signin",
	"never",
	"off",
];

/** What needs a look, in the order the Overview lists it: a sign-in first, then never, failed, overdue, incomplete. */
export const ATTENTION_ORDER: readonly BackupItemState[] = [
	"signin",
	"never",
	"failed",
	"overdue",
	"incomplete",
];

export const stateBadgeKind = (state: BackupItemState): BadgeKind =>
	state === "protected"
		? "success"
		: state === "failed" || state === "signin"
			? "error"
			: state === "off"
				? "neutral"
				: "warn";

export const stateDot = (state: BackupItemState): StatusKind =>
	state === "protected"
		? "running"
		: state === "failed" || state === "signin"
			? "error"
			: state === "off"
				? "neutral"
				: "warn";

/** The number on the Overview root: items that need a look. */
export function attentionCount(
	counts: Partial<Record<BackupItemState, number>>,
): number {
	return (
		(counts.signin ?? 0) +
		(counts.never ?? 0) +
		(counts.failed ?? 0) +
		(counts.overdue ?? 0) +
		(counts.incomplete ?? 0)
	);
}

/** `?filter=` of the Overview. `ok` is an old spelling of `protected`; anything else shows everything. */
export function parseFilter(raw: unknown): BackupItemState | null {
	if (raw === "ok") return "protected";
	return typeof raw === "string" &&
		(COVERAGE_ORDER as readonly string[]).includes(raw)
		? (raw as BackupItemState)
		: null;
}

export const ROOT_SECTION_FILTERS = [
	"signin",
	"never",
	"failed",
	"overdue",
	"incomplete",
	"off",
];

export type OverviewSection = {
	id: "attention" | "protected" | "off" | "filtered";
	title: string;
	items: BackupItemView[];
};

const kindRank = (kind: BackupItemKind) => BACKUP_KIND_ORDER.indexOf(kind);

const byName = (a: BackupItemView, b: BackupItemView) =>
	kindRank(a.kind) - kindRank(b.kind) || a.name.localeCompare(b.name);

/** The sections of the Overview: with a filter one section of that state, else Needs attention, Protected and Off. */
export function overviewSections(
	items: readonly BackupItemView[],
	filter: BackupItemState | null,
): OverviewSection[] {
	if (filter) {
		return [
			{
				id: "filtered",
				title: STATE_LABEL[filter],
				items: items.filter((item) => item.state === filter).sort(byName),
			},
		];
	}
	const attention = items
		.filter((item) => ATTENTION_ORDER.includes(item.state))
		.sort(
			(a, b) =>
				ATTENTION_ORDER.indexOf(a.state) - ATTENTION_ORDER.indexOf(b.state) ||
				byName(a, b),
		);
	const sections: OverviewSection[] = [
		{ id: "attention", title: "Needs attention", items: attention },
		{
			id: "protected",
			title: "Protected",
			items: items.filter((item) => item.state === "protected").sort(byName),
		},
		{
			id: "off",
			title: "Off",
			items: items.filter((item) => item.state === "off").sort(byName),
		},
	];
	return sections.filter((section) => section.items.length > 0);
}

export const KIND_LABEL: Record<BackupItemKind, string> = {
	neo: "neod itself",
	machine: "Machine",
	stack: "Docker stack",
	"host-folders": "Folders",
	"server-folders": "Folders",
	"server-project": "Compose project",
	"server-container": "Container",
	icloud: "iCloud",
};

export const KIND_ICON: Record<BackupItemKind, IconName> = {
	neo: "rocket",
	machine: "monitor",
	stack: "layers",
	"host-folders": "folder",
	"server-folders": "folder",
	"server-project": "layers",
	"server-container": "container",
	icloud: "cloud",
};

/** The groups of the sidebar and the Timeline's kind filter, in order. */
export const GROUPS = [
	{ id: "neo", title: "neod" },
	{ id: "machines", title: "Machines" },
	{ id: "stacks", title: "Docker stacks" },
	{ id: "this-host", title: "This host" },
	{ id: "cloud", title: "Cloud accounts" },
] as const;

export const isServerGroup = (group: string) => group.startsWith("server:");
export const serverOfGroup = (group: string) => group.slice("server:".length);

/** The kind filters of the Timeline: the item kinds the owner knows as groups. */
export const KIND_FILTERS = [
	{ value: "all", label: "All" },
	{ value: "neo", label: "neod" },
	{ value: "machines", label: "Machines" },
	{ value: "stacks", label: "Docker stacks" },
	{ value: "this-host", label: "This host" },
	{ value: "servers", label: "Other servers" },
	{ value: "cloud", label: "Cloud" },
] as const;
export type KindFilter = (typeof KIND_FILTERS)[number]["value"];

export function inKindFilter(group: string, filter: KindFilter): boolean {
	if (filter === "all") return true;
	if (filter === "servers") return isServerGroup(group);
	return group === filter;
}

export const RESULT_FILTERS = [
	{ value: "all", label: "Any result" },
	{ value: "done", label: "Done" },
	{ value: "failed", label: "Failed" },
	{ value: "skipped", label: "Skipped" },
	{ value: "running", label: "Running" },
] as const;
export type ResultFilter = (typeof RESULT_FILTERS)[number]["value"];

/** The Timeline's result chip of a run: an interrupted run counts as failed. */
export function resultFilterOf(
	run: BackupRunView,
): Exclude<ResultFilter, "all"> {
	if (run.result === "succeeded") return "done";
	if (run.result === "failed" || run.result === "interrupted") return "failed";
	return run.result;
}

export const RESULT_LABEL: Record<Exclude<ResultFilter, "all">, string> = {
	done: "Done",
	failed: "Failed",
	skipped: "Skipped",
	running: "Running",
};

export const RESULT_BADGE: Record<Exclude<ResultFilter, "all">, BadgeKind> = {
	done: "success",
	failed: "error",
	skipped: "warn",
	running: "running",
};

export const parseKindFilter = (raw: unknown): KindFilter =>
	KIND_FILTERS.find((f) => f.value === raw)?.value ?? "all";
export const parseResultFilter = (raw: unknown): ResultFilter =>
	RESULT_FILTERS.find((f) => f.value === raw)?.value ?? "all";

// ---- the 4-week strip ----

export type StripWeek = StripCell[];

/** 28 cells, oldest first, as four weeks of seven. */
export function stripWeeks(cells: readonly StripCell[]): StripWeek[] {
	const weeks: StripWeek[] = [];
	for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
	return weeks;
}

export const STRIP_CELL_LABEL: Record<StripCell, string> = {
	done: "backed up",
	failed: "failed",
	skipped: "skipped",
	none: "not planned",
	running: "running",
};

/** A sentence for assistive technology: how many days of the four weeks were backed up, failed or skipped. */
export function stripSummary(cells: readonly StripCell[]): string {
	const count = (cell: StripCell) => cells.filter((c) => c === cell).length;
	const parts = [
		`${count("done")} backed up`,
		`${count("failed")} failed`,
		`${count("skipped")} skipped`,
	];
	return `The last four weeks: ${parts.join(", ")}`;
}

// ---- schedules in words ----

export const DAY_NAME: Record<Weekday, string> = {
	mon: "Mon",
	tue: "Tue",
	wed: "Wed",
	thu: "Thu",
	fri: "Fri",
	sat: "Sat",
	sun: "Sun",
};

export function daysWords(days: readonly Weekday[]): string {
	if (days.length === 0 || days.length === 7) return "Every day";
	return WEEKDAYS.filter((d) => days.includes(d))
		.map((d) => DAY_NAME[d])
		.join(", ");
}

export function keepWords(retention: RetentionPolicy): string {
	return `keeps ${retention.daily} daily, ${retention.weekly} weekly, ${retention.monthly} monthly`;
}

/** "Daily 02:30 · keeps 7 daily, 4 weekly, 6 monthly", or "Off" while the schedule is off. */
export function scheduleLine(
	schedule: ItemSchedule,
	enabled: boolean,
	kind?: BackupItemKind,
): string {
	if (!enabled) return "Off: backups happen only when you start them";
	const days = daysWords(schedule.days);
	const when = days === "Every day" ? "Daily" : days;
	// the iCloud archive deletes nothing: it has no retention
	const keeps = kind === "icloud" ? "" : ` · ${keepWords(schedule.retention)}`;
	return `${when} ${formatClock(schedule.at)}${keeps}`;
}

const DAY_MS = 86_400_000;

/** A short day name for a timeline: Today, Yesterday, then the date. */
export function dayWord(
	at: number,
	now: number,
	timeZone: string | undefined,
): string {
	const key = (ms: number) => dayKey(ms, timeZone);
	if (key(at) === key(now)) return "Today";
	if (key(at) === key(now - DAY_MS)) return "Yesterday";
	return formatShortDate(at, timeZone);
}

/** The day of an instant in the host's time zone, as text: the key runs are grouped by (one value per day). */
export function dayKey(at: number, timeZone: string | undefined): string {
	return formatDate(at, timeZone);
}

export type RunDay<R extends { startedAt: number }> = {
	key: string;
	at: number;
	runs: R[];
};

/** Runs by day, newest first (the input is newest first already). */
export function groupByDay<R extends { startedAt: number }>(
	runs: readonly R[],
	timeZone: string | undefined,
): RunDay<R>[] {
	const days: RunDay<R>[] = [];
	for (const run of runs) {
		const key = dayKey(run.startedAt, timeZone);
		let day = days[days.length - 1];
		if (!day || day.key !== key) {
			day = { key, at: run.startedAt, runs: [] };
			days.push(day);
		}
		day.runs.push(run);
	}
	return days;
}

/** Number of days shown at first in the Timeline; "Show earlier days" shows the rest. */
export const TIMELINE_FIRST_DAYS = 14;

export const plural = (n: number, one: string, many = `${one}s`) =>
	`${n} ${n === 1 ? one : many}`;

/** The hint beside every "space used" number. */
export const SPACE_HINT =
	"Data shared with other items is counted for each of them";

/** "12 GB · 7 backups kept": an item's space used in the repository; "—" while it is not measured, never 0. */
export function spaceWords(
	bytes: number | null | undefined,
	backups?: number,
): string {
	const size = bytes ? formatBytes(bytes) : "—";
	return backups === undefined
		? size
		: `${size} · ${plural(backups, "backup")} kept`;
}

/** What "Back up everything" says once the server has answered: the first item starts, the rest follow one after the other. */
export function runAllText(result: { started: number; queued: number }) {
	if (result.started === 0)
		return result.queued > 0
			? `A backup run is going already, ${result.queued} more follow`
			: "Nothing was due to start";
	return result.queued > 0
		? `Backing up ${plural(result.started, "item")} now, ${result.queued} more follow`
		: `Backing up ${plural(result.started, "item")}`;
}
