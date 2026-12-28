import type { PoolInfo, VmCapabilities } from "@neo/host";
import type { HostCapacity, Machine } from "@neo/shared";

/** The share of the VM pool that stays free (2a.21 makes it a setting). */
export const DEFAULT_RESERVE_PERCENT = 10;

/**
 * What the host has and what the machines are promised: vCPUs and memory of every machine (running or not), the
 * disk capacity they could grow to against the pool (a disk on a data disk is not in that pool), and the free-space reserve.
 */
export function computeCapacity(
	caps: VmCapabilities,
	machines: Machine[],
	pools: PoolInfo[],
	reservePercent: number,
): HostCapacity {
	const vms = pools.find((p) => p.name === "neo-vms");
	const pool = {
		capacityBytes: vms?.capacityBytes ?? 0,
		allocationBytes: vms?.allocationBytes ?? 0,
		availableBytes: vms?.availableBytes ?? 0,
	};
	const provisionedBytes = machines.reduce(
		(sum, m) => sum + m.diskCapacityBytes - (m.dataDiskBytes ?? 0),
		0,
	);
	const reserveBytes = Math.floor((pool.capacityBytes * reservePercent) / 100);
	return {
		arch: caps.arch,
		accel: caps.accel,
		threads: caps.hostThreads,
		memoryMiB: caps.hostMemoryMiB,
		assignedVcpus: machines.reduce((sum, m) => sum + m.vcpus, 0),
		assignedMemoryMiB: machines.reduce((sum, m) => sum + m.memoryMiB, 0),
		pool,
		provisionedBytes,
		reservePercent,
		reserveBytes,
		overcommitted: provisionedBytes > pool.capacityBytes,
		belowReserve: pool.availableBytes < reserveBytes,
		bridges: caps.bridges,
		natAvailable: caps.natAvailable,
		presets: caps.presets,
	};
}
