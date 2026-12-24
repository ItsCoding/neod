// What a database block of a note shows: the database's page parts, or a quiet box when there is nothing to show.
import { useContext, useEffect, useMemo, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/empty";
import { useNotesMutations, useNotesTree } from "../queries";
import type { DbPlace } from "./BlockBar";
import { NotesBlockContext } from "./block-host";
import { DatabasePage } from "./DatabasePage";

export type DatabaseBlockProps = {
	databaseId: string | null;
	place: Omit<DbPlace, "onOpen">;
};

export default function DatabaseBlock({
	databaseId,
	place,
}: DatabaseBlockProps) {
	const host = useContext(NotesBlockContext);
	const tree = useNotesTree();
	const { restore } = useNotesMutations();
	const nodes = useMemo(() => tree.data ?? [], [tree.data]);
	const node = nodes.find((n) => n.id === databaseId && n.database);
	const pages = useMemo(
		() =>
			nodes.filter(
				(n) => n.kind === "page" && n.trashedAt === null && !n.entryOf,
			),
		[nodes],
	);
	const trashedPages = useMemo(
		() =>
			new Set(
				nodes.filter((n) => n.entryOf && n.trashedAt !== null).map((n) => n.id),
			),
		[nodes],
	);

	// The list may be older than the block, which another device just put here: it is read once more.
	const asked = useRef(false);
	const { refetch } = tree;
	const missing = tree.data !== undefined && !node && databaseId !== null;
	useEffect(() => {
		if (!missing || asked.current) return;
		asked.current = true;
		void refetch();
	}, [missing, refetch]);

	if (tree.data === undefined)
		return tree.isError ? (
			<Quiet title="This database cannot be read">
				<Button onClick={() => void refetch()} size="sm">
					Try again
				</Button>
			</Quiet>
		) : (
			<Skeleton kind="rows" lines={4} />
		);
	if (!node)
		return tree.isFetching ? (
			<Skeleton kind="rows" lines={4} />
		) : (
			<Quiet
				onRemove={place.onRemove}
				text="It was deleted, or it is not one neod knows. This block shows nothing else."
				title="This database is not there any more"
			/>
		);
	if (node.trashedAt !== null)
		return (
			<Quiet
				onRemove={place.onRemove}
				text="Its entries are kept while it is there."
				title={`“${node.title}” is in the trash`}
			>
				{host.readOnly ? null : (
					<Button
						loading={restore.isPending}
						onClick={() => restore.mutate(node.id)}
						size="sm"
					>
						Bring it back
					</Button>
				)}
			</Quiet>
		);
	return (
		<DatabasePage
			createSocket={host.createSocket}
			id={node.id}
			key={node.id}
			name={node.title}
			now={host.now}
			onTreeChanged={() => void refetch()}
			pages={pages}
			place={{ ...place, onOpen: () => host.open(node.id) }}
			readOnly={host.readOnly}
			trashedPages={trashedPages}
		/>
	);
}

function Quiet({
	title,
	text,
	children,
	onRemove,
}: {
	title: string;
	text?: string;
	children?: React.ReactNode;
	onRemove?: () => void;
}) {
	return (
		<div className="db-quiet">
			<p>
				<b>{title}</b>
				{text ? <span>{text}</span> : null}
			</p>
			{children}
			{onRemove ? (
				<Button onClick={onRemove} size="sm" variant="ghost">
					Remove this block
				</Button>
			) : null}
		</div>
	);
}
