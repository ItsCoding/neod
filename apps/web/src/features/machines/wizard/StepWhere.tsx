import type { BoxView, HostCapacity } from "@neo/shared";
import { BoxTile } from "@/components/BoxChip";
import { Icon } from "@/components/icons";
import { Progress } from "@/components/ui/progress";
import { formatBytes, formatMemoryMiB } from "@/features/machines/format";
import {
	figuresOf,
	type WhereNeed,
	type WhereVerdict,
	whereVerdict,
} from "@/features/machines/wizard/where";

const GIB = 1024 ** 3;

/** What the Where step knows about one box: its room (once read) and whether the image the machine installs from is there. */
export type BoxRoom = {
	capacity?: HostCapacity;
	error?: string;
	/** The image the machine installs from is not in this box's library. */
	missingImage?: string;
	/** The library of the box is being read, or could not be read: whether the image is there is not known. */
	imageRead?: "reading" | "failed";
};

/** The verdict of every box for this machine; the wizard uses it to hold Next back. */
export function verdictsFor(
	boxes: readonly BoxView[],
	rooms: ReadonlyMap<string, BoxRoom>,
	need: WhereNeed,
): Map<string, WhereVerdict> {
	const local = boxes.find((b) => b.id === "local") ?? (boxes[0] as BoxView);
	return new Map(
		boxes.map((box) => {
			const room = rooms.get(box.id);
			return [
				box.id,
				whereVerdict({
					box,
					local,
					capacity: room?.capacity,
					capacityError: room?.error,
					need,
					missingImage: room?.missingImage,
					imageRead: room?.imageRead,
				}),
			];
		}),
	);
}

/**
 * Step "Where" (only with a second box): each box with what it has free, and whether this machine fits it. The bars show the box
 * after the machine is on it. A box that cannot take it says why, and Next waits until one that can is picked.
 */
export function StepWhere({
	boxes,
	rooms,
	need,
	picked,
	onPick,
}: {
	boxes: readonly BoxView[];
	rooms: ReadonlyMap<string, BoxRoom>;
	need: WhereNeed;
	picked: string;
	onPick: (id: string) => void;
}) {
	const verdicts = verdictsFor(boxes, rooms, need);
	return (
		<div className="stack-16">
			<p className="t2">
				Each box shows what it has free. Pick the box this machine will run on.
			</p>
			<div className="bx-plan">
				<span>This machine needs</span>
				<span>
					<b>{formatMemoryMiB(need.memoryMiB)}</b> memory
				</span>
				<span>
					<b>{need.vcpus}</b> {need.vcpus === 1 ? "processor" : "processors"}
				</span>
				<span>
					<b>{formatBytes(need.diskGiB * GIB)}</b> disk
				</span>
			</div>
			<div className="bx-where" role="radiogroup" aria-label="Box">
				{boxes.map((box) => {
					const verdict = verdicts.get(box.id) as WhereVerdict;
					const capacity = rooms.get(box.id)?.capacity;
					const figures = capacity ? figuresOf(capacity) : undefined;
					const away = verdict.state === "away";
					const memoryAfter =
						figures && figures.memoryTotalMiB > 0
							? ((figures.memoryTotalMiB -
									figures.memoryFreeMiB +
									(away ? 0 : need.memoryMiB)) /
									figures.memoryTotalMiB) *
								100
							: 0;
					const diskAfter =
						figures && figures.diskTotalBytes > 0
							? ((figures.diskTotalBytes -
									figures.diskFreeBytes +
									(away ? 0 : need.diskGiB * GIB)) /
									figures.diskTotalBytes) *
								100
							: 0;
					const memoryOk = figures
						? figures.memoryFreeMiB >= need.memoryMiB
						: true;
					const diskOk = figures
						? figures.diskFreeBytes * 0.98 >= need.diskGiB * GIB
						: true;
					return (
						<label className="bx-wcard" key={box.id}>
							<input
								type="radio"
								name="where"
								value={box.id}
								checked={picked === box.id && !away}
								disabled={away}
								onChange={() => onPick(box.id)}
							/>
							<div className="bx-wh">
								<BoxTile color={box.color} local={box.id === "local"} small />
								<div className="name-2">
									<b>{box.name}</b>
									<span className="mono">{box.address || "—"}</span>
								</div>
								<span className="rc-r">
									<Icon name="check" />
								</span>
							</div>
							<div className="bx-wm">
								<div>
									<Progress
										label="Free memory"
										right={
											figures
												? `${formatMemoryMiB(figures.memoryFreeMiB)} of ${formatMemoryMiB(figures.memoryTotalMiB)}`
												: "—"
										}
										value={memoryAfter}
										kind={memoryOk ? undefined : "bad"}
										ariaLabel={`Memory of ${box.name} after this machine`}
									/>
								</div>
								<div>
									<Progress
										label="Free disk"
										right={
											figures
												? `${formatBytes(figures.diskFreeBytes)} of ${formatBytes(figures.diskTotalBytes)}`
												: "—"
										}
										value={diskAfter}
										kind={diskOk ? undefined : "bad"}
										ariaLabel={`Disk of ${box.name} after this machine`}
									/>
								</div>
							</div>
							<div
								className={`bx-verdict ${verdict.state === "fits" ? "is-ok" : "is-no"}`}
							>
								<Icon
									name={
										verdict.state === "fits"
											? "check-circle"
											: away
												? "power"
												: "x-circle"
									}
								/>
								<span>
									<b>{verdict.title}</b> {verdict.text}
								</span>
							</div>
						</label>
					);
				})}
			</div>
		</div>
	);
}
