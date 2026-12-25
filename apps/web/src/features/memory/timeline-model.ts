import type { MemoryTimelineEntry, MemoryTimelineKind } from "@neo/shared";
import { plural } from "./model";

// Days, weeks and groups of the timeline, in the browser's own time zone. Pure.

export type Entry = MemoryTimelineEntry;
export type Of<K extends Entry["kind"]> = Extract<Entry, { kind: K }>;

export interface Item {
	at: number;
	entry: Entry;
	/** What stands below a session: its commits and pull requests. */
	commits: Of<"commit">[];
	prs: Of<"pr">[];
}

const DAY_MS = 86_400_000;

const isoDay = (date: Date) =>
	`${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

export function addDays(day: string, n: number): string {
	const date = new Date(`${day}T12:00:00`);
	date.setDate(date.getDate() + n);
	return isoDay(date);
}

/** When a day begins: at the hour the day before ends. */
export function dayStart(day: string, dayEnds: number): number {
	const [year, month, date] = day.split("-").map(Number) as [
		number,
		number,
		number,
	];
	return new Date(year, month - 1, date, dayEnds).getTime();
}

const part = (day: string, options: Intl.DateTimeFormatOptions) =>
	new Date(`${day}T12:00:00`).toLocaleDateString("en-GB", options);

export const weekday = (day: string) => part(day, { weekday: "long" });
export const shortWeekday = (day: string) =>
	part(day, { weekday: "short" }).slice(0, 2);
export const dayMonth = (day: string) =>
	part(day, { day: "numeric", month: "long" });

export function rangeText(from: string, to: string): string {
	if (from.slice(0, 7) === to.slice(0, 7))
		return `${Number(from.slice(8))}–${dayMonth(to)}`;
	const short = { day: "numeric", month: "short" } as const;
	return `${part(from, short)} – ${part(to, short)}`;
}

export const clockText = (at: number) =>
	new Date(at).toLocaleTimeString("en-GB", {
		hour: "2-digit",
		minute: "2-digit",
	});

export function duration(ms: number): string {
	const minutes = Math.max(0, Math.round(ms / 60_000));
	if (minutes >= DAY_MS / 60_000) return `${Math.floor(minutes / 1440)} d`;
	if (minutes < 60) return `${minutes} min`;
	const rest = minutes % 60;
	return `${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ""}`;
}

/** "Opus 5.6" of "claude-opus-5-6"; another model keeps its own name. */
export function modelName(id: string): string {
	const found = /^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(?:\D|$)/.exec(id);
	if (!found) return id;
	const [, family = "", major, minor] = found;
	return `${family[0]?.toUpperCase()}${family.slice(1)} ${major}${minor ? `.${minor}` : ""}`;
}

/** The small print beside counted lines: a squash is a new commit, and neod has counted its parts already. */
export const SQUASH_NOTE = "A squash may count the same lines twice.";

/** This browser's time zone, told to neod with what it has to say by day. */
export const browserZone = (): string =>
	new Intl.DateTimeFormat().resolvedOptions().timeZone;

export function tokensText(n: number): string {
	if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)} M`;
	return n >= 1000 ? `${Math.round(n / 1000)} k` : `${n}`;
}

const sessionOf = (
	device: string | null,
	project: string | null,
	key: string,
) => JSON.stringify([device, project, key]);

/** Newest first. A commit Claude made and a pull request stand below their session where that is shown. */
export function group(
	entries: readonly Entry[],
	kind: MemoryTimelineKind | "",
): Item[] {
	const item = (entry: Entry): Item => ({
		at: entry.at,
		entry,
		commits: [],
		prs: [],
	});
	if (kind)
		return entries
			.filter((entry) => entry.kind === kind)
			.map(item)
			.sort((a, b) => b.at - a.at);
	const sessions = new Map<string, Item>();
	for (const entry of entries)
		if (entry.kind === "session")
			sessions.set(
				sessionOf(entry.device, entry.project, entry.key),
				item(entry),
			);
	const items = [...sessions.values()];
	for (const entry of entries) {
		if (entry.kind === "session") continue;
		const own =
			(entry.kind === "commit" && entry.byClaude) || entry.kind === "pr"
				? entry.key
					? sessions.get(sessionOf(entry.device, entry.project, entry.key))
					: undefined
				: undefined;
		if (!own) items.push(item(entry));
		else if (entry.kind === "commit") own.commits.push(entry);
		else if (entry.kind === "pr") own.prs.push(entry);
	}
	for (const found of sessions.values()) {
		found.commits.sort((a, b) => a.at - b.at);
		found.prs.sort((a, b) => a.number - b.number);
	}
	return items.sort((a, b) => b.at - a.at);
}

export interface Totals {
	sessions: number;
	commits: number;
	added: number;
	removed: number;
	prs: number;
	facts: number;
	notes: number;
	tokens: number;
}

export function totals(entries: readonly Entry[]): Totals {
	const sum: Totals = {
		sessions: 0,
		commits: 0,
		added: 0,
		removed: 0,
		prs: 0,
		facts: 0,
		notes: 0,
		tokens: 0,
	};
	const prs = new Set<string>();
	// a session stands on each day it was at work: here it is one, with the tokens of all of them
	const sessions = new Set<string>();
	for (const entry of entries) {
		if (entry.kind === "session") {
			sessions.add(sessionOf(entry.device, entry.project, entry.key));
			sum.tokens += entry.tokens;
		} else if (entry.kind === "commit") {
			sum.commits += 1;
			sum.added += entry.added;
			sum.removed += entry.removed;
		} else if (entry.kind === "pr") prs.add(`${entry.project}#${entry.number}`);
		else if (entry.kind === "fact") sum.facts += 1;
		else sum.notes += 1;
	}
	sum.sessions = sessions.size;
	sum.prs = prs.size;
	return sum;
}

export const totalLine = (t: Totals) =>
	[
		plural(t.sessions, "session"),
		plural(t.commits, "commit"),
		t.prs ? plural(t.prs, "pull request") : "",
		t.facts ? plural(t.facts, "fact") : "",
		t.notes ? plural(t.notes, "note of yours", "notes of yours") : "",
	]
		.filter(Boolean)
		.join(" · ");
