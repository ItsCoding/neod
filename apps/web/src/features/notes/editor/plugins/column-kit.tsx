import { ColumnItemPlugin, ColumnPlugin } from "@platejs/layout/react";
import {
	ColumnElement,
	ColumnGroupElement,
} from "@/features/notes/editor/ui/column-node";
import { guarded } from "@/features/notes/editor/ui/guard";

export const ColumnKit = [
	ColumnPlugin.withComponent(guarded(ColumnGroupElement)),
	ColumnItemPlugin.withComponent(guarded(ColumnElement)),
];
