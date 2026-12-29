import { createMockVm } from "@neo/host";
import { describe, expect, test } from "vitest";
import { computeCapacity } from "./capacity.js";

async function seed() {
	const vm = createMockVm();
	return {
		caps: await vm.capabilities(),
		machines: await vm.list(),
		pools: await vm.pools(),
	};
}

describe("computeCapacity", () => {
	test("the seed adds up to 12 vCPUs and 24576 MiB", async () => {
		const { caps, machines, pools } = await seed();
		const c = computeCapacity(caps, machines, pools, 10);
		expect(c).toMatchObject({
			arch: "x86_64",
			accel: "kvm",
			threads: 12,
			memoryMiB: 32768,
			assignedVcpus: 12,
			assignedMemoryMiB: 24576,
			reservePercent: 10,
			bridges: ["br0"],
			natAvailable: true,
			overcommitted: false,
			belowReserve: false,
		});
		expect(c.pool.capacityBytes).toBe(931_000_000_000);
		expect(c.reserveBytes).toBe(93_100_000_000);
		expect(c.provisionedBytes).toBe(
			machines.reduce((sum, m) => sum + m.diskCapacityBytes, 0),
		);
	});

	test("a disk on a data disk is not promised by the machine storage", async () => {
		const { caps, pools } = await seed();
		const vm = createMockVm();
		await vm.setDiskPool("neo-disk1", true);
		const before = computeCapacity(caps, await vm.list(), pools, 10);
		await vm.addDisk("haos", 2000 * 2 ** 30, "virtio", { pool: "neo-disk1" });
		const after = computeCapacity(caps, await vm.list(), pools, 10);
		expect(after.provisionedBytes).toBe(before.provisionedBytes);
		expect(after.overcommitted).toBe(false);
	});

	test("overcommitted when the disks could grow beyond the pool", async () => {
		const { caps, machines, pools } = await seed();
		const small = pools.map((p) => ({ ...p, capacityBytes: 100 * 2 ** 30 }));
		expect(computeCapacity(caps, machines, small, 10).overcommitted).toBe(true);
	});

	test("below the reserve when less than 10 % is available", async () => {
		const { caps, machines, pools } = await seed();
		const nearlyFull = pools.map((p) => ({
			...p,
			availableBytes: Math.floor(p.capacityBytes * 0.09),
		}));
		expect(computeCapacity(caps, machines, nearlyFull, 10).belowReserve).toBe(
			true,
		);
		const roomy = pools.map((p) => ({
			...p,
			availableBytes: Math.floor(p.capacityBytes * 0.11),
		}));
		expect(computeCapacity(caps, machines, roomy, 10).belowReserve).toBe(false);
	});

	test("no neo-vms pool counts as an empty one", async () => {
		const { caps, machines } = await seed();
		const c = computeCapacity(caps, machines, [], 10);
		expect(c.pool).toEqual({
			capacityBytes: 0,
			allocationBytes: 0,
			availableBytes: 0,
		});
		expect(c.overcommitted).toBe(true);
	});
});
