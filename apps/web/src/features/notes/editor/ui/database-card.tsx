// A database block in a version of a page: its name, and in a comparison what changed about it. No live data.
import { DIFF_ATTRIBUTES_KEY, DIFF_KEY, DIFF_WAS_KEY } from "@neo/shared";
import { PlateElement, type PlateElementProps } from "platejs/react";
import { Icon } from "@/components/icons";
import { useNotesTree } from "../../queries";
import type { DatabaseBlockElement } from "../database-element";
import "../../db/db.css";

/** What a comparison says about the block, from the names of the attributes that differ. */
export function databaseChanges(element: Record<string, unknown>): string[] {
	if (element[DIFF_KEY] !== "changed") return [];
	const names = (element[DIFF_ATTRIBUTES_KEY] ?? []) as string[];
	const was = (element[DIFF_WAS_KEY] ?? {}) as Record<string, unknown>;
	const words: string[] = [];
	if (names.includes("databaseId")) words.push("Shows another database now.");
	else if (names.includes("viewId")) words.push("Shows another view now.");
	if (names.includes("extra"))
		words.push(
			was.extra === undefined
				? "A filter for this place was added."
				: element.extra === undefined
					? "The filter for this place was removed."
					: "The filter for this place was changed.",
		);
	return words;
}

export function DatabaseCard(props: PlateElementProps<DatabaseBlockElement>) {
	const tree = useNotesTree();
	const node = tree.data?.find(
		(n) => n.id === props.element.databaseId && n.database,
	);
	return (
		<PlateElement {...props}>
			<div className="db-block db-card" contentEditable={false}>
				<p>
					<Icon name="table" size="sm" />
					<b>{node?.title ?? "A database"}</b>
					<span>Database</span>
				</p>
				{databaseChanges(props.element).map((words) => (
					<p className="db-card-changed" key={words}>
						{words}
					</p>
				))}
			</div>
			{props.children}
		</PlateElement>
	);
}
