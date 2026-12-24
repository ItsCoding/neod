import {
	NotesTileConfig,
	readTileConfig,
	type TileConfig,
	type TileSize,
} from "@neo/shared";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { useNotesTree } from "@/features/notes/queries";
import { timeAgo } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";
import { livePages } from "./notes-model";
import {
	More,
	RowLink,
	rowsBy,
	TileHead,
	TileLoading,
	TileNote,
} from "./parts";
import type { TileDef } from "./registry";
import { NotesConfig } from "./sheets/NotesConfig";

const ROWS = { "2x1": 3, "1x2": 8, "2x2": 8 } as const;

const noteHref = (id: string) => `/notes/${id}`;

/**
 * The text of the chosen page, as plain text (the server cuts it to a tile's worth; the tile clips it to what fits). The key holds
 * the time of the last edit, so a page that changes is read again when the tree says so, with no timer of its own.
 */
function NoteText({ id, updatedAt }: { id: string; updatedAt: number }) {
	const text = useQuery({
		queryKey: ["home", "note-text", id, updatedAt],
		queryFn: () => trpcClient.home.noteText.query({ id }),
		placeholderData: keepPreviousData,
		staleTime: Number.POSITIVE_INFINITY,
	});
	if (text.isError && !text.data)
		return <p className="hm-empty">The text could not be read.</p>;
	if (!text.data) return <p className="hm-empty">Reading the note…</p>;
	if (text.data.text.trim() === "")
		return <p className="hm-empty">This note is empty.</p>;
	return (
		<p className="hm-note-text">
			{text.data.text}
			{text.data.cut ? " …" : ""}
		</p>
	);
}

function NotesBody({
	size,
	config,
}: {
	size: TileSize;
	config: TileConfig | undefined;
}) {
	const tree = useNotesTree();
	const noteId = readTileConfig(NotesTileConfig, config)?.noteId;
	if (tree.isError && !tree.data)
		return (
			<TileNote
				icon="notebook"
				title="Notes"
				text="The notes could not be read."
				href="/notes"
				linkLabel="Open Notes"
			/>
		);
	if (!tree.data) return <TileLoading icon="notebook" title="Notes" />;
	const pages = livePages(tree.data);
	if (noteId) {
		// A database chosen before databases were left out of the list keeps its name here.
		const database = tree.data.find(
			(n) => n.id === noteId && n.database && n.trashedAt === null,
		);
		if (database)
			return (
				<div className="hm-body hm-note">
					<TileHead icon="notebook" title="Notes" />
					<h3 className="hm-note-title">
						<RowLink href={noteHref(database.id)}>{database.title}</RowLink>
					</h3>
					<p className="hm-empty">This is a database. Open it in Notes.</p>
				</div>
			);
		const note = pages.find((p) => p.id === noteId);
		if (!note)
			return (
				<TileNote
					icon="notebook"
					title="Notes"
					text="The note you chose is gone or in the trash."
					href="/notes"
					linkLabel="Open Notes"
				/>
			);
		const parent = tree.data.find((n) => n.id === note.parentId);
		return (
			<div className="hm-body hm-note">
				<TileHead
					icon="notebook"
					title="Notes"
					aside={timeAgo(note.updatedAt)}
				/>
				<h3 className="hm-note-title">
					<RowLink href={noteHref(note.id)}>{note.title}</RowLink>
				</h3>
				{parent ? <p className="dim t12">in {parent.title}</p> : null}
				{note.tags.length > 0 ? (
					<p className="hm-tags">
						{note.tags.slice(0, size === "2x1" ? 3 : 8).map((t) => (
							<Badge key={t} kind="outline">
								{t}
							</Badge>
						))}
					</p>
				) : null}
				<NoteText id={note.id} updatedAt={note.updatedAt} />
			</div>
		);
	}
	const shown = pages.slice(0, rowsBy(size, ROWS));
	return (
		<div className="hm-body">
			<TileHead icon="notebook" title="Notes" aside={`${pages.length} notes`} />
			{shown.length === 0 ? (
				<p className="hm-empty">No notes yet.</p>
			) : (
				<ul className="hm-list">
					{shown.map((n) => (
						<li key={n.id}>
							<RowLink href={noteHref(n.id)}>
								<Icon name="file-text" size="sm" />
								<span className="hm-rn">{n.title}</span>
								<span className="hm-rs">{timeAgo(n.updatedAt)}</span>
							</RowLink>
						</li>
					))}
				</ul>
			)}
			<More count={pages.length - shown.length} />
		</div>
	);
}

export const notesTile: TileDef = {
	kind: "notes",
	title: "Notes",
	blurb: "Your recent notes, or one page you keep in front of you.",
	icon: "notebook",
	sizes: ["2x2", "1x2", "2x1"],
	defaultSize: "2x2",
	feature: "notes",
	featureOff: "Needs the Notes app, which is off on this host.",
	component: ({ size, config }) => <NotesBody size={size} config={config} />,
	open: (config) => {
		const id = readTileConfig(NotesTileConfig, config)?.noteId;
		return id ? noteHref(id) : "/notes";
	},
	configure: NotesConfig,
};
