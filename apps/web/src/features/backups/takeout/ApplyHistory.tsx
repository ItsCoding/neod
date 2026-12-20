import type { TakeoutApplyState, TakeoutApplySummary } from "@neo/shared";
import { Badge, type BadgeKind } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { formatBytes, formatDateTime, useZone } from "../shell/format";

const count = (n: number) => n.toLocaleString("en-US");

const STATE: Record<
	TakeoutApplyState,
	{ label: string; kind: BadgeKind; note?: string }
> = {
	running: {
		label: "Not finished",
		kind: "warn",
		note: "It stopped before the end. Apply the preview again to go on where it was.",
	},
	files: {
		label: "Files done",
		kind: "warn",
		note: "The files are repaired; Immich was not updated. Apply the preview again to finish it.",
	},
	stopped: {
		label: "Stopped",
		kind: "warn",
		note: "Apply the preview again to go on where it stopped.",
	},
	failed: {
		label: "Stopped by an error",
		kind: "error",
		note: "Apply the preview again to go on, or take it back.",
	},
	done: { label: "Done", kind: "success" },
	undoing: {
		label: "Not taken back completely",
		kind: "warn",
		note: "The files are being put back as they were, but taking this repair back did not finish. Immich may not be connected or reached, it may be another Immich than the one this repair was made in (neod checks the user of the key), or the job was stopped. Take it back again with the right Immich connected, or finish without Immich: what neod set there (favourites, albums, dates) then stays.",
	},
	damaged: {
		label: "Damaged record",
		kind: "error",
		note: "The record of what this repair changed is damaged, so not everything could be taken back. What could be was. Close it: closing changes nothing, but neod stops trying, and what it could not take back stays as it is in your files and in Immich.",
	},
	undone: { label: "Taken back", kind: "outline" },
	closed: {
		label: "Closed",
		kind: "outline",
		note: "The record of this repair was damaged and the owner closed it. What neod could not take back stays as it is; its photos are offered again in a new preview.",
	},
};

/** What can be done about photos Immich has not shown yet, by the state of the repair. */
const PENDING_NEXT: Record<TakeoutApplyState, string> = {
	running: "; apply the preview again to go on.",
	files: "; apply the preview again to go on.",
	stopped: "; apply the preview again to go on.",
	failed: "; apply the preview again to go on.",
	done: "; ask again later.",
	undoing: ".",
	damaged: ".",
	undone: ".",
	closed: ".",
};

/** Why a photo was left out of a repair, in words; the worker's reason codes. */
const SKIPPED: Record<string, string> = {
	original_changed: "the photo changed since the preview",
	xmp_changed: "its description file changed since the preview",
	xmp_unreadable: "its description file could not be read",
	unsafe: "its place in the archive is not safe to write",
	source_missing: "the file to add was not in the copy any more",
	source_changed: "the file to add changed since the preview",
	target_exists: "a different file was already there",
};

const skippedWords = (skipped: Record<string, number>): string =>
	Object.entries(skipped)
		.map(
			([reason, n]) =>
				`${count(n)} left alone: ${SKIPPED[reason] ?? "not as planned"}`,
		)
		.join("; ");

/** What a repair did, from counts the worker left: no name of a photo is in here. */
export function applyWords(a: TakeoutApplySummary): string[] {
	const out: string[] = [];
	const f = a.files;
	if (f.written) out.push(`${count(f.written)} description files written`);
	if (f.links) out.push(`${count(f.links)} added to Immich's folder as links`);
	if (f.copies)
		out.push(
			`${count(f.copies)} copied into Immich's folder${f.bytes ? ` (${formatBytes(f.bytes)})` : ""}`,
		);
	const i = a.immich;
	if (i.favourites) out.push(`${count(i.favourites)} favourites marked`);
	if (i.albumsMade) out.push(`${count(i.albumsMade)} albums made`);
	if (i.albumed) out.push(`${count(i.albumed)} photos put in albums`);
	if (i.archived) out.push(`${count(i.archived)} archived`);
	if (i.notImported)
		out.push(`${count(i.notImported)} not in Immich (not imported there)`);
	const left = skippedWords(a.skipped);
	if (left) out.push(left);
	return out;
}

/** The repairs that were made, newest first; only the newest that is not taken back can be undone. */
export function ApplyHistory({
	applies,
	busy,
	onUndo,
	undoing,
	onRecheck,
	rechecking,
	immichConnected,
	onFinishWithout,
	finishing,
	onClose,
	closing,
}: {
	applies: TakeoutApplySummary[];
	/** Another Google Photos job runs, or iCloud is being copied. */
	busy: string | null;
	onUndo: (applyId: string) => void;
	undoing: boolean;
	/** Asks Immich again about the photos a finished repair has pending (the same repair, nothing is applied again). */
	onRecheck: (applyId: string) => void;
	rechecking: boolean;
	immichConnected: boolean;
	/** Finishes a repair that waits for Immich without Immich (what neo set in Immich stays). */
	onFinishWithout: (applyId: string) => void;
	finishing: boolean;
	/** Gives up on a repair whose record is damaged: nothing more is taken back, nothing is changed. */
	onClose: (applyId: string) => void;
	closing: boolean;
}) {
	const zone = useZone();
	if (applies.length === 0) return null;
	return (
		<Card
			title="What was repaired"
			subtitle="Every repair can be taken back, the newest one first."
		>
			<ul className="stack-12" aria-label="Repairs">
				{applies.map((a) => {
					const state = STATE[a.state];
					const words = applyWords(a);
					return (
						<li key={a.id} className="stack-8">
							<div className="row between wrap-f g8">
								<span>
									{formatDateTime(a.at, zone)}{" "}
									{a.first20 ? "(the try on 20 photos)" : ""}{" "}
									<Badge kind={state.kind}>{state.label}</Badge>
								</span>
								{a.undoable ? (
									<Button
										size="sm"
										icon="undo"
										loading={undoing}
										{...(busy ? { disabledReason: busy } : {})}
										onClick={() => onUndo(a.id)}
									>
										Take it back
									</Button>
								) : null}
								{a.state === "damaged" ? (
									<Button
										size="sm"
										loading={closing}
										{...(busy ? { disabledReason: busy } : {})}
										onClick={() => onClose(a.id)}
									>
										Close it as it is
									</Button>
								) : null}
								{a.undoable && a.state === "undoing" ? (
									<Button
										size="sm"
										loading={finishing}
										{...(busy ? { disabledReason: busy } : {})}
										onClick={() => onFinishWithout(a.id)}
									>
										Finish without Immich
									</Button>
								) : null}
							</div>
							{words.length > 0 ? (
								<p className="bk-help">{words.join(". ")}.</p>
							) : null}
							{state.note ? <p className="bk-help">{state.note}</p> : null}
							{a.state === "damaged" ? (
								<p className="bk-help">
									{a.undoable
										? "Taking it back again reads the record once more and takes back what can be read."
										: "A newer repair has to be taken back first, or this one closed, before the older repairs can be taken back."}
								</p>
							) : null}
							{a.pending > 0 ? (
								<div className="row between wrap-f g8">
									<p className="bk-help">
										{`Immich has not shown the new date of ${count(a.pending)} ${a.pending === 1 ? "photo" : "photos"} yet. It reads them in its own time${PENDING_NEXT[a.state]}`}
									</p>
									{a.state === "done" && !a.undone ? (
										<Button
											size="sm"
											icon="refresh"
											loading={rechecking}
											{...(busy
												? { disabledReason: busy }
												: !immichConnected
													? { disabledReason: "Immich is not connected." }
													: {})}
											onClick={() => onRecheck(a.id)}
										>
											Check Immich again
										</Button>
									) : null}
								</div>
							) : null}
						</li>
					);
				})}
			</ul>
		</Card>
	);
}
