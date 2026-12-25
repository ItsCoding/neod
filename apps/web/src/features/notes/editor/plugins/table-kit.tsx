import {
	TableCellHeaderPlugin,
	TableCellPlugin,
	TablePlugin,
	TableRowPlugin,
} from "@platejs/table/react";
import { guarded } from "@/features/notes/editor/ui/guard";

import {
	TableCellElement,
	TableCellHeaderElement,
	TableElement,
	TableRowElement,
} from "@/features/notes/editor/ui/table-node";

export const TableKit = [
	TablePlugin.withComponent(guarded(TableElement)),
	TableRowPlugin.withComponent(TableRowElement),
	TableCellPlugin.withComponent(TableCellElement),
	TableCellHeaderPlugin.withComponent(TableCellHeaderElement),
];
