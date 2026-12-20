import type { ThreadItem } from "@neo/server";
import "./cards/builtin";
import { cardFor } from "./cards/registry";

/** A query shorter than this finds nothing: one letter matches almost every row. */
export const SEARCH_MIN = 2;
/** The most pages of older rows one press of "Search older messages" reads. */
export const SEARCH_OLDER_PAGES = 10;

function targetOf(item: Extract<ThreadItem, { kind: "tool-call" }>): string {
	try {
		return cardFor(item.name).target(item) ?? "";
	} catch {
		return "";
	}
}

const cache = new WeakMap<ThreadItem, string>();

function build(item: ThreadItem): string {
	switch (item.kind) {
		case "user-message":
		case "assistant-text":
		case "assistant-thinking":
			return item.text;
		case "local-command":
			return `${item.command} ${item.args}`;
		case "local-command-output":
			return item.text;
		case "tool-call": {
			const view = item.result?.view;
			return [
				item.name,
				targetOf(item),
				item.result?.text ?? "",
				view?.stdout ?? "",
				view?.stderr ?? "",
			].join("\n");
		}
		default:
			return "";
	}
}

/** What a row is searched by: its text, a command and its output, a tool's name, target and result. Lower-cased. */
export function itemSearchText(item: ThreadItem): string {
	const known = cache.get(item);
	if (known !== undefined) return known;
	const text = build(item).toLowerCase();
	cache.set(item, text);
	return text;
}

/** The ids of the rows that hold the query, in thread order. A plain case-insensitive substring, never a pattern. */
export function searchItems(
	items: readonly ThreadItem[],
	query: string,
): string[] {
	const needle = query.trim().toLowerCase();
	if (needle.length < SEARCH_MIN) return [];
	return items
		.filter((item) => itemSearchText(item).includes(needle))
		.map((item) => item.id);
}
