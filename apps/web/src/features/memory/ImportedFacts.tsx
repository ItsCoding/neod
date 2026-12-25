import type { MemoryImportedDraw } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { errorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { BannerLink } from "./draw-state";
import { plural } from "./model";
import { memoryKeys, useImportedDraw } from "./queries";
import { useFocusBack } from "./use-focus-back";

// Drawing facts from the imported notes: what it would cost, beside the button that starts it, and how far a run is.
// Asking the price sends nothing; only the button does.

const usd = (amount: number) => `$${amount.toFixed(2)}`;
const what = ({ notes, summaries }: MemoryImportedDraw) =>
	[
		notes > 0 || summaries === 0 ? plural(notes, "note") : null,
		summaries > 0
			? plural(summaries, "session summary", "session summaries")
			: null,
	]
		.filter(Boolean)
		.join(" and ");
const drawnText = (facts: number) =>
	`${plural(facts, "fact")} drawn from them so far.`;

const Line = ({
	children,
	actions,
}: {
	children?: ReactNode;
	actions?: ReactNode;
}) => (
	<div className="mm-imp-row">
		<div className="mm-imp-main">
			<b>Draw facts from them</b>
			{children}
		</div>
		{actions ? <div className="mm-imp-acts">{actions}</div> : null}
	</div>
);

/** `held`: how many notes and summaries neod holds now; the price is asked again when that changes. */
export function ImportedFacts({ held }: { held: number }) {
	const query = useImportedDraw(held);
	const queryClient = useQueryClient();
	const toast = useToast();
	const [asked, setAsked] = useState<MemoryImportedDraw>();
	useFocusBack(asked !== undefined);
	const [busy, setBusy] = useState(false);
	const status = query.data;

	if (!status)
		return query.isError ? (
			<Line
				actions={
					<Button size="sm" onClick={() => void query.refetch()}>
						Retry
					</Button>
				}
			>
				<span>neod could not work out what it would cost.</span>
			</Line>
		) : (
			<Line>
				<span>Working out what it would cost…</span>
			</Line>
		);

	const call = async (run: () => Promise<unknown>) => {
		setBusy(true);
		try {
			await run();
			await queryClient.invalidateQueries({
				queryKey: memoryKeys.importedDraw,
			});
			setAsked(undefined);
		} catch (cause) {
			toast(errorText(cause), { kind: "error" });
		} finally {
			setBusy(false);
		}
	};
	const stop = () =>
		void call(() => trpcClient.memory.imports.claudeMem.stopFacts.mutate());

	const left = status.notes + status.summaries;
	const facts =
		status.facts > 0 ? <span>{drawnText(status.facts)}</span> : null;
	/** What is not read is said, not left to be guessed. */
	const alone =
		status.kept > 0 ? (
			<span>
				{plural(status.kept, "note or summary", "notes and summaries")} not
				read: no folder of their project is answered Yes, or it is under No.
			</span>
		) : null;

	if (status.running)
		return (
			<Line
				actions={
					<Button size="sm" loading={busy} onClick={stop}>
						Stop drawing
					</Button>
				}
			>
				<span>
					{status.overLimit
						? "Your limit for this month is used up. neod goes on next month."
						: status.on && status.key
							? `neod is drawing: ${what(status)} to go.`
							: "Paused: drawing is switched off or has no key."}
				</span>
				{facts}
			</Line>
		);

	if (left === 0)
		return (
			<Line>
				<span>
					{status.facts > 0
						? `${plural(status.facts, "fact")} drawn from them. Nothing is left to read.`
						: "Nothing to read."}
				</span>
				{alone}
			</Line>
		);

	if (!status.on || !status.key)
		return (
			<Line>
				<span>
					{status.key
						? "neod’s model reads the imported notes once. Switch on Draw facts first."
						: "neod’s model reads the imported notes once. It needs a key for Anthropic first."}
				</span>
				<BannerLink
					href={status.key ? "/memory/storage" : "/assistant/settings"}
				>
					{status.key ? "Set up Draw facts" : "Add a key in Assistant settings"}
				</BannerLink>
			</Line>
		);

	return (
		<>
			<Line
				actions={
					<>
						<span className="mm-imp-price">
							About {usd(status.estimatedUsd)}, an estimate
						</span>
						<Button size="sm" onClick={() => setAsked(status)}>
							Draw facts…
						</Button>
					</>
				}
			>
				<span>
					neod’s model reads the imported notes once. Nothing is sent before you
					say so.
				</span>
				{facts}
				{alone}
				{status.failed ? (
					<span role="status">
						The last run did not finish. What it drew is kept.
					</span>
				) : null}
			</Line>
			{asked ? (
				<Dialog
					open
					onOpenChange={(open) => !open && !busy && setAsked(undefined)}
					title="Draw facts from the imported notes"
					subtitle="Once, with your Anthropic key."
					size="sm"
					footer={
						<>
							<Button onClick={() => setAsked(undefined)} disabled={busy}>
								Cancel
							</Button>
							<Button
								variant="primary"
								loading={busy}
								onClick={() =>
									void call(() =>
										trpcClient.memory.imports.claudeMem.drawFacts.mutate({
											at: asked.at,
										}),
									)
								}
							>
								Draw facts
							</Button>
						</>
					}
				>
					<p className="mm-p">
						About <b>{usd(asked.estimatedUsd)}</b> for {what(asked)}, an
						estimate. Your limit this month has {usd(asked.leftUsd)} left.
					</p>
					<Banner kind="info">
						neod stops at your limit and goes on next month. Nothing it draws
						counts as something you said until you confirm it.
					</Banner>
				</Dialog>
			) : null}
		</>
	);
}

/** For the dialog that removes everything imported. */
export const factsGoToo = (facts: number) =>
	facts > 0
		? ` ${plural(facts, "fact")} drawn from them ${facts === 1 ? "goes" : "go"} too.`
		: "";
