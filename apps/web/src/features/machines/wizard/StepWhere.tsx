import type { BoxView, HostCapacity } from "@neo/shared";
import { formatBytes, formatMemoryMiB } from "@/features/machines/format";
import { WhereCard } from "@/features/machines/wizard/WhereCard";
import {
	figuresOf,
	type ImageBring,
	type ImageBroken,
	type WhereNeed,
	type WhereVerdict,
	whereVerdict,
} from "@/features/machines/wizard/where";

const GIB = 1024 ** 3;

/** What the Where step knows about one box: its room (once read) and whether the image the machine installs from is there. */
export type BoxRoom = {
	capacity?: HostCapacity;
	error?: string;
	/** The image the machine installs from cannot be used from any box. */
	missingImage?: string;
	/** The image lies on another box and is copied or read from there. */
	bring?: ImageBring;
	/** A copy of the image to this box is running, or broke off. */
	broken?: ImageBroken;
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
					bring: room?.bring,
					broken: room?.broken,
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
					const room = rooms.get(box.id);
					const capacity = room?.capacity;
					const diskBytes =
						need.diskGiB * GIB +
						(room?.bring?.how === "copy" ? room.bring.bytes : 0);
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
									(away ? 0 : diskBytes)) /
									figures.diskTotalBytes) *
								100
							: 0;
					const memoryOk = figures
						? figures.memoryFreeMiB >= need.memoryMiB
						: true;
					const diskOk = figures
						? figures.diskFreeBytes * 0.98 >= diskBytes
						: true;
					return (
						<WhereCard
							key={box.id}
							box={box}
							checked={picked === box.id && !away}
							disabled={away}
							onPick={() => onPick(box.id)}
							bars={[
								{
									label: "Free memory",
									right: figures
										? `${formatMemoryMiB(figures.memoryFreeMiB)} of ${formatMemoryMiB(figures.memoryTotalMiB)}`
										: "—",
									value: memoryAfter,
									kind: memoryOk ? undefined : "bad",
									ariaLabel: `Memory of ${box.name} after this machine`,
								},
								{
									label: "Free disk",
									right: figures
										? `${formatBytes(figures.diskFreeBytes)} of ${formatBytes(figures.diskTotalBytes)}`
										: "—",
									value: diskAfter,
									kind: diskOk ? undefined : "bad",
									ariaLabel: `Disk of ${box.name} after this machine`,
								},
							]}
							verdict={{
								ok: verdict.state === "fits",
								icon:
									verdict.state === "fits"
										? "check-circle"
										: away
											? "power"
											: "x-circle",
								title: verdict.title,
								text: verdict.text,
							}}
						/>
					);
				})}
			</div>
		</div>
	);
}
