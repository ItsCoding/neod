// Which values a card of a board and a line of a to-do list say.
import type { DbColumn, DbEntry } from "@neo/shared";
import { statusThing } from "../../things/source";
import type { CellContext } from "../CellValue";
import { isShownType } from "../model";

/** Whether there is something to say under this column: no empty text, list or tick, no choice that is gone. */
export function filled(
	entry: DbEntry,
	column: DbColumn,
	context: CellContext,
): boolean {
	if (!isShownType(column.type)) return false;
	if (column.type === "status")
		return statusThing(context.schema, entry, column) !== null;
	const value = entry.values[column.id];
	if (column.type === "checkbox") return value === true;
	if (column.type === "choice")
		return !!column.options?.some((o) => o.id === value);
	if (Array.isArray(value)) return value.length > 0;
	return value !== undefined && value !== null && value !== "";
}
