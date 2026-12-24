import type { ImageInfo } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Radio } from "@/components/ui/fields";
import { Tile } from "@/components/ui/table";
import {
	boxName,
	boxOf,
	held,
	keyOf,
	onBox,
	onItsBox,
} from "@/features/docker/boxes";
import { formatSize } from "@/features/docker/format";
import { imagesKey } from "@/features/docker/queries";
import { messageOf } from "@/features/docker/useStacks";
import { MachineBoxChip } from "@/features/machines/MachineBox";
import type { MachineBoxes } from "@/features/machines/useMachineBoxes";
import { useWideLayout } from "@/features/native/app-host";
import { trpcClient } from "@/lib/trpc";

const nameOf = (i: ImageInfo) =>
	i.repo ? `${i.repo}:${i.tag ?? "latest"}` : `<none> ${i.id.slice(0, 12)}`;

/** One row of the image list: an image has one for each of its tags. */
const rowKey = (i: ImageInfo) => `${keyOf(i)} ${i.repo}:${i.tag}`;

const isUnused = (i: ImageInfo) => i.usedBy.length === 0 && i.containers === 0;

/** One row for each image: its names are rows of their own, and they are one image in a count and in a size. */
export const imagesOf = <T extends { id: string; box?: string }>(rows: T[]) => [
	...new Map(rows.map((i) => [keyOf(i), i])).values(),
];

/**
 * The rows a prune can take. An image that one of its names shows in use stays whole (Docker removes none of its names),
 * so the dialog never offers it: what it offers is all unused, and any use it sees later is a change.
 */
export function prunableRows(images: ImageInfo[]): ImageInfo[] {
	const used = new Set(images.filter((i) => !isUnused(i)).map(keyOf));
	return images.filter((i) => !used.has(keyOf(i)));
}

/**
 * Prune: images nobody references (`dangling`: no name at all) or every image no container uses. It removes of those the
 * dialog was opened with, or fewer, never another one.
 */
export function PruneDialog({
	opened,
	images,
	boxes,
	onClose,
}: {
	/** What could be pruned when the dialog was opened. */
	opened: ImageInfo[];
	/** Every image of the list now: each box is pruned by its own call. */
	images: ImageInfo[];
	boxes: MachineBoxes;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const wide = useWideLayout();
	const [all, setAll] = useState(true);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const [result, setResult] = useState<{
		reclaimedBytes: number;
		removed: string[];
		left: string[];
	} | null>(null);
	/** Boxes a run has pruned before it failed on a later one: the dialog is done with them. */
	const [done, setDone] = useState<string[]>([]);
	/** What those boxes left out: a later try no longer looks at them. */
	const [keptBefore, setKeptBefore] = useState<string[]>([]);
	const unused = prunableRows(opened).filter((i) => !done.includes(boxOf(i)));
	const scoped = all ? unused : unused.filter((i) => !i.repo);

	const listed = new Map(images.map((i) => [rowKey(i), i]));
	const showed = new Set(opened.map(rowKey));
	/** How an image is no longer what the dialog showed. */
	const changed = (i: ImageInfo) => {
		if (!listed.has(rowKey(i))) return "gone";
		const tags = images.filter((other) => keyOf(other) === keyOf(i));
		if (!tags.every(isUnused)) return "in use";
		return tags.every((other) => showed.has(rowKey(other)))
			? undefined
			: "tagged again";
	};
	const named = (i: ImageInfo) => onBox(nameOf(i), i, boxes);
	const { list, left, why } = held(
		scoped,
		(i) => listed.get(rowKey(i)),
		boxes,
		named,
		changed,
	);
	// an entry of another box stays in the list when it changed: it is not among what the figures count
	const still = imagesOf(list.filter((i) => !changed(i)));
	// never "0 images" while the dialog shows some: then it keeps its number and is off
	const count = still.length || imagesOf(scoped).length;
	const size = still.reduce((n, i) => n + i.sizeBytes, 0);
	const offered = imagesOf(unused.filter((i) => !changed(i))).length;

	const run = async () => {
		if (why) return;
		setBusy(true);
		setError(undefined);
		const total = {
			reclaimedBytes: 0,
			removed: [] as string[],
			left: [...keptBefore, ...left.filter((l) => !keptBefore.includes(l))],
		};
		/** The other box the call in flight is about. */
		let at = "";
		/** What the boxes before it have removed: a failure does not undo it. */
		const before: string[] = [];
		try {
			// a prune is an act of one Docker: one call for each box, with the images it may remove
			for (const box of new Set(list.map(boxOf))) {
				const rows = list.filter((i) => boxOf(i) === box);
				const [first] = rows;
				if (!first) continue;
				at = box === "local" ? "" : `${boxName(first, boxes)}: `;
				const pruned = await trpcClient.docker.images.prune.mutate({
					all,
					only: [...new Set(rows.map((i) => i.id))],
					...onItsBox(first),
				});
				total.reclaimedBytes += pruned.reclaimedBytes;
				total.removed.push(...pruned.removed);
				const gone = new Set(pruned.removed);
				const stayed = imagesOf(rows)
					.filter((i) => !gone.has(i.id))
					.map((i) => `${named(i)} (still there)`);
				total.left.push(...stayed);
				const changedHere = held(
					scoped.filter((i) => boxOf(i) === box),
					(i) => listed.get(rowKey(i)),
					boxes,
					named,
					changed,
				).left;
				setKeptBefore((kept) => [...kept, ...changedHere, ...stayed]);
				const n = pruned.removed.length;
				before.push(
					` Before that, ${n} image${n === 1 ? " was" : "s were"} removed from ${boxes.byId.get(box)?.name ?? "this server"} (${formatSize(pruned.reclaimedBytes)} freed).`,
				);
				setDone((boxesDone) => [...boxesDone, box]);
			}
			setResult(total);
		} catch (cause) {
			const out = total.left.length
				? ` Not removed: ${total.left.join(", ")}.`
				: "";
			setError(
				`${at}${messageOf(cause, "The prune failed.")}${before.join("")}${out}`,
			);
		} finally {
			void queryClient.invalidateQueries({ queryKey: imagesKey });
			setBusy(false);
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Prune unused images"
			subtitle={`${offered} image${offered === 1 ? " is" : "s are"} not used by any container`}
			icon="trash"
			size="md"
			footer={
				result ? (
					<Button variant="primary" onClick={onClose}>
						Done
					</Button>
				) : (
					<>
						<Button onClick={onClose}>Cancel</Button>
						<Button
							variant="danger"
							icon="trash"
							loading={busy}
							disabled={busy || list.length === 0 || Boolean(why)}
							onClick={() => void run()}
						>
							Prune {count} image{count === 1 ? "" : "s"}
						</Button>
					</>
				)
			}
		>
			<div className="stack-16">
				{/* above the list, which may be long: why the button is off is not to be scrolled to */}
				{why && !busy && !result ? (
					<Banner kind="warn">{why} Nothing is pruned.</Banner>
				) : null}
				{result ? (
					<Banner
						kind="success"
						title={`${formatSize(result.reclaimedBytes)} freed`}
					>
						{result.removed.length} image
						{result.removed.length === 1 ? "" : "s"} removed.
						{result.left.length
							? ` Not removed: ${result.left.join(", ")}.`
							: ""}
					</Banner>
				) : (
					<>
						<div className="stack-8">
							<Radio
								name="prune-scope"
								label="All unused images"
								desc="Every image no container uses, including the backup (restic) image and the images of earlier revisions that a rollback needs. They are pulled again when a backup or rollback needs them, which takes the internet and costs bandwidth."
								checked={all}
								onChange={() => setAll(true)}
							/>
							<Radio
								name="prune-scope"
								label="Dangling images only"
								desc="Untagged leftovers of earlier pulls and updates."
								checked={!all}
								onChange={() => setAll(false)}
							/>
						</div>
						<div className="card tbl-card">
							<div className="list dkr-prunelist">
								{scoped.map((i) => {
									const how = changed(i);
									const chip = (
										<MachineBoxChip machine={{ box: boxOf(i) }} boxes={boxes} />
									);
									return (
										<div className="lrow" key={rowKey(i)}>
											<Tile icon="package" />
											<div className="name-2">
												<b className="mono" style={{ fontSize: 12.5 }}>
													{how ? `${nameOf(i)} (${how})` : nameOf(i)}
												</b>
												{wide ? null : chip}
											</div>
											{wide ? chip : null}
											<span className="mono dim">
												{formatSize(i.sizeBytes)}
											</span>
										</div>
									);
								})}
								{scoped.length === 0 ? (
									<div className="dkr-fsempty">Nothing to prune.</div>
								) : null}
							</div>
							<div className="dkr-prune-f">
								<span>Reclaimable space</span>
								<b className="mono">{formatSize(size)}</b>
							</div>
						</div>
					</>
				)}
				{error ? (
					<Banner kind="error" title="Could not prune">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}
