// Text typed on this device that its page cannot take any more: it is in the trash or deleted, it may only be viewed, or the
// server refused it. It is said plainly and offered to be copied; nothing is dropped or brought back by itself.
import type { NoteNode } from "@neo/shared";
import { useMemo, useState, useSyncExternalStore } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { copyText } from "@/lib/hooks";
import {
	discardUnsent,
	unsentRecords,
	unsentText,
	watchUnsent,
} from "./editor/unsent";

const signature = () =>
	unsentRecords()
		.map((r) => `${r.key}:${r.at}:${r.refused ? 1 : 0}`)
		.join("|");

type Left = { noteId: string; why: string; text: string };

export function UnsentNotice({
	nodes,
	readOnly,
	treeAt,
}: {
	nodes: readonly NoteNode[];
	readOnly: boolean;
	/** When the tree was read: a page it lacks is only gone if the text is older than that. */
	treeAt: number;
}) {
	const kept = useSyncExternalStore(watchUnsent, signature);
	const [asked, setAsked] = useState<string | null>(null);
	const [byHand, setByHand] = useState<string | null>(null);

	// biome-ignore lint/correctness/useExhaustiveDependencies: `kept` says that the copies changed
	const left = useMemo(() => {
		const byNote = new Map<string, { at: number; refused: boolean }>();
		for (const record of unsentRecords()) {
			const before = byNote.get(record.noteId);
			byNote.set(record.noteId, {
				at: Math.max(record.at, before?.at ?? 0),
				refused: Boolean(record.refused) || Boolean(before?.refused),
			});
		}
		const found: Left[] = [];
		for (const [noteId, { at, refused }] of byNote) {
			const node = nodes.find((n) => n.id === noteId);
			const name = node ? `“${node.title}”` : "a page";
			const why = refused
				? `The server refused it as too large for ${name}.`
				: !node
					? treeAt >= at
						? "The page it was typed into has been deleted."
						: null
					: node.trashedAt !== null
						? `${name} is in the trash. Restore it and open it to send the text.`
						: readOnly
							? `You may only view ${name} here now.`
							: null;
			if (!why) continue;
			const text = unsentText(noteId);
			if (text) found.push({ noteId, why, text });
		}
		return found;
	}, [kept, nodes, readOnly, treeAt]);

	return (
		<>
			{left.map(({ noteId, why, text }) => (
				<div className="nt-unsent" key={noteId}>
					<Banner
						action={
							<>
								<Button
									onClick={() =>
										void copyText(text).then((done) =>
											setByHand(done ? null : noteId),
										)
									}
									size="sm"
								>
									Copy text
								</Button>
								<Button
									onClick={() => setAsked(noteId)}
									size="sm"
									variant="ghost"
								>
									Discard
								</Button>
							</>
						}
						kind="warn"
						title="Text on this device was not sent"
					>
						{why}
						<span className="nt-unsent-start">{text}</span>
					</Banner>
					{byHand === noteId ? (
						<textarea
							aria-label="Unsent text"
							className="control"
							onFocus={(event) => event.target.select()}
							readOnly
							ref={(field) => field?.focus()}
							rows={4}
							value={text}
						/>
					) : null}
				</div>
			))}
			<ConfirmDialog
				confirmLabel="Discard text"
				danger
				message="The text kept on this device is removed. It cannot be brought back."
				onConfirm={async () => {
					if (asked) discardUnsent(asked);
				}}
				onOpenChange={(next) => !next && setAsked(null)}
				open={asked !== null}
				title="Discard unsent text?"
			/>
		</>
	);
}
