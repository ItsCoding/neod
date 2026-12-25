import type {
	MemoryComputer,
	MemoryConversation,
	MemoryPlatform,
	MemoryProjectComputer,
	MemoryProjectSummary,
	MemorySearchConversation,
	MemoryViewRow,
} from "@neo/shared";
import { importSourceOf } from "@neo/shared";
import type { IconName } from "@/components/icons";
import type { BadgeKind } from "@/components/ui/badge";

// What the Memory app works out from the server's answers. No React here.

const DAY_MS = 86_400_000;

/** "none": no computer sends to it, as of imported chats or a claude-mem project without a folder. */
export type ShownAnswer = "yes" | "facts" | "no" | "waiting" | "none";

export const ANSWERS: Record<ShownAnswer, { label: string; badge: BadgeKind }> =
	{
		yes: { label: "Yes", badge: "success" },
		facts: { label: "Only facts", badge: "info" },
		no: { label: "No", badge: "neutral" },
		waiting: { label: "Waiting for your answer", badge: "warn" },
		none: { label: "No computer", badge: "neutral" },
	};

/** "Ask later" in Claude Code is no answer yet. */
export const shownAnswer = (
	answer: MemoryProjectComputer["answer"],
): ShownAnswer => (answer === null || answer === "later" ? "waiting" : answer);

export const UNKNOWN_COMPUTER = "a removed computer";
export type Names = ReadonlyMap<string, string>;
/** Imported web chats stand under the name of their service, which is no computer. */
const SERVICES = { chatgpt: "ChatGPT", "claude-web": "claude.ai" };
export const nameOf = (names: Names, device: string) => {
	const service = importSourceOf(device);
	return service ? SERVICES[service] : (names.get(device) ?? UNKNOWN_COMPUTER);
};

/** A project in one line: its strongest answer, what differs from it, and who it is from. */
export function summarize(project: MemoryProjectSummary, names: Names) {
	const answers = project.computers.map((c) => shownAnswer(c.answer));
	const main: ShownAnswer =
		answers.length === 0
			? "none"
			: ((["waiting", "yes", "facts", "no"] as const).find((a) =>
					answers.includes(a),
				) ?? "no");
	return {
		main,
		note: project.computers
			.filter((c) => shownAnswer(c.answer) !== main)
			.map(
				(c) =>
					`${ANSWERS[shownAnswer(c.answer)].label} on ${nameOf(names, c.device)}`,
			)
			.join(", "),
		computers: project.computers.map((c) => nameOf(names, c.device)),
	};
}

export const waits = (project: MemoryProjectSummary) =>
	project.computers.some((c) => shownAnswer(c.answer) === "waiting");

export const folderOf = (project: MemoryProjectSummary) =>
	project.computers.find((c) => c.folder !== null)?.folder ?? null;

/** Before a Yes neod knows the folder's name and nothing else. */
export const isNameOnly = (project: MemoryProjectSummary) =>
	folderOf(project) === null &&
	project.repository === null &&
	project.sessions === 0;

export const plural = (n: number, one: string, many = `${one}s`) =>
	`${n.toLocaleString("en-GB")} ${n === 1 ? one : many}`;

/** The toast after a deletion. */
export const deletedWords = (size: { sessions: number; facts?: number }) =>
	`Deleted ${plural(size.sessions, "session")}${size.facts === undefined ? "" : ` and ${plural(size.facts, "fact")}`}`;

/** "0 MB", "640 KB", "2.1 MB", "240 MB", "1.2 GB". */
export function memorySize(bytes: number): string {
	if (bytes <= 0) return "0 MB";
	if (bytes < 1_000_000) return `${Math.max(1, Math.round(bytes / 1000))} KB`;
	const mb = bytes / 1_000_000;
	if (mb >= 1000) return `${(mb / 1000).toFixed(1)} GB`;
	return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

export const computerIcon = (platform: MemoryPlatform): IconName =>
	platform === "linux" ? "server" : "laptop";

export function computerState(computer: MemoryComputer, now: number) {
	const seen = computer.lastSeenAt ?? computer.createdAt;
	const days = Math.floor((now - seen) / DAY_MS);
	return days >= 2
		? { warn: true, text: `Not seen for ${days} days` }
		: { warn: false, text: "Connected" };
}

// -------------------------------------------------------------------------------------------------------------- conversations

export type ChangeLine = { kind: "add" | "del" | "plain"; text: string };

/**
 * A change as a computer sends it: replaced parts as `--- before` / `+++ after`, anything else (a written file, a notebook
 * cell) is what the file holds now.
 */
export function parseChange(text: string) {
	const replaced = text.startsWith("--- before\n");
	const lines: ChangeLine[] = [];
	let kind: ChangeLine["kind"] = "add";
	const parts = text.split("\n");
	if (parts.length > 1 && parts.at(-1) === "") parts.pop();
	for (const line of parts) {
		if (replaced && line === "--- before") kind = "del";
		else if (replaced && line === "+++ after") kind = "add";
		else lines.push({ kind, text: line });
	}
	return {
		lines,
		added: lines.filter((l) => l.kind === "add").length,
		removed: lines.filter((l) => l.kind === "del").length,
	};
}

/** What a `read` row names: files, or the search that was run. */
export function readNames(row: MemoryViewRow): string[] {
	const { text, file } = row;
	if (text === "") return file ? [file] : [];
	if (/^(?:Grep|Glob|WebFetch|WebSearch): |^mcp__/.test(text))
		return file ? [text, file] : [text];
	const lines = text.split("\n");
	return file && lines.length > 1 && lines[0] === file ? lines : [text];
}

export type ConversationItem =
	{ type: "row"; row: MemoryViewRow } | { type: "read"; rows: MemoryViewRow[] };

export function groupRows(rows: readonly MemoryViewRow[]): ConversationItem[] {
	const items: ConversationItem[] = [];
	for (const row of rows) {
		const last = items.at(-1);
		if (row.kind !== "read") items.push({ type: "row", row });
		else if (last?.type === "read") last.rows.push(row);
		else items.push({ type: "read", rows: [row] });
	}
	return items;
}

export type FetchFrom = (from: number) => Promise<MemoryConversation>;

/** Rows shown above the found one. */
const LEAD = 30;
/** How far back one "Show earlier messages" reaches. */
export const PAGE_BACK = 200;

/** The page that holds row `at`, with a little before it where the server's page reaches that far. */
export async function loadAround(
	fetch: FetchFrom,
	at: number,
): Promise<MemoryConversation> {
	const from = Math.max(1, at - LEAD);
	const page = await fetch(from);
	return page.next !== null && page.next <= at ? fetch(at) : page;
}

/** Every row from `from` up to, not including, `until`: the server's pages may be shorter than asked. */
export async function loadRange(
	fetch: FetchFrom,
	from: number,
	until: number,
): Promise<MemoryConversation> {
	let page = await fetch(from);
	const rows = [...page.rows];
	while (page.next !== null && page.next < until) {
		page = await fetch(page.next);
		if (page.rows.length === 0) break;
		rows.push(...page.rows);
	}
	return {
		...page,
		rows: rows.filter((r) => r.number < until),
		next: until,
	};
}

// --------------------------------------------------------------------------------------------------------------------- search

export const numberOf = (address: string) =>
	Number(address.slice(address.indexOf("/") + 1));

export const matchCount = (
	conversations: readonly MemorySearchConversation[],
) => conversations.reduce((n, c) => n + 1 + c.more.length, 0);

/** The rows of a conversation that matched, in the order they happened. */
export const matchNumbers = (found: MemorySearchConversation) =>
	[
		...new Set([found.best, ...found.more].map((p) => numberOf(p.address))),
	].sort((a, b) => a - b);

export type TimeFilter = "" | "7" | "30" | "365";

export const TIME_OPTIONS: [TimeFilter, string][] = [
	["", "Any time"],
	["7", "Last 7 days"],
	["30", "Last 30 days"],
	["365", "Last 12 months"],
];

export const sinceFor = (days: TimeFilter, now: number) =>
	days === "" ? undefined : now - Number(days) * DAY_MS;
