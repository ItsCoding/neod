import type { StackDetail } from "@neo/shared";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Tile } from "@/components/ui/table";
import {
	COPY_WORDS,
	DeleteCopyDialog,
	type OldCopy,
	RAN_WORDS,
	useCopyDeletion,
} from "@/features/docker/data/DeleteCopyDialog";
import { EndMoveDialog } from "@/features/docker/data/EndMoveDialog";
import { MoveDataDialog } from "@/features/docker/data/MoveDataDialog";
import {
	MOVE_HASH,
	UNUSED,
	useStackData,
} from "@/features/docker/data/queries";
import { UseOtherDialog } from "@/features/docker/data/UseOtherDialog";
import { formatSize, formatWhen } from "@/features/docker/format";
import { hasChoice, placeText } from "@/features/machines/places";
import { useHostInfo } from "@/lib/host";

const capital = (text: string) => `${text[0]?.toUpperCase()}${text.slice(1)}`;

const UNKNOWN_DISK = "on a disk neod does not know any more";

/**
 * On which disk the app's data lies, "Move data", and the old copies. Nothing is shown while there is no data disk and no old copy: with
 * one disk there is nothing to know.
 */
export function DataCard({ stack }: { stack: StackDetail }) {
	const here = !stack.box || stack.box === "local";
	const data = useStackData(stack.name, here);
	const timeZone = useHostInfo().data?.timeZone;
	const navigate = useNavigate();
	const asked = useRouterState({
		select: (s) => s.location.hash === MOVE_HASH,
	});
	const [moving, setMoving] = useState(asked);
	const [ending, setEnding] = useState(false);
	const [goingOn, setGoingOn] = useState(false);
	const [deleting, setDeleting] = useState<OldCopy | null>(null);
	const [job, setJob] = useState<{ id: string; copy: string } | null>(null);
	useCopyDeletion(job?.id ?? null, () => setJob(null));
	useEffect(() => {
		if (!asked) return;
		setMoving(true);
		// taken once: a reload or a way back to this page does not open it again
		void navigate({ to: ".", hash: "", replace: true });
	}, [asked, navigate]);
	const view = data.data;
	if (
		!view ||
		(!hasChoice(view.places) &&
			view.old.length === 0 &&
			!view.openMove &&
			!view.placeGone &&
			!view.items.some((i) => i.gone))
	)
		return null;
	const { items, places, old } = view;
	const unused = items.filter((i) => i.uses.length === 0);
	const on = [
		...new Set(
			items.map((i) => (i.gone ? UNKNOWN_DISK : placeText(i.place, places))),
		),
	];
	const lost = items.some((i) => i.gone);
	const next = view.placeGone
		? "New data was to go to a disk neod does not know any more. Choose its place again"
		: `New data goes to ${placeText(view.place, places)}`;
	const where = items.length === 0 ? next : on.join(" and ");
	const later =
		items.length > 0 &&
		(on.length > 1 ||
			(view.placeGone ? !lost : on[0] !== placeText(view.place, places)))
			? next
			: null;
	return (
		<Card className="mb12">
			<div className="list">
				<div className="lrow">
					<Tile icon="hard-drive" />
					<div className="name-2">
						<b>{items.length === 0 ? "No data yet" : "This app's data"}</b>
						<span>{where}</span>
						{later ? <span>{later}</span> : null}
						{lost && !view.openMove ? <span>{view.blocked}</span> : null}
						{view.away && !lost && !view.openMove ? (
							<span>{`${stack.name} waits for its data: ${view.away}`}</span>
						) : null}
					</div>
					{hasChoice(places) ? (
						<div className="lrow-trail">
							<Button
								size="sm"
								icon="hard-drive"
								disabledReason={view.blocked ?? undefined}
								onClick={() => setMoving(true)}
							>
								{view.jobId ? "Show the move" : "Move data…"}
							</Button>
						</div>
					) : null}
				</div>
				{view.openMove ? (
					<div className="lrow data-old">
						<Tile icon="alert-triangle" />
						<div className="name-2">
							<b>
								{view.comparing
									? "Both copies are compared once more"
									: "A move is not over"}
							</b>
							<span>{view.blocked}</span>
							{view.comparing && view.comparing.percent !== null ? (
								<span>{`${view.comparing.percent} % compared`}</span>
							) : null}
						</div>
						<Button size="sm" onClick={() => setEnding(true)}>
							End the open move…
						</Button>
					</div>
				) : null}
				{view.other && !view.openMove ? (
					<div className="lrow data-old">
						<Tile icon="archive" />
						<div className="name-2">
							<b>There is another copy</b>
							<span>
								{`On ${view.other.placeName}${view.other.older ? ", older than the data the app waits for" : ", which may be older"}`}
							</span>
							{view.other.skipped ? <span>{view.other.skipped}</span> : null}
						</div>
						<Button
							size="sm"
							disabledReason={
								view.running
									? `${stack.name} is running. Stop it first`
									: undefined
							}
							onClick={() => setGoingOn(true)}
						>
							Go on with it…
						</Button>
					</div>
				) : null}
				{unused.map((i) => (
					<div className="lrow" key={i.id}>
						<Tile icon="archive" />
						<div className="name-2">
							<b>{i.name}</b>
							<span>
								{[
									placeText(i.place, places),
									i.bytes === null ? null : formatSize(i.bytes),
									UNUSED,
								]
									.filter(Boolean)
									.join(" · ")}
							</span>
						</div>
					</div>
				))}
				{old.map((copy) => (
					<div className="lrow data-old" key={copy.id}>
						<Tile icon="archive" />
						<div className="name-2">
							<b>
								{capital(COPY_WORDS[copy.why].which)} copy of {copy.name}
							</b>
							<span>
								{[
									copy.gone
										? `${UNKNOWN_DISK} (${copy.placeName})`
										: placeText(copy.place, places),
									copy.bytes === null ? null : formatSize(copy.bytes),
									`${COPY_WORDS[copy.why].past} ${formatWhen(copy.at, Date.now(), timeZone)}`,
									copy.ran
										? RAN_WORDS[copy.ran].line
										: copy.why === "tried" && "this copy may be the newer one",
								]
									.filter(Boolean)
									.join(" · ")}
							</span>
						</div>
						{job?.copy === copy.id ? (
							<span className="dim">Deleting…</span>
						) : (
							<Button
								size="sm"
								variant={copy.gone ? "secondary" : "danger"}
								disabledReason={
									job
										? "Another copy is being deleted"
										: (copy.held ?? undefined)
								}
								aria-label={
									copy.gone
										? `Take the copy of ${copy.name} off the list`
										: `Delete the ${COPY_WORDS[copy.why].which} copy of ${copy.name}`
								}
								onClick={() => setDeleting({ ...copy, stack: stack.name })}
							>
								{copy.gone
									? "Take off the list"
									: `Delete the ${COPY_WORDS[copy.why].which} copy`}
							</Button>
						)}
					</div>
				))}
			</div>
			{ending ? (
				<EndMoveDialog
					name={stack.name}
					comparing={view.comparing !== null}
					onClose={() => setEnding(false)}
				/>
			) : null}
			{goingOn && view.other ? (
				<UseOtherDialog
					name={stack.name}
					other={view.other}
					timeZone={timeZone}
					onClose={() => setGoingOn(false)}
				/>
			) : null}
			{moving ? (
				<MoveDataDialog
					name={stack.name}
					view={view}
					onClose={() => setMoving(false)}
				/>
			) : null}
			{deleting ? (
				<DeleteCopyDialog
					copy={deleting}
					onClose={() => setDeleting(null)}
					onStarted={(id) => setJob({ id, copy: deleting.id })}
				/>
			) : null}
		</Card>
	);
}
