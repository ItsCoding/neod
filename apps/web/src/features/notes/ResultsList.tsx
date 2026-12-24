import type { NoteNode } from "@neo/shared";
import clsx from "clsx";
import { Icon } from "@/components/icons";
import { Empty, Skeleton } from "@/components/ui/empty";
import { iconOfNote, pathLabel } from "./tree";

/** Search and tag-filter hits: title, where it lives, its tags. Opening one opens the note (a folder opens in the tree). */
export function ResultsList({
	results,
	nodes,
	loading,
	error,
	selectedId,
	onOpen,
}: {
	results: readonly NoteNode[] | undefined;
	nodes: readonly NoteNode[];
	loading: boolean;
	error?: string;
	selectedId: string | null;
	onOpen(node: NoteNode): void;
}) {
	if (error) {
		return (
			<div className="err" role="alert">
				{error}
			</div>
		);
	}
	if (loading && !results) return <Skeleton kind="rows" lines={3} />;
	if (!results || results.length === 0) {
		return <Empty icon="search" title="No notes found" />;
	}
	return (
		<ul aria-label="Search results" className="nt-results">
			{results.map((node) => (
				<li key={node.id}>
					<button
						className={clsx(
							"nt-result",
							selectedId === node.id && "is-current",
						)}
						onClick={() => onOpen(node)}
						type="button"
					>
						<Icon name={iconOfNote(node)} size="sm" />
						<span className="min0 grow">
							<span className="truncate nt-result-title">{node.title}</span>
							<span className="truncate dim t11 nt-result-path">
								{node.entryOf
									? `Entry in ${nodes.find((n) => n.id === node.entryOf)?.title ?? "a database"}`
									: pathLabel(nodes, node.id)}
								{node.tags.length > 0 ? ` · ${node.tags.join(", ")}` : ""}
							</span>
						</span>
					</button>
				</li>
			))}
		</ul>
	);
}
