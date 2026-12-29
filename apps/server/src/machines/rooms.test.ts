import type { PoolInfo } from "@neo/host";
import { describe, expect, test } from "vitest";
import { promisedSpace, roomProblem } from "../backups/space.js";
import { createDiskGuard } from "./guard.js";
import { DiskRooms, type Promised } from "./rooms.js";

const GIB = 2 ** 30;
const DISK = "/srv/disks/disk1";

/** One data disk with 100 GB, 50 free, and the system disk beside it. */
function rig() {
	const rooms = new DiskRooms((path) =>
		path.startsWith(DISK) ? "disk1" : "system",
	);
	const space = { capacityBytes: 100 * GIB, availableBytes: 50 * GIB };
	const pool = (name: string, path: string): PoolInfo => ({
		name,
		path,
		active: true,
		allocationBytes: 0,
		...space,
	});
	const guard = createDiskGuard({
		driver: {
			pools: async () => [
				pool("neo-vms", "/var/lib/libvirt/images/neo-vms"),
				pool("neo-disk1", `${DISK}/neod/machines`),
			],
		},
		reservePercent: () => 10,
		rooms,
	});
	const app = (bytes: number, dir = DISK) =>
		roomProblem(
			{
				statfs: promisedSpace(rooms, () => space),
				reservePercent: () => 10,
			},
			dir,
			bytes,
		);
	const machine = (bytes: number) =>
		guard.check({ bytes, purpose: "disk", pool: "neo-disk1" });
	return { rooms, app, machine };
}

describe("one count of the room on a disk for everything that writes there", () => {
	test("what a machine's move was promised is not promised to an app's, and the sentence says to wait", async () => {
		const { app, machine } = rig();
		expect(await app(30 * GIB)).toBeNull();
		const release = await machine(30 * GIB);
		expect(await app(30 * GIB)).toBe(
			"Not enough free disk space: 30.0 GB needed, 20.0 GB free, 10.0 GB are kept free (Disk > VM reserve 10 %). Another 30.0 GB there are for work that is still going on: try again when it is done",
		);
		// another disk is not touched by it
		expect(await app(30 * GIB, "/var/lib/docker")).toBeNull();
		release();
		expect(await app(30 * GIB)).toBeNull();
	});

	test("the other way round, by what an app's move says of itself", async () => {
		const { rooms, machine } = rig();
		let left: Promised[] = [{ dir: DISK, bytes: 30 * GIB }];
		rooms.from(() => left);
		await expect(machine(30 * GIB)).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("try again when it is done"),
		});
		left = [];
		await expect(machine(30 * GIB)).resolves.toBeTypeOf("function");
	});

	test("what would not fit anyway does not say to wait", async () => {
		const { app, machine } = rig();
		await machine(10 * GIB);
		expect(await app(45 * GIB)).not.toContain("try again");
	});

	test("what is on the disk by now is not counted twice, and nothing is given back twice", () => {
		const { rooms } = rig();
		const other = rooms.hold(DISK, 5);
		const release = rooms.hold(DISK, 100);
		release.progress?.(40);
		expect(rooms.promisedAt(DISK)).toBe(65);
		release.progress?.(10);
		expect(rooms.promisedAt(DISK)).toBe(65);
		release.progress?.(1000);
		expect(rooms.promisedAt(DISK)).toBe(5);
		release();
		release();
		expect(rooms.promisedAt(DISK)).toBe(5);
		other();
		expect(rooms.promisedAt(DISK)).toBe(0);
	});
});
