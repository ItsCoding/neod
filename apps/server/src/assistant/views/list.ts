// The tables of the list tools. A row is handed by the tool from the data it wrote the line from: a name from outside may hold
// the sign a line is put together with, so nothing is read back out of one. A row is taken only where the result's text has
// its line unchanged and the line holds its cells, so a table says nothing the text did not; every other line stays a note.
import type { ToolResultView } from "@neo/shared";
import type { ToolResult } from "../registry.js";
import { linesOf, marked, noted, unfenced } from "./text.js";

/** A line of a list and its cells, in the order of the list's columns. */
export interface TableRow {
	line: string;
	cells: string[];
}

export interface Table {
	/** Only for a list whose columns are not the same in every call. */
	columns?: string[];
	rows: TableRow[];
}

/** A row of a list; a line break in a name would cut the row in two, so none is let into one. */
export const tableRow = (line: string, ...cells: string[]): TableRow => {
	const one = (text: string) => text.replace(/[\r\n]+/g, " ");
	return { line: one(line), cells: cells.map(one) };
};

/**
 * A list tool's result with the rows its text was made of: `answer` hands them over as it writes them, and gets their
 * lines back.
 */
export async function tabled(
	answer: (
		hand: (rows: TableRow[], columns?: string[]) => string[],
	) => Promise<ToolResult>,
): Promise<ToolResult> {
	const table: Table = { rows: [] };
	const result = await answer((rows, columns) => {
		table.rows.push(...rows);
		if (columns) table.columns = columns;
		return rows.map((row) => row.line);
	});
	return { ...result, facts: { ...result.facts, table } };
}

const COLUMNS: Record<string, string[]> = {
	activity_query: ["Time", "Level", "Kind", "What"],
	agent_files_list: ["Name", "Size", "By", "Changed"],
	attention_list: ["Level", "What", "Detail"],
	containers_list: ["Name", "State", "Stack", "Image", "Memory", "Note"],
	disk_usage: ["Path", "Size"],
	files_list: ["Name", "Size", "Note"],
	files_status: ["File"],
	image_projects_list: ["Name", "Details"],
	images_list: ["Image", "Size", "Used by", "Note"],
	iso_list: ["Name", "Kind", "Size", "Used by", "Note"],
	jobs_list: ["Job", "State", "Progress", "Target", "Message"],
	lan_devices_list: ["Name", "Maker", "Address", "MAC", "State", "Note"],
	machines_list: ["Name", "State", "CPU", "Memory", "Disk", "Address", "Note"],
	memory_timeline: ["Entry"],
	networks_list: ["Name", "Driver", "Subnet", "Stack", "Containers", "Note"],
	stacks_list: ["Name", "State", "Containers", "Last deploy", "Note"],
	volumes_list: ["Name", "Driver", "Size", "Stack", "Use", "Note"],
};

/** The lists of one column, whose line is the row: nothing is cut apart. */
const WHOLE: Record<string, (line: string) => string | undefined> = {
	files_status: (line) => /^- (.*)$/.exec(line)?.[1],
	memory_timeline: (line) =>
		/^\d{4}-\d\d-\d\d\b/.test(line) ? line : undefined,
};

const list = (
	columns: string[],
	rows: string[][],
	notes: string[],
): ToolResultView => ({ kind: "list", columns, rows, ...noted(notes) });

/** `app_list` answers in JSON. */
function apps(text: string): ToolResultView | undefined {
	try {
		const found = (JSON.parse(text) as { apps?: unknown }).apps;
		if (!Array.isArray(found)) return undefined;
		return list(
			["Name", "Address", "Route"],
			found.map((app: Record<string, unknown>) => [
				String(app.name ?? ""),
				String(app.host ?? ""),
				String(app.route ?? ""),
			]),
			[],
		);
	} catch {
		return undefined;
	}
}

/** The rows handed for a line, one for each time the text has it. A cell of several notes is looked for note by note. */
function handed(rows: readonly TableRow[]) {
	const by = new Map<string, string[][]>();
	for (const { line, cells } of rows) {
		const held = cells.every((cell) =>
			cell.split(", ").every((part) => line.includes(part)),
		);
		if (!held) continue;
		const same = by.get(line);
		if (same) same.push(cells);
		else by.set(line, [cells]);
	}
	return (line: string) => by.get(line)?.shift();
}

/** The view of a list tool's result, or undefined for a tool with no table. */
export function listView(
	tool: string,
	text: string,
	table?: Table,
): ToolResultView | undefined {
	if (tool === "app_list") return apps(text);
	const columns = table?.columns ?? COLUMNS[tool];
	if (!columns) return undefined;
	const files =
		tool === "agent_files_list" ? marked(text, "agent-files") : undefined;
	const lines =
		files?.inside ??
		(tool === "memory_timeline" ? unfenced(text) : linesOf(text));
	// a series names its columns in its first line, which is no row
	const head = table?.columns?.join(" | ");
	const of = handed(table?.rows ?? []);
	const whole = WHOLE[tool];
	const rows: string[][] = [];
	const notes = files ? [...files.around] : [];
	for (const [at, line] of lines.entries()) {
		if (line === "" || (at === 0 && line === head)) continue;
		const one = whole?.(line);
		const row = one === undefined ? of(line) : [one];
		if (row) rows.push(row);
		else notes.push(line);
	}
	// the facts of the system are sentences, no table
	if (tool === "activity_query" && rows.length === 0 && !text.startsWith("No "))
		return undefined;
	return list(columns, rows, notes);
}
