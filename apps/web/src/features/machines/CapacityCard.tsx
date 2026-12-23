import type { HostCapacity } from "@neo/shared";
import { Icon, type IconName } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { UsageBar } from "@/components/ui/usage-bar";
import { formatBytes, formatMemoryMiB } from "@/features/machines/format";

const GIB_MIB = 1024;
/** Unassigned RAM from which one more medium VM (6 GB) fits comfortably. */
export const MEDIUM_VM_MIB = 6 * GIB_MIB;
/** Unassigned RAM below which no VM is recommended. */
export const SMALL_VM_MIB = 2 * GIB_MIB;

type Room = "medium" | "small" | "none";

/** How much room a new machine has, from the host numbers only. */
export function roomOf(c: HostCapacity): Room {
	const freeMiB = c.memoryMiB - c.assignedMemoryMiB;
	if (c.belowReserve || freeMiB < SMALL_VM_MIB) return "none";
	return freeMiB >= MEDIUM_VM_MIB ? "medium" : "small";
}

/** The headline of each case (the sidebar summary shows it too). */
export const HEAD: Record<Room, string> = {
	medium: "Room for one more medium machine",
	small: "Room for a small machine",
	none: "No room for another machine",
};

const ICON: Record<Room, IconName> = {
	medium: "check-circle",
	small: "alert-triangle",
	none: "x-circle",
};

/** What the vCPU threads are, in words: free (some or all), exactly all assigned, or more assigned than there are. */
function threadsState(c: HostCapacity) {
	const free = c.threads - c.assignedVcpus;
	if (free > 0)
		return {
			free,
			// the sentence in the headline and the line under the bar
			sentence: `${free} of ${c.threads} CPU ${c.threads === 1 ? "thread" : "threads"} ${free === 1 ? "is" : "are"} not assigned yet.`,
			note: `${free} ${free === 1 ? "thread" : "threads"} free`,
		};
	if (free === 0)
		return {
			free,
			sentence: "CPU threads are fully assigned, so new machines share them.",
			note: "Fully assigned, shared when busy",
		};
	return {
		free,
		sentence: "CPU threads are oversubscribed, so new machines share them.",
		note: `Oversubscribed ×${(c.assignedVcpus / c.threads).toFixed(1)}`,
	};
}

/** Host capacity: the numbers come from `machines.capacity` (HostCapacity), the words follow from them. */
export function CapacityCard({
	capacity,
	machinesBytes,
	boxName,
}: {
	capacity: HostCapacity;
	/** What the machines' disks have written on the host (the sum of their allocations). */
	machinesBytes: number;
	/** With a second box: the card is about this box only, and says so. */
	boxName?: string;
}) {
	const room = roomOf(capacity);
	const freeMiB = capacity.memoryMiB - capacity.assignedMemoryMiB;
	const threads = threadsState(capacity);
	const sub =
		room === "medium"
			? `Up to ${formatMemoryMiB(MEDIUM_VM_MIB)} RAM fits comfortably (${formatMemoryMiB(freeMiB)} unassigned) and ${formatBytes(capacity.pool.availableBytes)} of disk is free. ${threads.sentence}${threads.free > 0 ? "" : " Fine for light workloads."}`
			: room === "small"
				? `Only ${formatMemoryMiB(freeMiB)} of RAM is unassigned. Enough for a small appliance. Shut down or shrink a machine for more.`
				: `All ${formatMemoryMiB(capacity.memoryMiB)} of RAM is assigned. Shut down a machine and lower its memory in Hardware before creating another.`;
	// The disk bar stacks what the machines use, other data on the same disk, and what is free (the click dummy's
	// segments). The three always add up to the pool, so the bar never overflows or leaves a gap.
	const { capacityBytes, availableBytes, allocationBytes } = capacity.pool;
	const freeBytes = Math.min(availableBytes, capacityBytes);
	const machineBytes = Math.max(
		0,
		Math.min(machinesBytes, allocationBytes, capacityBytes - freeBytes),
	);
	const otherBytes = capacityBytes - freeBytes - machineBytes;

	return (
		<section className="card mch-capcard" aria-label="Host capacity">
			<div className="mch-caphead">
				<span
					className={`mch-capic ${room === "medium" ? "" : room === "small" ? "is-warn" : "is-bad"}`}
				>
					<Icon name={ICON[room]} />
				</span>
				<div className="grow min0">
					<h2>{HEAD[room]}</h2>
					<p>
						{boxName ? `On ${boxName}: ` : ""}
						{sub}
					</p>
				</div>
				<Button variant="primary" icon="plus" className="only-desktop" asChild>
					<NavLink href="/machines/new">New machine</NavLink>
				</Button>
			</div>
			<div className="mch-capbars">
				<div className="mch-cap">
					<div className="row between">
						<span>
							<Icon name="cpu" size="sm" />
							vCPU threads
						</span>
						<b className="mono">
							{capacity.assignedVcpus}{" "}
							<span className="dim">/ {capacity.threads} threads</span>
						</b>
					</div>
					<Progress
						value={Math.min(capacity.assignedVcpus, capacity.threads)}
						max={capacity.threads}
						kind={
							capacity.assignedVcpus >= capacity.threads ? "warn" : undefined
						}
					/>
					<small>{threads.note}</small>
				</div>
				<div className="mch-cap">
					<div className="row between">
						<span>
							<Icon name="memory" size="sm" />
							Memory
						</span>
						<b className="mono">
							{formatMemoryMiB(capacity.assignedMemoryMiB)}{" "}
							<span className="dim">
								/ {formatMemoryMiB(capacity.memoryMiB)}
							</span>
						</b>
					</div>
					<Progress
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
					<small>{formatMemoryMiB(freeMiB)} unassigned</small>
				</div>
				<div className="mch-cap">
					<div className="row between">
						<span>
							<Icon name="hard-drive" size="sm" />
							Disk
						</span>
						<b className="mono">
							{formatBytes(capacity.pool.availableBytes)}{" "}
							<span className="dim">
								free of {formatBytes(capacity.pool.capacityBytes)}
							</span>
						</b>
					</div>
					{capacityBytes > 0 ? (
						<UsageBar
							size="thin"
							legend={false}
							total={capacityBytes}
							format={formatBytes}
							segments={[
								{ label: "Machines", value: machineBytes },
								{ label: "Other on disk", value: otherBytes, kind: "ghost" },
								{ label: "Free", value: freeBytes },
							]}
						/>
					) : null}
					<small>
						{formatBytes(machineBytes)} used by machines ·{" "}
						{formatBytes(capacity.provisionedBytes)} provisioned (thin)
					</small>
				</div>
			</div>
		</section>
	);
}
