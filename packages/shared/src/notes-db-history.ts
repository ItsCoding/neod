import { sameJson } from "./notes-db-apply.js";
import type { DbColumn, DbSchema, DbView } from "./notes-db-types.js";

// What happened to the columns and views of a database since a kept state of them, in words. Types and settings that only
// a later neod knows are named, never guessed. Pure.

const TYPE_WORDS: Record<string, string> = {
	text: "text",
	number: "a number",
	checkbox: "a checkbox",
	date: "a date",
	choice: "a choice",
	choices: "several choices",
	link: "a link",
	file: "a file",
	page: "a page",
	thing: "a thing of the server",
	status: "a status",
};

const typeWords = (type: string): string =>
	Object.hasOwn(TYPE_WORDS, type)
		? (TYPE_WORDS[type] as string)
		: "of a type a newer neod has";

const VIEW_PARTS: [key: string, words: string][] = [
	["kind", "kind"],
	["filter", "filter"],
	["sorts", "sorting"],
	["groupBy", "grouping"],
	["hidden", "hidden columns"],
	["order", "column order"],
	["widths", "column widths"],
	["sums", "sums"],
];
/** Folding a group or choosing a month is looking, not changing. */
const VIEW_LOOKING = ["collapsed", "period", "showDone"];

const ROLE_WORDS: Record<string, string> = {
	done: "Which column says done changed",
	due: "Which column is the due date changed",
	reminder: "Which column is the reminder changed",
};

const list = (words: readonly string[]) =>
	words.length < 2
		? words.join("")
		: `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;

/** The keys of either whose values differ. */
function differing(a: object, b: object, ignore: readonly string[]): string[] {
	const x = a as Record<string, unknown>;
	const y = b as Record<string, unknown>;
	return [...new Set([...Object.keys(x), ...Object.keys(y)])].filter(
		(key) => !ignore.includes(key) && !sameJson(x[key] ?? null, y[key] ?? null),
	);
}

/** Whether what both have comes in another order. */
function reordered(a: readonly string[], b: readonly string[]): boolean {
	const inB = new Set(b);
	const inA = new Set(a);
	return !sameJson(
		a.filter((id) => inB.has(id)),
		b.filter((id) => inA.has(id)),
	);
}

/** A column that changed its type has a new id: every place that named the old one names the new one. */
function follow<T>(value: T, ids: ReadonlyMap<string, string>): T {
	if (ids.size === 0) return value;
	const walk = (at: unknown): unknown => {
		if (typeof at === "string") return ids.get(at) ?? at;
		if (Array.isArray(at)) return at.map(walk);
		if (at === null || typeof at !== "object") return at;
		return Object.fromEntries(
			Object.entries(at).map(([key, item]) => [
				ids.get(key) ?? key,
				walk(item),
			]),
		);
	};
	return walk(value) as T;
}

function optionChanges(before: DbColumn, now: DbColumn): string[] {
	const was = before.options ?? [];
	const is = now.options ?? [];
	const said: string[] = [];
	let colours = false;
	for (const option of was) {
		const next = is.find((o) => o.id === option.id);
		if (!next) {
			said.push(`Choice “${option.name}” was removed from ${now.name}`);
			continue;
		}
		if (next.name !== option.name)
			said.push(
				`Choice “${option.name}” of ${now.name} was renamed to “${next.name}”`,
			);
		if (next.colour !== option.colour) colours = true;
	}
	for (const option of is)
		if (!was.some((o) => o.id === option.id))
			said.push(`Choice “${option.name}” was added to ${now.name}`);
	if (colours) said.push(`Colours of the choices of ${now.name} changed`);
	if (
		reordered(
			was.map((o) => o.id),
			is.map((o) => o.id),
		)
	)
		said.push(`Choices of ${now.name} were put in another order`);
	return said;
}

/** One line per change, as seen from `before`: what happened until `now`. Empty when they are the same. */
export function notesDbSchemaChanges(
	before: DbSchema,
	now: DbSchema,
): string[] {
	const said: string[] = [];
	const nowIds = new Set(now.columns.map((c) => c.id));
	const wasIds = new Set(before.columns.map((c) => c.id));
	const added = now.columns.filter((c) => !wasIds.has(c.id));
	/** Old id to new id of a column whose type changed: gone and come under one name. */
	const retyped = new Map<string, string>();
	for (const column of before.columns) {
		if (nowIds.has(column.id)) continue;
		const at = added.findIndex(
			(c) => c.name === column.name && c.type !== column.type,
		);
		const [next] = at < 0 ? [] : added.splice(at, 1);
		if (next) retyped.set(column.id, next.id);
	}

	if (before.titleName !== now.titleName)
		said.push(`The first column was called “${before.titleName}”`);
	for (const column of before.columns) {
		const next = now.columns.find(
			(c) => c.id === (retyped.get(column.id) ?? column.id),
		);
		if (!next) {
			said.push(`Column “${column.name}” was deleted`);
			continue;
		}
		if (next.type !== column.type) {
			said.push(`“${column.name}” was ${typeWords(column.type)}`);
			continue;
		}
		if (next.name !== column.name)
			said.push(`Column “${column.name}” was renamed to “${next.name}”`);
		const choices = column.type === "choice" || column.type === "choices";
		if (choices) said.push(...optionChanges(column, next));
		const other = differing(follow(column, retyped), next, [
			"id",
			"name",
			"type",
			...(choices ? ["options"] : []),
		]);
		if (other.length) said.push(`Settings of “${next.name}” changed`);
	}
	for (const column of added) said.push(`Column “${column.name}” was added`);
	if (
		reordered(
			before.columns.map((c) => retyped.get(c.id) ?? c.id),
			now.columns.map((c) => c.id),
		)
	)
		said.push("Columns were put in another order");

	for (const view of before.views) {
		const next = now.views.find((v) => v.id === view.id);
		if (!next) {
			said.push(`View “${view.name}” was deleted`);
			continue;
		}
		if (next.name !== view.name)
			said.push(`View “${view.name}” was renamed to “${next.name}”`);
		const keys = differing(follow<DbView>(view, retyped), next, [
			"id",
			"name",
			...VIEW_LOOKING,
		]);
		if (keys.length === 0) continue;
		const parts = VIEW_PARTS.filter(([key]) => keys.includes(key));
		const unknown = keys.some((k) => !VIEW_PARTS.some(([key]) => key === k));
		const words = [
			...parts.map(([, word]) => word),
			...(unknown ? [parts.length ? "other settings" : "settings"] : []),
		];
		said.push(`View “${next.name}”: ${list(words)} changed`);
	}
	for (const view of now.views)
		if (!before.views.some((v) => v.id === view.id))
			said.push(`View “${view.name}” was added`);
	if (
		reordered(
			before.views.map((v) => v.id),
			now.views.map((v) => v.id),
		)
	)
		said.push("Views were put in another order");

	const roles = differing(follow(before.roles, retyped), now.roles, []);
	for (const role of roles)
		said.push(
			Object.hasOwn(ROLE_WORDS, role)
				? (ROLE_WORDS[role] as string)
				: "Other settings changed",
		);
	if (differing(before, now, ["titleName", "columns", "views", "roles"]).length)
		said.push("Other settings changed");
	return [...new Set(said)];
}
