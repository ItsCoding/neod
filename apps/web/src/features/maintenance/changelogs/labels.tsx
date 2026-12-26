import type {
	ChangelogReport,
	ChangelogSchedule,
	ChangelogVerdict,
} from "@neo/shared";
import { Badge, type BadgeKind } from "@/components/ui/badge";
import { formatClock, formatDate } from "@/lib/format";

const RISK: Record<ChangelogVerdict, { kind: BadgeKind; label: string }> = {
	high: { kind: "error", label: "High" },
	medium: { kind: "warn", label: "Medium" },
	low: { kind: "info", label: "Low" },
	none: { kind: "neutral", label: "None" },
	unknown: { kind: "outline", label: "Unknown" },
};

/** The risk of a report as a chip: the model's four words, or "Unknown" when there is no verdict. */
export function RiskChip({ risk }: { risk: ChangelogVerdict }) {
	const { kind, label } = RISK[risk];
	return <Badge kind={kind}>{label}</Badge>;
}

/** The chip of an Overview row: "Changelog: high risk". Reports without a verdict show none. */
export function riskWords(risk: ChangelogVerdict): string {
	return risk === "unknown" ? "no verdict" : `${risk} risk`;
}

/** "$0.07"; under a cent "<$0.01"; nothing at all "$0". */
export function usdText(micros: number): string {
	if (micros <= 0) return "$0";
	const cents = Math.round(micros / 10_000);
	if (cents < 1) return "<$0.01";
	return `$${(cents / 100).toFixed(2)}`;
}

/** An estimate is rounded up to the cent: "about $0.40". */
export function estimateText(micros: number): string {
	if (micros <= 0) return "$0";
	return `about $${(Math.ceil(micros / 10_000) / 100).toFixed(2)}`;
}

/** "claude-sonnet-5-5" as "Sonnet 5.5". */
export function modelLabel(model: string): string {
	const m = /^claude-(opus|sonnet|haiku)-(\d+)-(\d+)$/.exec(model);
	return m
		? `${(m[1] ?? "").replace(/^./, (c) => c.toUpperCase())} ${m[2]}.${m[3]}`
		: model;
}

export function dayText(at: number): string {
	return formatDate(at);
}

const WEEKDAY: Record<ChangelogSchedule["weekday"], string> = {
	mon: "Monday",
	tue: "Tuesday",
	wed: "Wednesday",
	thu: "Thursday",
	fri: "Friday",
	sat: "Saturday",
	sun: "Sunday",
};
export const WEEKDAY_OPTIONS = (
	Object.keys(WEEKDAY) as ChangelogSchedule["weekday"][]
).map((value) => ({ value, label: WEEKDAY[value] }));

/** "Weekly on Sunday 06:00 · next run in 3 days" or "The weekly check is off". */
export function scheduleLine(
	schedule: ChangelogSchedule,
	nextRunAt: number | null,
	now = Date.now(),
): string {
	if (!schedule.enabled) return "The weekly check is off";
	const base = `Weekly on ${WEEKDAY[schedule.weekday]} ${formatClock(schedule.time)}`;
	if (nextRunAt === null) return base;
	const hours = Math.round((nextRunAt - now) / 3_600_000);
	const next =
		hours < 1
			? "next run within the hour"
			: hours < 48
				? `next run in ${hours} h`
				: `next run in ${Math.round(hours / 24)} days`;
	return `${base} · ${next}`;
}

/** "Read 3 changelogs + 1 web search" for the footer of a report. */
export function readText(
	r: Pick<ChangelogReport, "read" | "webSearches" | "webFetches">,
): string {
	const parts = [
		`Read ${r.read.items} changelog${r.read.items === 1 ? "" : "s"}`,
	];
	if (r.webSearches > 0)
		parts.push(`${r.webSearches} web search${r.webSearches === 1 ? "" : "es"}`);
	if (r.webFetches > 0)
		parts.push(`${r.webFetches} page${r.webFetches === 1 ? "" : "s"} fetched`);
	return parts.join(" + ");
}
