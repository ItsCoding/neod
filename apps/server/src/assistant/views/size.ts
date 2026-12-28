import type { ResultPair, ToolResultView } from "@neo/shared";

// The sizes of a card are read by a person: "8192 MiB" is "8 GB" there. The text the model reads keeps what the tool wrote.

const UNITS = ["KB", "MB", "GB", "TB"];
/** A size standing by itself, so that no number inside a name is touched. */
const SIZE = /(?<=^|[\s(])(\d+(?:\.\d+)?) (KiB|MiB|GiB|TiB)(?=$|[\s,;)])/g;

export function said(text: string): string {
	return text.replace(SIZE, (_, count: string, unit: string) => {
		let value = Number(count);
		let at = ["KiB", "MiB", "GiB", "TiB"].indexOf(unit);
		while (value >= 1024 && at < UNITS.length - 1) {
			value /= 1024;
			at++;
		}
		return `${Number(value.toFixed(1))} ${UNITS[at]}`;
	});
}

/** The columns that hold sizes. */
const SIZE_COLUMNS = new Set(["Details", "Disk", "Memory", "Size"]);

const pairs = (all: ResultPair[]): ResultPair[] =>
	all.map((pair) => ({
		...pair,
		...(pair.value !== undefined && { value: said(pair.value) }),
		...(pair.pairs && { pairs: pairs(pair.pairs) }),
	}));

export function readableSizes(view: ToolResultView): ToolResultView {
	if (view.kind === "pairs") return { ...view, pairs: pairs(view.pairs) };
	if (view.kind !== "list") return view;
	const sized = view.columns.map((column) => SIZE_COLUMNS.has(column));
	return {
		...view,
		rows: view.rows.map((row) =>
			row.map((cell, at) => (sized[at] ? said(cell) : cell)),
		),
	};
}
