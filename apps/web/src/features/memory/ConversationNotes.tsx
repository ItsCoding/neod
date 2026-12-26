import type { MemoryConversationNotes, MemoryNote } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { formatDate, formatTime } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { plural } from "./model";
import { NOTE_KINDS, SUMMARY_PARTS } from "./notes-words";
import { memoryKeys, useConversationNotes, useNotesStatus } from "./queries";
import { visible } from "./safe-text";
import { useFocusBack } from "./use-focus-back";

// What a model noted of one conversation: the summary on top, then the notes, each with a way to its place below and a
// way to delete it. Every word of them is content and is shown as text.

/** The time, with the day where it is not the one the conversation began. */
const timeIn = (at: number, startedAt: number) =>
	formatDate(at) === formatDate(startedAt)
		? formatTime(at)
		: `${formatDate(at)}, ${formatTime(at)}`;

type Asked = { type: "one"; note: MemoryNote } | { type: "all" };

/** "3 notes and the summary", with what there is. */
function things(notes: number, summary: boolean): string {
	const parts = [
		notes > 0
			? notes === 1
				? "the note"
				: `all ${plural(notes, "note")}`
			: "",
		summary ? "the summary" : "",
	];
	return parts.filter(Boolean).join(" and ");
}

/** A line neod keeps and never tells a session again. `open`: of an open point it says that one is left out. */
const NotTold = ({
	what = "this line",
	open,
}: {
	what?: string;
	open?: boolean;
}) => (
	<span className="mm-not-told">
		Claude Code is not told {what}
		{open ? ", only that an open point is left out" : ""}: it reads like an
		order or a permission.
	</span>
);

function Summary({
	summary,
	startedAt,
}: {
	summary: NonNullable<MemoryConversationNotes["summary"]>;
	startedAt: number;
}) {
	return (
		<section className="card" aria-label="Summary">
			<div className="card-h">
				<h2 className="card-title">Summary</h2>
				<span className="t12 dim">{timeIn(summary.at, startedAt)}</span>
			</div>
			<div className="card-b">
				<dl className="mm-sum">
					{SUMMARY_PARTS.map(([part, label]) =>
						summary[part] ? (
							<div key={part}>
								<dt>{label}</dt>
								<dd>
									{visible(String(summary[part]))}
									{summary.notTold?.includes(part) ? (
										<NotTold open={part === "next"} />
									) : null}
								</dd>
							</div>
						) : null,
					)}
				</dl>
			</div>
		</section>
	);
}

function Note({
	note,
	startedAt,
	onJump,
	onDelete,
}: {
	note: MemoryConversationNotes["notes"][number];
	startedAt: number;
	/** Scrolls to the row, when the address already is its own. */
	onJump: (row: number) => boolean;
	onDelete: () => void;
}) {
	const title = visible(note.title);
	const [first, second] = note.notTold ?? [];
	const lines = second ? "note" : first;
	return (
		<li className="mm-note">
			<div className="mm-note-h">
				<Badge>{NOTE_KINDS[note.kind]}</Badge>
				{note.agent ? <Badge>From a helper agent</Badge> : null}
				{note.imported ? <Badge>From claude-mem</Badge> : null}
				{note.replacedBy ? <Badge>Replaced by a newer note</Badge> : null}
				<span className="mm-note-time">{timeIn(note.at, startedAt)}</span>
			</div>
			<b>{title}</b>
			{lines === "title" ? <NotTold /> : null}
			{note.quote ? (
				<p className="mm-note-q">Your words: “{visible(note.quote)}”</p>
			) : null}
			<p>{visible(note.text)}</p>
			{lines === "text" ? <NotTold /> : null}
			{lines === "note" ? <NotTold what="this note" /> : null}
			{note.files.length > 0 ? (
				<div className="mm-note-files">
					{note.files.map((file) => (
						<code key={file}>{visible(file)}</code>
					))}
				</div>
			) : null}
			<div className="mm-note-a">
				{note.first && note.session ? (
					<a
						className="btn btn-sm btn-ghost"
						href={`/memory/c/${note.session}/${note.first}`}
						onClick={(event) => {
							if (note.first && onJump(note.first)) event.preventDefault();
						}}
					>
						<Icon name="chevron-down" size="sm" />
						Show in the conversation
					</a>
				) : (
					<span />
				)}
				<button
					type="button"
					className="icon-btn"
					aria-label={`Delete the note “${title}”`}
					onClick={onDelete}
				>
					<Icon name="trash" size="sm" />
				</button>
			</div>
		</li>
	);
}

export function ConversationNotes({
	session,
	startedAt,
	onJump,
}: {
	session: string;
	startedAt: number;
	onJump: (row: number) => boolean;
}) {
	const query = useConversationNotes(session);
	const status = useNotesStatus().data;
	const queryClient = useQueryClient();
	const toast = useToast();
	const [asked, setAsked] = useState<Asked>();
	useFocusBack(asked !== undefined);

	if (!query.data)
		return query.error ? (
			<Banner
				kind="error"
				title="The notes cannot be read"
				action={
					<Button size="sm" onClick={() => void query.refetch()}>
						Try again
					</Button>
				}
			>
				The conversation itself is below.
			</Banner>
		) : null;

	const { summary, notes } = query.data;
	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: memoryKeys.all });
	const one = notes.length + (summary ? 1 : 0) === 1;

	if (!summary && notes.length === 0)
		return (
			<p className="mm-nonotes">
				No notes for this conversation.
				{status?.who === "off" ? " Running notes are off." : ""}
			</p>
		);

	const byModel = notes.some((note) => note.imported) ? "a model" : "Claude";

	return (
		<div className="stack-16 mm-notes-of">
			{summary ? <Summary summary={summary} startedAt={startedAt} /> : null}
			<section className="card" aria-label="Notes">
				<div className="card-h">
					<h2 className="card-title">
						Notes <span className="dim">{notes.length}</span>
					</h2>
					<Button size="sm" onClick={() => setAsked({ type: "all" })}>
						Delete all…
					</Button>
				</div>
				<p className="mm-note-by">
					Written by {byModel} from this conversation. They may be wrong.
				</p>
				{notes.length > 0 ? (
					<ul className="mm-notes">
						{notes.map((note) => (
							<Note
								key={note.id}
								note={note}
								startedAt={startedAt}
								onJump={onJump}
								onDelete={() => setAsked({ type: "one", note })}
							/>
						))}
					</ul>
				) : (
					<p className="mm-note-by">No notes.</p>
				)}
			</section>

			{asked?.type === "one" ? (
				<ConfirmDialog
					open
					onOpenChange={(open) => !open && setAsked(undefined)}
					title="Delete this note?"
					danger
					confirmLabel="Delete note"
					onConfirm={async () => {
						await trpcClient.memory.runningNotes.delete.mutate({
							ids: [asked.note.id],
						});
						toast("Note deleted", { kind: "success" });
						await refresh();
					}}
					message={
						<>
							<span className="mm-line">
								<bdi>{visible(asked.note.title)}</bdi>
							</span>
							<span className="mm-line">
								It goes from neod and from the search. The conversation stays.
							</span>
							<span className="mm-line">
								If Claude already got it again in a session, it stays in that
								conversation on your computer.
							</span>
						</>
					}
				/>
			) : null}
			{asked?.type === "all" ? (
				<ConfirmDialog
					open
					onOpenChange={(open) => !open && setAsked(undefined)}
					title={`Delete ${things(notes.length, summary !== null)}?`}
					danger
					confirmLabel={notes.length > 0 ? "Delete notes" : "Delete summary"}
					onConfirm={async () => {
						await trpcClient.memory.runningNotes.deleteAll.mutate({ session });
						toast("Notes deleted", { kind: "success" });
						await refresh();
					}}
					message={
						<>
							<span className="mm-line">
								{one ? "It goes" : "They go"} from neod and from the search. The
								conversation and its facts stay.
							</span>
							<span className="mm-line">
								What Claude already got again in a session stays in that
								conversation on your computer. Older encrypted backups still
								contain them until those backups expire.
							</span>
						</>
					}
				/>
			) : null}
		</div>
	);
}
