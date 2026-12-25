// Which database a new block shows: one that is there, or a new one beside the note.
import { useState } from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/empty";
import { Input } from "@/components/ui/fields";
import { useNotesApi, useNotesMutations, useNotesTree } from "../queries";
import { pathLabel } from "../tree";
import { NewDatabaseDialog } from "./NewDatabaseDialog";

export default function DatabasePicker({
	noteId,
	start,
	onPick,
	onClose,
}: {
	/** The note the block goes into. */
	noteId: string | null;
	start: "choose" | "new";
	onPick(databaseId: string, viewId: string | null): void;
	onClose(): void;
}) {
	const api = useNotesApi().db;
	const tree = useNotesTree();
	const { createDatabase } = useNotesMutations();
	const [making, setMaking] = useState(start === "new");
	const [search, setSearch] = useState("");
	const nodes = tree.data ?? [];

	const pick = async (databaseId: string) => {
		let viewId: string | null = null;
		try {
			viewId = (await api.get({ id: databaseId })).schema.views[0]?.id ?? null;
		} catch {
			// The block shows the first view by itself, and says what is wrong.
		}
		onPick(databaseId, viewId);
	};

	// Beside the note. The page of an entry sits inside a database: beside that one.
	const note = nodes.find((n) => n.id === noteId);
	const outer = note?.entryOf ? nodes.find((n) => n.id === note.entryOf) : note;
	const parentId = outer?.parentId ?? null;

	if (making)
		return (
			<NewDatabaseDialog
				folder={nodes.find((n) => n.id === parentId)?.title ?? null}
				onClose={() => (start === "new" ? onClose() : setMaking(false))}
				onSubmit={async ({ title, template }) => {
					const created = await createDatabase.mutateAsync({
						parentId,
						title,
						template,
					});
					await pick(created.id);
				}}
			/>
		);

	const wanted = search.trim().toLocaleLowerCase();
	const found = nodes.filter(
		(n) =>
			n.database &&
			n.trashedAt === null &&
			n.title.toLocaleLowerCase().includes(wanted),
	);
	return (
		<Dialog
			footer={
				<>
					<Button icon="plus" onClick={() => setMaking(true)}>
						New database
					</Button>
					<Button onClick={onClose}>Cancel</Button>
				</>
			}
			onOpenChange={(open) => !open && onClose()}
			open
			phone="full"
			title="Show a database"
		>
			<Input
				aria-label="Search databases"
				data-autofocus
				onChange={(event) => setSearch(event.target.value)}
				onKeyDown={(event) => {
					const first = found[0];
					if (event.key === "Enter" && first) void pick(first.id);
				}}
				placeholder="Search databases"
				type="search"
				value={search}
			/>
			{tree.data === undefined ? (
				<Skeleton kind="rows" lines={3} />
			) : found.length === 0 ? (
				<p className="db-pick-none">
					{wanted ? "No database has that name." : "There is no database yet."}
				</p>
			) : (
				<ul className="db-pick">
					{found.map((n) => (
						<li key={n.id}>
							<button onClick={() => void pick(n.id)} type="button">
								<Icon name="table" />
								<b className="truncate">{n.title}</b>
								<span className="truncate">
									{n.parentId ? pathLabel(nodes, n.parentId) : ""}
								</span>
							</button>
						</li>
					))}
				</ul>
			)}
		</Dialog>
	);
}
