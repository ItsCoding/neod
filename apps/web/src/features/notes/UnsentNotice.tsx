import type { NoteNode } from "@neo/shared";
import { useQueries } from "@tanstack/react-query";
import { useMemo, useState, useSyncExternalStore } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { copyText } from "@/lib/hooks";
import { clearDraft, drafts, type KeptDraft } from "./db/drafts";
import {
	currentPlace,
	discardRecords,
	isElsewhere,
	onlyInWindow,
	takesNoChanges,
	type UnsentRecord,
	unsentRecords,
	watchUnsent,
} from "./editor/unsent";
import { useNotesApi } from "./queries";

const signature = () =>
	[
		currentPlace(),
		onlyInWindow(),
		...unsentRecords().map(
			(r) =>
				`${r.key}:${r.at}:${r.refused ? 1 : 0}:${r.stale ? 1 : 0}:${takesNoChanges(r.noteId) ? 1 : 0}`,
		),
		...drafts().map((d) => `${d.entryId}.${d.box}:${d.text}`),
	].join("|");

type Left = {
	id: string;
	why: string;
	/** Empty for another neod's: its text is not shown. */
	text: string;
	discard(): void;
};

const ELSEWHERE = "elsewhere";

const notFound = (error: unknown) =>
	(error as { data?: { code?: string } } | null)?.data?.code === "NOT_FOUND";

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
	const api = useNotesApi();

	// Drafts wait for their entry: asked whether it is still there to take them. One line per entry, whatever the boxes.
	// biome-ignore lint/correctness/useExhaustiveDependencies: `kept` says that the drafts changed
	const waiting = useMemo(() => {
		const byEntry = new Map<string, KeptDraft[]>();
		for (const d of drafts())
			byEntry.set(d.entryId, [...(byEntry.get(d.entryId) ?? []), d]);
		return [...byEntry.values()].map((all) => ({
			...(all[0] as KeptDraft),
			all,
		}));
	}, [kept]);
	const entries = useQueries({
		queries: waiting.map((d) => ({
			queryKey: ["notes", "unsent-entry", d.databaseId, d.entryId],
			queryFn: () => api.db.entry({ id: d.databaseId, entryId: d.entryId }),
			staleTime: 10_000,
			refetchInterval: 30_000,
			retry: false,
		})),
	});
	const states = entries
		.map((q) => `${q.data?.deletedAt ?? ""}:${notFound(q.error)}`)
		.join("|");

	// biome-ignore lint/correctness/useExhaustiveDependencies: `kept` and `states` say that what is read here changed
	const left = useMemo(() => {
		const found: Left[] = [];
		const named = (id: string | undefined, or: string) => {
			const node = nodes.find((n) => n.id === id);
			return node ? `“${node.title}”` : or;
		};
		const has = (id: string | undefined) => nodes.some((n) => n.id === id);
		const byNote = new Map<string, UnsentRecord[]>();
		const elsewhere: (() => void)[] = [];
		/**
		 * What is for a page or database this Notes has belongs here. Only for the rest is it asked which Notes it was
		 * typed into: this one (it has been deleted) or another. "wait" while that cannot be told.
		 */
		const belongs = (
			mine: { at: number; place?: string },
			...ids: (string | undefined)[]
		) => {
			if (ids.some(has)) return "here";
			// (a time ahead of the clock says that the clock was set back since)
			const newer = treeAt < mine.at && mine.at <= Date.now();
			if (newer || !currentPlace()) return "wait";
			return isElsewhere(mine) ? "elsewhere" : "here";
		};
		for (const record of unsentRecords()) {
			const of = belongs(record, record.noteId, record.databaseId);
			if (of === "elsewhere") elsewhere.push(() => discardRecords([record]));
			if (of === "here")
				byNote.set(record.noteId, [
					...(byNote.get(record.noteId) ?? []),
					record,
				]);
		}
		for (const [noteId, records] of byNote) {
			const node = nodes.find((n) => n.id === noteId);
			const name = named(noteId, "a page");
			const entry = records.find((r) => r.entryId);
			const lost = records.filter((r) => r.stale || r.refused);
			const viewOnly = readOnly || takesNoChanges(noteId);
			const all = !node || node.trashedAt !== null || viewOnly ? records : lost;
			const why =
				node && node.trashedAt !== null
					? entry
						? `The page of an entry of ${named(entry.databaseId, "a database")} is in the trash. Open that entry in the database and choose “Bring it back”; a deleted entry is under ⋯ > Deleted entries.`
						: `${name} is in the trash. Restore it and open it to send the text.`
					: !node
						? "The page it was typed into has been deleted."
						: viewOnly
							? `You may only view ${name} here now.`
							: lost.some((r) => r.refused)
								? `The server refused it as too large for ${name}.`
								: `${name} was changed elsewhere where you typed, or neod was put back to an older state, before this text arrived.${
										lost.some((r) => r.cut)
											? " What you deleted there was not deleted either."
											: ""
									}`;
			const text = [...new Set(all.map((r) => r.text).filter(Boolean))].join(
				"\n",
			);
			if (why && all.length > 0)
				found.push({
					id: noteId,
					why,
					text,
					discard: () => discardRecords(all),
				});
		}
		waiting.forEach((draft, i) => {
			const clear = () => {
				for (const one of draft.all) clearDraft(one.entryId, one.box);
			};
			const of = belongs(draft, draft.databaseId);
			if (of === "elsewhere") elsewhere.push(clear);
			if (of !== "here") return;
			const database = nodes.find((n) => n.id === draft.databaseId);
			const name = named(draft.databaseId, "a database");
			const entry = entries[i];
			const why = !database
				? "The database of the entry it was typed for has been deleted."
				: database.trashedAt !== null
					? `${name} is in the trash. Restore it to send the text.`
					: entry?.data && entry.data.deletedAt !== null
						? `The entry it was typed for was deleted. Open ${name}, then ⋯ > Deleted entries, to bring it back.`
						: notFound(entry?.error)
							? `The entry of ${name} it was typed for no longer exists.`
							: readOnly
								? `You may only view ${name} here now.`
								: null;
			if (why)
				found.push({
					id: draft.entryId,
					why,
					text: draft.all.map((one) => one.text).join("\n"),
					discard: clear,
				});
		});
		if (elsewhere.length > 0)
			found.push({
				id: ELSEWHERE,
				why: "This device holds unsent text that was typed into another neod at this address.",
				text: "",
				discard: () => {
					for (const discard of elsewhere) discard();
				},
			});
		return found;
	}, [kept, states, nodes, readOnly, treeAt]);

	return (
		<>
			{onlyInWindow() ? (
				<div className="nt-unsent">
					<Banner kind="warn" title="Text is only in this window">
						This browser would not store it. Keep the window open until neod has
						it.
					</Banner>
				</div>
			) : null}
			{left.map(({ id, why, text }) => (
				<div className="nt-unsent" key={id}>
					<Banner
						action={
							<>
								{text ? (
									<Button
										onClick={() =>
											void copyText(text).then((done) =>
												setByHand(done ? null : id),
											)
										}
										size="sm"
									>
										Copy text
									</Button>
								) : null}
								<Button onClick={() => setAsked(id)} size="sm" variant="ghost">
									Discard
								</Button>
							</>
						}
						kind="warn"
						title="Text on this device was not sent"
					>
						{why}
						<span className="nt-unsent-start">
							{id === ELSEWHERE ? "" : text || "Changes without text"}
						</span>
					</Banner>
					{byHand === id ? (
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
				message="The text kept on this device is removed, and cannot be brought back from here; a page that is open still shows it until it is closed or reloaded."
				onConfirm={async () => {
					left.find((l) => l.id === asked)?.discard();
				}}
				onOpenChange={(next) => !next && setAsked(null)}
				open={asked !== null}
				title="Discard unsent text?"
			/>
		</>
	);
}
