import type { ImageInfo } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Radio } from "@/components/ui/fields";
import { Tile } from "@/components/ui/table";
import { boxName, boxOf, keyOf, onItsBox } from "@/features/docker/boxes";
import { formatSize } from "@/features/docker/format";
import { imagesKey } from "@/features/docker/queries";
import { messageOf } from "@/features/docker/useStacks";
import { MachineBoxChip } from "@/features/machines/MachineBox";
import type { MachineBoxes } from "@/features/machines/useMachineBoxes";
import { trpcClient } from "@/lib/trpc";

const nameOf = (i: ImageInfo) =>
	i.repo ? `${i.repo}:${i.tag ?? "latest"}` : `<none> ${i.id.slice(0, 12)}`;

/** Prune: images nobody references (`dangling`: no name at all) or every image no container uses. */
export function PruneDialog({
	images,
	boxes,
	onClose,
}: {
	/** What the list shows and can be pruned now: each box of them is pruned by its own call. */
	images: ImageInfo[];
	boxes?: MachineBoxes;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const unused = images.filter(
		(i) => i.usedBy.length === 0 && i.containers === 0,
	);
	const dangling = unused.filter((i) => !i.repo);
	const [all, setAll] = useState(true);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const [result, setResult] = useState<{
		reclaimedBytes: number;
		removed: string[];
	} | null>(null);
	const list = all ? unused : dangling;
	const size = list.reduce((n, i) => n + i.sizeBytes, 0);

	const run = async () => {
		setBusy(true);
		setError(undefined);
		const total = { reclaimedBytes: 0, removed: [] as string[] };
		/** The other box the call in flight is about. */
		let at = "";
		try {
			// a prune is an act of one Docker: one call for each box the list has images of
			const onePerBox = new Map(list.map((i) => [boxOf(i), i]));
			for (const [box, image] of onePerBox) {
				at = boxes && box !== "local" ? `${boxName(image, boxes)}: ` : "";
				const pruned = await trpcClient.docker.images.prune.mutate({
					all,
					...onItsBox(image),
				});
				total.reclaimedBytes += pruned.reclaimedBytes;
				total.removed.push(...pruned.removed);
			}
			setResult(total);
		} catch (cause) {
			setError(`${at}${messageOf(cause, "The prune failed.")}`);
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
			subtitle={`${unused.length} image${unused.length === 1 ? " is" : "s are"} not used by any container`}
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
							disabled={busy || list.length === 0}
							onClick={() => void run()}
						>
							Prune {list.length} image{list.length === 1 ? "" : "s"}
						</Button>
					</>
				)
			}
		>
			<div className="stack-16">
				{result ? (
					<Banner
						kind="success"
						title={`${formatSize(result.reclaimedBytes)} freed`}
					>
						{result.removed.length} image
						{result.removed.length === 1 ? "" : "s"} removed.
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
								{list.map((i) => (
									<div className="lrow" key={`${keyOf(i)} ${nameOf(i)}`}>
										<Tile icon="package" />
										<div className="name-2">
											<b className="mono" style={{ fontSize: 12.5 }}>
												{nameOf(i)}
											</b>
										</div>
										{boxes ? (
											<MachineBoxChip
												machine={{ box: boxOf(i) }}
												boxes={boxes}
											/>
										) : null}
										<span className="mono dim">{formatSize(i.sizeBytes)}</span>
									</div>
								))}
								{list.length === 0 ? (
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
