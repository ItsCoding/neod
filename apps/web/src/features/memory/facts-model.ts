import {
	type MemoryFactKind,
	memoryFactTold,
	removeSecrets,
} from "@neo/shared";
import type { IconName } from "@/components/icons";
import type { BadgeKind } from "@/components/ui/badge";
import { formatDate, formatTime } from "@/lib/format";
import type { FactRow, HowSure } from "./facts-api";
import { plural } from "./model";

// What the facts screens work out from a fact. No React here.

export const KINDS: Record<MemoryFactKind, string> = {
	decision: "Decision",
	preference: "Preference",
	lesson: "Lesson",
	open: "Open end",
	fact: "Fact",
};

export const FACT_ICON: IconName = "diamond";

export const LEVELS: Record<HowSure, { label: string; badge: BadgeKind }> = {
	said: { label: "You said", badge: "success" },
	seen: { label: "Seen in a session", badge: "info" },
	guess: { label: "Guess", badge: "neutral" },
};

/** The one place that decides which of the three labels a fact has. */
export function howSure(fact: FactRow): HowSure {
	if (memoryFactTold(fact.level)) return "said";
	return fact.level === "seen" ? "seen" : "guess";
}

export function levelWhy(fact: FactRow): string {
	if (fact.level === "owner") return "You wrote this in neod.";
	if (fact.level === "said") return "neod took this from your own words.";
	return fact.level === "seen"
		? "neod found the sentence, but could not take it as your own words."
		: "neod worked it out. No sentence says it.";
}

export const toldAtStart = (fact: FactRow) =>
	fact.state === "current" &&
	memoryFactTold(fact.level) &&
	fact.project !== null;

export function tellLine(fact: FactRow): string {
	if (toldAtStart(fact))
		return "Claude is told this at the start of a session in this project.";
	if (fact.state !== "current")
		return "Claude is not told this. Search can still find it in the history.";
	if (fact.project === null)
		return "It belongs to no project, so Claude Code is not told this. The Assistant knows it.";
	if (fact.level === "seen")
		return "Claude is not told this at the start of a session until you confirm it, because neod could not make sure you said it.";
	return "Claude is not told this at the start. Search finds it, marked as not said by you.";
}

export function sourceShort(fact: FactRow): string {
	if (fact.source.type === "session" && !fact.source.stored)
		return "Conversation not kept";
	if (fact.origin === "app") return "You wrote it";
	if (fact.origin === "note") return "From the Assistant’s notes";
	if (fact.origin === "assistant") return "Told to the Assistant";
	if (fact.origin === "chat") return "Assistant chat";
	if (fact.origin === "command") return "/neo-remember";
	if (fact.sourceTitle === null) return "Conversation no longer kept";
	return fact.sourceTitle ?? "From a conversation";
}

/** Why it waits for the owner, or null. */
export function doubtOf(fact: FactRow): "contradicts" | "permission" | null {
	if (fact.state !== "current") return null;
	return fact.doubt ?? (fact.contradicts ? "contradicts" : null);
}

export function doubtText(fact: FactRow): string {
	if (doubtOf(fact) === "permission")
		return "It is not from you, and it asks for a permission.";
	return !memoryFactTold(fact.level)
		? "It says the opposite of something you wrote. Nothing you said supports it."
		: "It says the opposite of something you wrote.";
}

/** The chain around `fact`, the newest first. */
export function historyOf(
	fact: FactRow,
	history: readonly FactRow[],
): FactRow[] {
	const byId = new Map([...history, fact].map((f) => [f.id, f]));
	const seen = new Set<string>();
	let newest = fact;
	while (newest.replacedBy && !seen.has(newest.id)) {
		seen.add(newest.id);
		const next = byId.get(newest.replacedBy);
		if (!next) break;
		newest = next;
	}
	const chain = [newest];
	const taken = new Set([newest.id]);
	let at = newest;
	while (at.replaces) {
		const before = byId.get(at.replaces);
		if (!before || taken.has(before.id)) break;
		chain.push(before);
		taken.add(before.id);
		at = before;
	}
	return chain;
}

export function historyWhen(fact: FactRow): string {
	if (fact.state === "current") return `Since ${formatDate(fact.happenedAt)}`;
	const ended = formatDate(fact.endedAt ?? fact.happenedAt);
	return fact.state === "wrong"
		? `Marked wrong on ${ended}`
		: `${formatDate(fact.happenedAt)} to ${ended}`;
}

const dollars = (amount: number) =>
	amount < 1 ? `$${amount.toFixed(2)}` : `$${Math.round(amount)}`;

/** What drawing older sessions may cost, from neod's own estimate. */
export function olderCost(estimated: number, atMost: number): string {
	const high = Math.max(estimated, atMost);
	if (high < 0.01) return "less than $0.01";
	const [from, to] = [dollars(estimated), dollars(high)];
	return from === to ? `about ${to}` : `about ${from} to ${to}`;
}

export const factCount = (n: number) => plural(n, "fact");

/** "10 minutes ago", "today, 09:02" or a date. */
export function ago(at: number, now: number): string {
	const minutes = Math.floor((now - at) / 60_000);
	if (minutes < 60)
		return minutes < 2 ? "a moment ago" : `${minutes} minutes ago`;
	return new Date(at).toDateString() === new Date(now).toDateString()
		? `today, ${formatTime(at)}`
		: formatDate(at);
}

export const SECRET_REFUSED = "Not stored: it looks like a key or password.";
export const looksSecret = (text: string) => removeSecrets(text).removed > 0;
