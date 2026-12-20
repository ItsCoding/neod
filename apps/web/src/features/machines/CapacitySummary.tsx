import type { HostCapacity } from "@neo/shared";
import { Progress } from "@/components/ui/progress";
import {
	HEAD,
	MEDIUM_VM_MIB,
	roomOf,
	SMALL_VM_MIB,
} from "@/features/machines/CapacityCard";
import { formatMemoryMiB } from "@/features/machines/format";

/** The host capacity in the sidebar of the Machines window: the same numbers as the capacity card, in three lines. */
export function CapacitySummary({ capacity }: { capacity: HostCapacity }) {
	const room = roomOf(capacity);
	const freeMiB = capacity.memoryMiB - capacity.assignedMemoryMiB;
	return (
		<div className="mch-navcap">
			<div className="row between">
				<span>vCPU threads</span>
				<b className="mono">
					{capacity.assignedVcpus} / {capacity.threads}
				</b>
			</div>
			<Progress
				thin
				ariaLabel="vCPU threads assigned"
				value={Math.min(capacity.assignedVcpus, capacity.threads)}
				max={capacity.threads}
				kind={capacity.assignedVcpus >= capacity.threads ? "warn" : undefined}
			/>
			<div className="row between">
				<span>Memory</span>
				<b className="mono">
					{formatMemoryMiB(capacity.assignedMemoryMiB)} /{" "}
					{formatMemoryMiB(capacity.memoryMiB)}
				</b>
			</div>
			<Progress
				thin
				ariaLabel="Memory assigned"
				value={capacity.assignedMemoryMiB}
				max={capacity.memoryMiB}
				kind={
					freeMiB < SMALL_VM_MIB
						? "bad"
						: freeMiB < MEDIUM_VM_MIB
							? "warn"
							: undefined
				}
			/>
			<p className={`mch-room is-${room}`}>{HEAD[room]}</p>
		</div>
	);
}
