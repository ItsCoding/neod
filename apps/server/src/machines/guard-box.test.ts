import { afterEach, describe, expect, test } from "vitest";
import { startTestHost, type TestHost } from "../agent/test-rig.js";
import { createDiskGuard } from "./guard.js";

// The guard asks the pool of the box a machine goes to, not box 1's.

const GIB = 2 ** 30;

let host: TestHost | undefined;
afterEach(async () => {
	await host?.stop();
	host = undefined;
});

const guardOn = (h: TestHost) =>
	createDiskGuard({
		driver: h.composite,
		reservePercent: () => 1,
		deviceOf: () => "disk",
		statfs: () => ({ capacityBytes: 2 ** 40, availableBytes: 2 ** 40 }),
	});

/** A host whose box 2 has `freeGiB` free in neo-vms (the mock's pool minus what its seed uses). */
async function hostWithFree(freeGiB: number): Promise<TestHost> {
	const probe = await startTestHost();
	const pool = (await probe.box.vm.pools()).find((p) => p.name === "neo-vms");
	const used = pool?.allocationBytes ?? 0;
	await probe.stop();
	return startTestHost([], used + freeGiB * GIB);
}

describe("the disk guard on box 2", () => {
	test("a create is checked against the pool of the box it goes to", async () => {
		host = await hostWithFree(20);
		const guard = guardOn(host);
		// Box 1's pool has room for 200 GB; box 2's has 20 GB free (a little of it kept).
		const release = await guard.check({ bytes: 200 * GIB, purpose: "create" });
		release();
		await expect(
			guard.check({ bytes: 200 * GIB, purpose: "create", box: host.box.id }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const small = await guard.check({
			bytes: 10 * GIB,
			purpose: "create",
			box: host.box.id,
		});
		small();
	});

	test("a box that is away is unavailable, not a guess", async () => {
		host = await startTestHost();
		const guard = guardOn(host);
		host.box.setAway(true);
		await expect(
			guard.check({ bytes: 1, purpose: "create", box: host.box.id }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	test("reservations of two boxes do not add up", async () => {
		host = await hostWithFree(20);
		const guard = guardOn(host);
		const held = await guard.check({
			bytes: 12 * GIB,
			purpose: "create",
			box: host.box.id,
		});
		// Box 1 is unaffected by what box 2 has promised; box 2 itself is full.
		const other = await guard.check({ bytes: 12 * GIB, purpose: "create" });
		await expect(
			guard.check({ bytes: 12 * GIB, purpose: "create", box: host.box.id }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		held();
		other();
	});
});
