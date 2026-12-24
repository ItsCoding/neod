import { createHost } from "@neo/host";
import { AGENT_OPS, DriveList } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { diskCountState } from "../db/schema.js";
import { driveKey } from "./contract.js";
import { createDiskUse, type DiskUseWiringDeps } from "./wiring.js";

// Where the numbers come from: this server's host drivers, and a box over its connection.

const BOX = "box-0000000a";

afterEach(() => vi.useRealTimers());

function rig(link: "online" | "offline" | "mismatch") {
	const db = openDb(":memory:");
	runMigrations(db);
	const host = createHost({ NEO_HOST: "mock" });
	const far = createHost({ NEO_HOST: "mock" });
	const asked: string[] = [];
	let listeners = () => {};
	let boxes = [
		{ id: "local", link: "online" },
		{ id: BOX, link },
	];
	const connection = {
		request: async (op: string) => {
			asked.push(op);
			return AGENT_OPS["disk.counters"].result.parse(
				await far.activity.diskCounters(),
			);
		},
		call: async (op: string, args: { op: string }) => {
			asked.push(`${op} ${args.op}`);
			return DriveList.parse(await far.helper.call("disk.drives", {}));
		},
	};
	let now = Date.UTC(2026, 11, 20, 11);
	const errors: string[] = [];
	const diskUse = createDiskUse({
		db,
		host,
		boxes: {
			list: () => boxes as never,
			connection: () => connection as never,
			onChange: (callback) => {
				listeners = callback;
				return () => {};
			},
		} satisfies DiskUseWiringDeps["boxes"],
		clock: () => now,
		log: () => {},
		onError: (what) => errors.push(what),
	});
	return {
		db,
		diskUse,
		asked,
		errors,
		later: () => {
			now += 60_000;
		},
		remove: () => {
			boxes = boxes.slice(0, 1);
			listeners();
		},
		stored: () =>
			db
				.select()
				.from(diskCountState)
				.all()
				.map((r) => r.box)
				.sort(),
	};
}

describe("createDiskUse", () => {
	test("a look five seconds after the start and every minute; a box by its agent; the write at the stop", async () => {
		vi.useFakeTimers();
		const { db, diskUse, asked, errors, stored, remove } = rig("online");
		diskUse.start();
		expect(stored()).toEqual([]);
		await vi.advanceTimersByTimeAsync(5000);
		expect(stored()).toEqual([BOX, "local"]);
		expect(asked).toEqual(["disk.counters"]);
		await vi.advanceTimersByTimeAsync(60_000);
		// the drives of the box are asked of its helper, once
		expect(asked).toContain("helper.call disk.drives");
		remove();
		expect(stored()).toEqual(["local"]);
		diskUse.stop();
		await vi.advanceTimersByTimeAsync(600_000);
		expect(asked).toHaveLength(3);
		expect(errors).toEqual([]);
		db.$client.close();
	});

	test("counts this server's drives under the ids of disk.drives", async () => {
		const { db, diskUse, later } = rig("offline");
		await diskUse.service.look("local");
		later();
		await new Promise((resolve) => setTimeout(resolve, 5));
		await diskUse.service.look("local");
		const [nvme] = DriveList.parse(
			await createHost({ NEO_HOST: "mock" }).helper.call("disk.drives", {}),
		).drives;
		expect(
			diskUse.service.ownCount("local", driveKey("local", nvme?.id ?? ""))
				.countedSince,
		).not.toBeNull();
		db.$client.close();
	});

	for (const link of ["offline", "mismatch"] as const)
		test(`a box that is ${link} is not asked`, async () => {
			vi.useFakeTimers();
			const { db, diskUse, asked } = rig(link);
			diskUse.start();
			await vi.advanceTimersByTimeAsync(130_000);
			expect(asked).toEqual([]);
			diskUse.stop();
			db.$client.close();
		});
});
