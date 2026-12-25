// What the version screens work out from the server's answers: labels, groups and the content a viewer gets. Pure.
import {
	addDays,
	type NotesVersionsSettings,
	type NoteVersionInfo,
	type NoteVersionReason,
} from "@neo/shared";
import {
	calendarDay,
	formatDate,
	formatShortDate,
	formatTime,
} from "@/lib/format";

const REASONS: Record<NoteVersionReason, string | null> = {
	edit: null,
	deletion: "Before a large deletion",
	ai: "Before an AI change of the page",
	restore: "Before a restore",
};

type Day = "today" | "yesterday" | "older";

/** `timeZone`: the server's, for the history of a database; without it, the device's. */
function dayOf(at: number, now: number, timeZone?: string): Day {
	const day = calendarDay(at, timeZone);
	const today = calendarDay(now, timeZone);
	if (day === today) return "today";
	return day === addDays(today, -1) ? "yesterday" : "older";
}

/** "18 Dec", with the year when it is not this one. */
const dateOf = (at: number, now: number, timeZone?: string) =>
	calendarDay(at, timeZone).slice(0, 4) ===
	calendarDay(now, timeZone).slice(0, 4)
		? formatShortDate(at, timeZone)
		: formatDate(at, timeZone);

const DAY_NAMES = { today: "today", yesterday: "yesterday" };

/** "Today 13:40", "Yesterday 21:30", "12 Dec 13:40": one version, said on its own. */
export function versionWhen(
	at: number,
	now: number,
	timeZone?: string,
): string {
	const day = dayOf(at, now, timeZone);
	const date =
		day === "older"
			? dateOf(at, now, timeZone)
			: DAY_NAMES[day].replace(/^./, (c) => c.toUpperCase());
	return `${date} ${formatTime(at, timeZone)}`;
}

/** The same inside a sentence: "today, 13:40", "12 Dec, 13:40". */
export function versionWhenInText(
	at: number,
	now: number,
	timeZone?: string,
): string {
	const day = dayOf(at, now, timeZone);
	const date = day === "older" ? dateOf(at, now, timeZone) : DAY_NAMES[day];
	return `${date}, ${formatTime(at, timeZone)}`;
}

export const reasonText = (reason: NoteVersionReason) => REASONS[reason];

export type VersionRow = {
	version: NoteVersionInfo;
	title: string;
	sub: string;
};
export type VersionGroup = { label: string; rows: VersionRow[] };

/** The list by day, in the order the server gave (newest first). Named versions are a group of their own. */
export function groupVersions(
	versions: readonly NoteVersionInfo[],
	now: number,
): VersionGroup[] {
	const today: NoteVersionInfo[] = [];
	const yesterday: NoteVersionInfo[] = [];
	const kept: NoteVersionInfo[] = [];
	const older: NoteVersionInfo[] = [];
	const onDate = new Map<string, number>();
	for (const version of versions) {
		const day = dayOf(version.at, now);
		if (version.name !== null) kept.push(version);
		else if (day === "today") today.push(version);
		else if (day === "yesterday") yesterday.push(version);
		else {
			older.push(version);
			const date = dateOf(version.at, now);
			onDate.set(date, (onDate.get(date) ?? 0) + 1);
		}
	}
	const row = (version: NoteVersionInfo, title: string, when?: string) => ({
		version,
		title,
		sub: [when, version.device, reasonText(version.reason)]
			.filter(Boolean)
			.join(" · "),
	});
	const byTime = (v: NoteVersionInfo) => row(v, formatTime(v.at));
	return [
		{ label: "Today", rows: today.map(byTime) },
		{ label: "Yesterday", rows: yesterday.map(byTime) },
		{
			label: "Kept by you",
			rows: kept.map((v) =>
				row(
					v,
					v.name as string,
					dayOf(v.at, now) === "older"
						? dateOf(v.at, now)
						: versionWhen(v.at, now),
				),
			),
		},
		{
			label: "Older: one per day, then one per week",
			rows: older.map((v) => {
				const date = dateOf(v.at, now);
				return row(
					v,
					(onDate.get(date) ?? 0) > 1 ? versionWhen(v.at, now) : date,
				);
			}),
		},
	].filter((group) => group.rows.length > 0);
}

/** The open page as it is now, and word when it changes. */
export type PageNow = {
	read(): unknown[];
	subscribe(listener: () => void): () => void;
};

export type ViewNode = Record<string, unknown> & {
	id?: string;
	type?: unknown;
	text?: string;
	children?: ViewNode[];
};

const isNode = (value: unknown): value is ViewNode =>
	typeof value === "object" && value !== null;

/**
 * The blocks of a kept page. The server keeps a page nothing was written on as a text outside any block, and an editor
 * cannot draw that, nor an element without any child.
 */
export function pageBlocks(content: readonly unknown[]): ViewNode[] {
	const whole = (node: ViewNode): ViewNode => {
		if (!Array.isArray(node.children)) return node;
		const children = node.children.filter(isNode).map(whole);
		return {
			...node,
			children: children.length > 0 ? children : [{ text: "" }],
		};
	};
	return content
		.filter(isNode)
		.filter((node) => Array.isArray(node.children))
		.map(whole);
}

const BLANK: ViewNode = { type: "p", children: [{ text: "" }] };

/**
 * A copy of the content for a viewer. Every element gets an id of its own (a removed and an added block of a comparison can
 * carry the same one), and the ids of the toggles are listed, so that a comparison can show them open.
 */
export function withFreshIds(content: readonly unknown[]): {
	value: ViewNode[];
	toggles: string[];
} {
	let next = 0;
	const toggles: string[] = [];
	const copy = (node: ViewNode): ViewNode => {
		if (!Array.isArray(node.children)) return { ...node };
		next += 1;
		const id = `v${next}`;
		if (node.type === "toggle") toggles.push(id);
		return { ...node, id, children: node.children.filter(isNode).map(copy) };
	};
	const value = content.filter(isNode).map(copy);
	// An editor needs at least one block.
	return { value: value.length > 0 ? value : [copy(BLANK)], toggles };
}

/** The content without the ids of its blocks: what goes to the clipboard. */
export function withoutIds(content: readonly unknown[]): ViewNode[] {
	return content.filter(isNode).map((node) => {
		// `_id` is what a paste leaves in a stored page.
		const { id: _, _id: __, ...rest } = node;
		return Array.isArray(rest.children)
			? { ...rest, children: withoutIds(rest.children) }
			: rest;
	});
}

const INLINE = new Set(["a"]);
const isBlock = (node: ViewNode) =>
	Array.isArray(node.children) &&
	!INLINE.has(node.type as string) &&
	node.neoInline !== true;

/** The text of the content, one block on a line. */
export function plainText(content: readonly unknown[]): string {
	const inline = (node: ViewNode): string =>
		typeof node.text === "string"
			? node.text
			: (node.children ?? []).map(inline).join("");
	const lines: string[] = [];
	const walk = (node: ViewNode) => {
		if (node.children?.some(isBlock)) node.children.forEach(walk);
		else lines.push(inline(node));
	};
	content.filter(isNode).forEach(walk);
	return lines.join("\n");
}

/** Does saving these settings remove versions that are kept now? */
export const lowersRetention = (
	saved: NotesVersionsSettings,
	next: NotesVersionsSettings,
) =>
	next.keepAllHours < saved.keepAllHours ||
	next.dailyDays < saved.dailyDays ||
	next.weeklyWeeks < saved.weeklyWeeks;
