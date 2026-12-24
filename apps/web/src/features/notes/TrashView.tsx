import type { NoteNode } from "@neo/shared";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Empty } from "@/components/ui/empty";
import { ago } from "@/lib/ago";
import { trashedBelow, trashRoots } from "./tree";

/** What was moved to the trash, newest first, with Restore and Delete forever. */
export function TrashView({
	nodes,
	now,
	onRestore,
	onDelete,
	onHistory,
}: {
	nodes: readonly NoteNode[];
	now: number;
	onRestore(node: NoteNode): void;
	onDelete(node: NoteNode): void;
	/** Looks at the kept versions of a page. */
	onHistory(node: NoteNode): void;
}) {
	const roots = trashRoots(nodes);
	if (roots.length === 0) {
		return (
			<Empty
				icon="trash"
				text="Notes you move to the trash wait here until you delete them for good."
				title="The trash is empty"
			/>
		);
	}
	return (
		<ul aria-label="Trash" className="nt-trash">
			{roots.map((node) => {
				const inside = trashedBelow(nodes, node);
				return (
					<li className="nt-trash-row" key={node.id}>
						<div className="nt-trash-main">
							<Icon
								name={node.kind === "folder" ? "folder" : "file-text"}
								size="sm"
							/>
							<div className="min0 grow">
								<div className="nt-trash-title">{node.title}</div>
								<div className="dim t11">
									{node.trashedAt ? ago(node.trashedAt, now) : ""}
									{inside > 0 ? ` · ${inside} inside` : ""}
								</div>
							</div>
						</div>
						<div className="nt-trash-acts">
							{node.kind === "page" ? (
								<Button
									aria-label={`Version history of ${node.title}`}
									icon="history"
									iconOnly
									onClick={() => onHistory(node)}
									size="sm"
									variant="ghost"
								/>
							) : null}
							<Button
								aria-label={`Restore ${node.title}`}
								icon="undo"
								onClick={() => onRestore(node)}
								size="sm"
							>
								Restore
							</Button>
							<Button
								aria-label={`Delete ${node.title} forever`}
								icon="trash"
								onClick={() => onDelete(node)}
								size="sm"
								variant="danger"
							>
								Delete forever
							</Button>
						</div>
					</li>
				);
			})}
		</ul>
	);
}
