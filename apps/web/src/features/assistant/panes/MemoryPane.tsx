import type { MemoryEntry } from "@neo/shared";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { KeptInMemory } from "@/features/memory/in-assistant";
import { formatDate } from "@/lib/format";
import { useKeepMounted } from "@/lib/window";
import { useMemoryList, useMemoryMutations } from "./data";
import { memoryCountText, memoryProblem, visibleMemories } from "./logic";

// Memory: what the Assistant recalls in every chat. The owner adds, edits and deletes; the source chat opens from its line.

const when = (ms: number) => formatDate(ms);

export function MemoryPane({ openChat }: { openChat(id: string): void }) {
	const list = useMemoryList();
	const mutate = useMemoryMutations();
	const [query, setQuery] = useState("");
	const [draft, setDraft] = useState("");
	const [addProblem, setAddProblem] = useState<string | null>(null);
	const [editing, setEditing] = useState<{ id: string; text: string } | null>(
		null,
	);
	const [confirming, setConfirming] = useState<string | null>(null);
	const [failure, setFailure] = useState<string | null>(null);

	const entries = list.data ?? [];
	// a new memory, or a changed one, that is typed and not saved
	useKeepMounted(
		draft.trim() !== "" ||
			// (an entry that is deleted took its edit with it)
			entries.some((e) => e.id === editing?.id && e.text !== editing.text),
	);
	const shown = visibleMemories(entries, query);

	const fail = (cause: unknown) =>
		setFailure(cause instanceof Error ? cause.message : "That did not work.");

	const add = async () => {
		const problem = memoryProblem(draft);
		setAddProblem(problem);
		if (problem) return;
		try {
			await mutate.add.mutateAsync(draft.trim());
			setDraft("");
			setQuery("");
		} catch (cause) {
			fail(cause);
		}
	};

	const save = async () => {
		if (!editing) return;
		const problem = memoryProblem(editing.text);
		if (problem) return setFailure(problem);
		try {
			await mutate.update.mutateAsync({
				id: editing.id,
				text: editing.text.trim(),
			});
			setEditing(null);
		} catch (cause) {
			fail(cause);
		}
	};

	const remove = async (id: string) => {
		try {
			await mutate.remove.mutateAsync(id);
			setConfirming(null);
		} catch (cause) {
			fail(cause);
		}
	};

	return (
		<div className="asst-pane">
			<div className="asst-pane-scroll scroll-thin">
				<div className="asst-pane-col">
					<KeptInMemory />
					<div className="asst-pane-bar">
						<label className="asst-pane-search">
							<Icon name="search" size="sm" />
							<input
								type="search"
								placeholder="Search memory"
								aria-label="Search memory"
								spellCheck={false}
								autoComplete="off"
								value={query}
								onChange={(event) => setQuery(event.target.value)}
							/>
						</label>
						<span className="asst-pane-count">
							{memoryCountText(shown.length, entries.length, query)}
						</span>
					</div>
					{failure ? (
						<p className="asst-pane-err" role="alert">
							{failure}
						</p>
					) : null}
					<div className="asst-pane-card asst-pane-list-card">
						<div className="asst-pane-add">
							<Icon name="plus" size="sm" />
							<input
								placeholder="Add a memory, for example: backups go to the NAS share vm-backups"
								aria-label="Add a memory"
								maxLength={2_000}
								spellCheck={false}
								autoComplete="off"
								value={draft}
								onChange={(event) => {
									setDraft(event.target.value);
									setAddProblem(null);
								}}
								onKeyDown={(event) => {
									if (event.key === "Enter") {
										event.preventDefault();
										void add();
									}
								}}
							/>
							<Button size="sm" variant="secondary" onClick={() => void add()}>
								Add
							</Button>
						</div>
						{addProblem ? <p className="asst-pane-err">{addProblem}</p> : null}
						{entries.length === 0 ? (
							<div className="asst-pane-none">
								<Icon name="layers" />
								<b>Nothing remembered yet</b>
								<span>
									The Assistant writes here when it learns something that helps
									in later chats, such as what a machine is for. You can also
									add a note above.
								</span>
							</div>
						) : shown.length === 0 ? (
							<div className="asst-pane-none">
								<Icon name="search" />
								<b>No memory matches "{query.trim()}"</b>
								<span>
									Search looks at the text and at the chat it came from.
								</span>
							</div>
						) : (
							shown.map((entry) => (
								<MemoryRow
									key={entry.id}
									entry={entry}
									editing={editing?.id === entry.id ? editing : null}
									confirming={confirming === entry.id}
									onEdit={() => {
										setConfirming(null);
										setEditing({ id: entry.id, text: entry.text });
									}}
									onEditText={(text) =>
										setEditing((current) => current && { ...current, text })
									}
									onSave={() => void save()}
									onCancel={() => setEditing(null)}
									onAsk={() => setConfirming(entry.id)}
									onKeep={() => setConfirming(null)}
									onDelete={() => void remove(entry.id)}
									onOpenChat={openChat}
								/>
							))
						)}
					</div>
				</div>
			</div>
		</div>
	);
}

function MemoryRow({
	entry,
	editing,
	confirming,
	onEdit,
	onEditText,
	onSave,
	onCancel,
	onAsk,
	onKeep,
	onDelete,
	onOpenChat,
}: {
	entry: MemoryEntry;
	editing: { id: string; text: string } | null;
	confirming: boolean;
	onEdit(): void;
	onEditText(text: string): void;
	onSave(): void;
	onCancel(): void;
	onAsk(): void;
	onKeep(): void;
	onDelete(): void;
	onOpenChat(id: string): void;
}) {
	if (editing) {
		return (
			<div className="asst-pane-mem">
				<div className="asst-pane-mem-main asst-pane-edit">
					<textarea
						className="asst-pane-in asst-pane-ta"
						aria-label="Edit memory"
						rows={2}
						maxLength={2_000}
						spellCheck={false}
						value={editing.text}
						onChange={(event) => onEditText(event.target.value)}
						onKeyDown={(event) => {
							if (event.key === "Enter" && !event.shiftKey) {
								event.preventDefault();
								onSave();
							} else if (event.key === "Escape") {
								event.preventDefault();
								onCancel();
							}
						}}
					/>
					<div className="asst-pane-edit-row">
						<Button size="sm" variant="primary" onClick={onSave}>
							Save
						</Button>
						<Button size="sm" variant="ghost" onClick={onCancel}>
							Cancel
						</Button>
						<span className="asst-pane-help">
							Enter saves, Shift+Enter adds a line, Esc cancels
						</span>
					</div>
				</div>
			</div>
		);
	}
	return (
		<div className={`asst-pane-mem${confirming ? " is-confirm" : ""}`}>
			<div className="asst-pane-mem-main">
				<p className="asst-pane-fact">{entry.text}</p>
				<div className="asst-pane-meta">
					{entry.manual ? (
						<>
							<span className="asst-pane-badge">Manual</span>
							<span>added by you</span>
						</>
					) : entry.sourceChatId ? (
						<>
							<span>written by the Assistant in</span>
							<button
								type="button"
								className="asst-pane-link"
								onClick={() => onOpenChat(entry.sourceChatId as string)}
							>
								{entry.sourceTitle ?? "a chat"}
							</button>
						</>
					) : (
						<span>written by the Assistant in a deleted chat</span>
					)}
					<span aria-hidden="true">·</span>
					<time dateTime={new Date(entry.createdAt).toISOString()}>
						{when(entry.createdAt)}
					</time>
					{entry.fact ? (
						<>
							<span aria-hidden="true">·</span>
							{/* the server names the fact only with Memory on */}
							<a
								className="asst-pane-link"
								href={`/memory/facts/${encodeURIComponent(entry.fact)}`}
							>
								Open this fact
							</a>
						</>
					) : null}
				</div>
			</div>
			<div className="asst-pane-act">
				{confirming ? (
					<>
						<span className="asst-pane-conf">Delete this memory?</span>
						<Button size="sm" variant="danger" solid onClick={onDelete}>
							Delete
						</Button>
						<Button size="sm" variant="ghost" onClick={onKeep}>
							Keep
						</Button>
					</>
				) : (
					<>
						<Button
							size="sm"
							variant="ghost"
							iconOnly
							aria-label="Edit memory"
							onClick={onEdit}
						>
							<Icon name="edit" />
						</Button>
						<Button
							size="sm"
							variant="ghost"
							iconOnly
							aria-label="Delete memory"
							onClick={onAsk}
						>
							<Icon name="trash" />
						</Button>
					</>
				)}
			</div>
		</div>
	);
}
