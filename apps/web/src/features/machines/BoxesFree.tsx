import type { BoxView, HostCapacity } from "@neo/shared";
import { useQueries } from "@tanstack/react-query";
import { BoxChip } from "@/components/BoxChip";
import { formatBytes, formatMemoryMiB } from "@/features/machines/format";
import { capacityKey, useCapacity } from "@/features/machines/queries";
import type { MachineBoxes } from "@/features/machines/useMachineBoxes";
import { figuresOf } from "@/features/machines/wizard/where";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval } from "@/lib/visible-interval";

const REFRESH_MS = 30_000;

/** What a box that is not online is called in the list of free room (its old numbers are not shown). */
const AWAY: Record<BoxView["link"], string> = {
	online: "",
	offline: "offline",
	connecting: "connecting",
	mismatch: "other version",
	refused: "refused",
};

/**
 * What each box has free (memory not yet given to machines, room in machine storage), read as the Where step reads it. A box that
 * is not online is not asked, so it never shows the numbers of the time it was.
 */
export function useBoxCapacities(
	boxes: MachineBoxes,
): Map<string, { capacity?: HostCapacity; error?: boolean }> {
	const local = useCapacity();
	const others = boxes.boxes.filter((b) => b.id !== "local");
	const interval = useInFrontInterval(REFRESH_MS, capacityKey);
	const reads = useQueries({
		queries: others.map((box) => ({
			queryKey: [...capacityKey, box.id],
			queryFn: (): Promise<HostCapacity> =>
				trpcClient.machines.capacity.query({ box: box.id }),
			enabled: box.link === "online",
			refetchInterval: interval,
		})),
	});
	const result = new Map<string, { capacity?: HostCapacity; error?: boolean }>([
		["local", { capacity: local.data, error: local.isError }],
	]);
	others.forEach((box, i) => {
		const read = reads[i];
		result.set(box.id, { capacity: read?.data, error: read?.isError });
	});
	return result;
}

/** The sidebar part "Free on each box": the box's chip, then its free memory and disk, or why there are no numbers. */
export function FreeOnBoxes({
	boxes,
	capacities,
}: {
	boxes: readonly BoxView[];
	capacities: ReadonlyMap<string, { capacity?: HostCapacity; error?: boolean }>;
}) {
	return (
		<div className="mch-navfree">
			{boxes.map((box) => {
				const read = capacities.get(box.id);
				const away = box.link !== "online";
				const figures =
					!away && read?.capacity ? figuresOf(read.capacity) : undefined;
				return (
					<div className="mch-navfree-row" key={box.id}>
						<div className="row g6">
							<BoxChip name={box.name} color={box.color} />
							{away ? <span>{AWAY[box.link]}</span> : null}
						</div>
						<div>
							{figures
								? `${formatMemoryMiB(figures.memoryFreeMiB)} memory · ${formatBytes(figures.diskFreeBytes)} disk`
								: away
									? "Not known while it is away"
									: read?.error
										? "Not read"
										: "Reading…"}
						</div>
					</div>
				);
			})}
		</div>
	);
}
