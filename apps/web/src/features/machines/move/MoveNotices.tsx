import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { useAttention } from "@/features/home/AttentionCard";
import {
	SettleMoveButton,
	type useSettleMove,
} from "@/features/home/SettleMoveDialog";
import { formatDateTime } from "@/lib/format";
import { useMoveJobs } from "./queries";
import type { Moves } from "./useMoves";

/**
 * What the machines list and a machine's page say about moves: one that runs (with the way to its progress), the original that is kept of
 * the machine on the page, and a move that was interrupted and needs the owner (the server's own words, as on Home).
 */
export function MoveNotices({
	moves,
	machine,
	settle,
}: {
	moves: Moves;
	/** Held by the page or the list: it outlives these notices (see `useSettleMove`). */
	settle: ReturnType<typeof useSettleMove>;
	/** The machine of the page; on the list, every move is told. */
	machine?: { name: string; id?: string; box?: string };
}) {
	const { boxes, originals } = moves;
	const jobs = useMoveJobs(boxes.multi);
	const attention = useAttention({ enabled: boxes.multi });
	if (!boxes.multi) return null;
	const name = (id: string) => boxes.byId.get(id)?.name ?? "the other box";
	const running = (jobs.data ?? []).filter(
		(j) => !machine || j.target === machine.name,
	);
	// (a machine that is on neither box has no detail: its page knows the name, the original of its move the rest)
	const uuid =
		machine?.id ?? originals?.find((o) => o.name === machine?.name)?.uuid;
	const stuck = attention.filter(
		(item) =>
			item.id.startsWith("machine-move:") &&
			(!machine || item.id === `machine-move:${uuid}`),
	);
	const kept = machine
		? originals?.find(
				(o) =>
					o.uuid === machine.id &&
					o.toBox === machine.box &&
					o.state === "kept",
			)
		: undefined;
	if (running.length === 0 && stuck.length === 0 && !kept) return null;

	return (
		<div className="mch-mv-notices">
			{running.map((job) => {
				const original = originals?.find((o) => o.name === job.target);
				const back = job.kind === "machine.moveback";
				const target = original
					? name(back ? original.fromBox : original.toBox)
					: "the other box";
				return (
					<Banner
						key={job.id}
						kind="info"
						title={
							back
								? `${job.target} is going back to ${target}`
								: `${job.target} is being moved to ${target}`
						}
						action={
							// the row of the original names the two boxes: the dialog waits for it
							original ? (
								<Button size="sm" onClick={() => moves.follow(job)}>
									Show progress
								</Button>
							) : undefined
						}
					>
						It cannot be started, changed or deleted until that is done.
					</Banner>
				);
			})}
			{stuck.map((item) => (
				<Banner
					key={item.id}
					kind={item.level === "error" ? "error" : "warn"}
					title={item.title}
					action={
						item.action === "settle-move" ? (
							<SettleMoveButton onClick={() => settle.open(item.id)} />
						) : undefined
					}
				>
					{item.detail}
				</Banner>
			))}
			{kept && running.length === 0 ? (
				<Banner
					kind="info"
					title={`Moved here from ${name(kept.fromBox)} on ${formatDateTime(kept.movedAt)}`}
					action={
						<span className="row g8">
							{moves.originalMenu(kept).reason ? null : (
								<>
									<Button
										size="sm"
										onClick={() =>
											moves.goBack({
												name: kept.name,
												from: kept.fromBox,
												to: kept.toBox,
											})
										}
									>
										Go back to {name(kept.fromBox)}…
									</Button>
									<Button
										size="sm"
										variant="danger"
										onClick={() => moves.remove(kept)}
									>
										Delete the original…
									</Button>
								</>
							)}
						</span>
					}
				>
					Its original is kept on {name(kept.fromBox)}, switched off.
					{moves.originalMenu(kept).reason
						? ` ${moves.originalMenu(kept).reason}`
						: ""}
				</Banner>
			) : null}
		</div>
	);
}
