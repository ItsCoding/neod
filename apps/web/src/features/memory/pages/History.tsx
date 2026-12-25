// What a page said before, beside it: every wording neod or the Assistant wrote, newest first, and the way back for what
// was taken out. A paragraph the owner took out stays out until "Show again".

import type { MemoryPageView } from "@neo/shared";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/empty";
import { useToast } from "@/components/ui/toast";
import { errorText, neoCode } from "@/lib/errors";
import { formatDateTime } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { visible } from "../safe-text";
import { type HistoryRow, historyRows, shownParagraphs } from "./model";
import { useMemoryChanged, usePageHistory } from "./queries";

const GONE_FOR_GOOD =
	"neod cannot show this text again: what it rested on no longer holds.";

const keyOf = (row: HistoryRow) => `${row.paragraph}:${row.n}`;

const ACTION_WORDS = {
	back: "Go back to this version",
	again: "Removed by you: show again",
	delete: "Delete",
} as const;

export function PageHistory({
	page,
	onClose,
}: {
	page: string;
	onClose: () => void;
}) {
	const history = usePageHistory(page);
	const changed = useMemoryChanged();
	const toast = useToast();
	const [picked, setPicked] = useState<string | null>(null);
	const [problem, setProblem] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [asked, setAsked] = useState<HistoryRow | null>(null);
	const rows = history.data ? historyRows(history.data) : null;
	const row = rows?.find((r) => keyOf(r) === picked) ?? rows?.[0];

	/** A way back says it worked only where the paragraph is on the page afterwards. */
	const run = async (
		what: () => Promise<MemoryPageView>,
		paragraph: string,
		done: string,
		back: boolean,
	) => {
		setBusy(true);
		setProblem(null);
		try {
			const view = await what();
			if (back && !shownParagraphs(view).has(paragraph))
				setProblem(GONE_FOR_GOOD);
			else {
				toast(done);
				setPicked(null);
			}
		} catch (cause) {
			setProblem(
				back && neoCode(cause) === "NOT_FOUND"
					? GONE_FOR_GOOD
					: errorText(cause),
			);
		} finally {
			setBusy(false);
			changed();
		}
	};

	const act = (row: HistoryRow) => {
		const { paragraph, n } = row;
		if (row.action === "delete") setAsked(row);
		else if (row.action === "back")
			void run(
				() => trpcClient.memory.pages.restoreVersion.mutate({ paragraph, n }),
				paragraph,
				"Brought back",
				true,
			);
		else
			void run(
				() => trpcClient.memory.pages.showAgain.mutate({ paragraph }),
				paragraph,
				"Shown again",
				true,
			);
	};

	return (
		<aside className="mp-history" aria-label="History">
			<div className="mp-history-h">
				<h2>History</h2>
				<Button
					size="sm"
					variant="ghost"
					icon="x"
					iconOnly
					aria-label="Close the history"
					onClick={onClose}
				/>
			</div>
			{!rows ? (
				history.error ? (
					<Banner kind="error" title="The history could not be read">
						{errorText(history.error)}
					</Banner>
				) : (
					<Skeleton />
				)
			) : rows.length === 0 ? (
				<p className="dim mp-pad">Nothing has been written on this page yet.</p>
			) : (
				<div className="mp-history-b">
					<ul>
						{rows.map((r) => (
							<li key={keyOf(r)}>
								<button
									type="button"
									aria-pressed={row === r}
									onClick={() => {
										setPicked(keyOf(r));
										setProblem(null);
									}}
								>
									<span className="row g8">
										<b className="t12">{formatDateTime(r.when)}</b>
										<span
											className={r.who === "You" ? "badge badge-info" : "badge"}
										>
											{r.who}
										</span>
									</span>
									<span className="dim t12">{r.what}</span>
									<span className="t12 truncate" dir="auto">
										{visible(r.text)}
									</span>
								</button>
							</li>
						))}
					</ul>
					{row ? (
						<div className="mp-changed">
							<span className="dim t11">What changed</span>
							{row.before !== null ? (
								<del dir="auto">{visible(row.before)}</del>
							) : null}
							<ins dir="auto">{visible(row.text)}</ins>
							{problem ? <Banner kind="warn">{problem}</Banner> : null}
							{row.action ? (
								<Button
									size="sm"
									variant={row.action === "delete" ? "danger" : undefined}
									loading={busy}
									onClick={() => act(row)}
								>
									{ACTION_WORDS[row.action]}
								</Button>
							) : null}
						</div>
					) : null}
				</div>
			)}
			<ConfirmDialog
				open={asked !== null}
				onOpenChange={(open) => {
					if (!open) setAsked(null);
				}}
				title="Take this paragraph off the page?"
				message="neod does not write it again. You can show it again from this history."
				confirmLabel="Take it off"
				danger
				onConfirm={() => {
					const row = asked;
					setAsked(null);
					if (!row) return;
					void run(
						() =>
							trpcClient.memory.pages.remove.mutate({
								paragraph: row.paragraph,
							}),
						row.paragraph,
						"Taken off the page",
						false,
					);
				}}
			/>
		</aside>
	);
}
