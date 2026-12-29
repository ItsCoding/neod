import { describe, expect, it } from "vitest";
import { DataDiskFolderArgs } from "./data-disks.js";
import { VolumeName } from "./docker.js";
import {
	MoveStackDataInput,
	StackDataFolder,
	StackDataId,
	stackDataAt,
	stackDataId,
	stackDataPath,
	stackDataVolume,
	stackDataVolumeHash,
} from "./stack-data.js";

describe("the names of an app's data", () => {
	it.each([
		["volume", "pgdata"],
		["volume", "Some_Very.long-name_that-goes-on-and-on-for-ever-and-ever"],
		["folder", "data/media library"],
		["folder", "データ"],
		["folder", "-rf"],
	] as const)(
		"%s %s has an id, a folder and a volume name that fit",
		(kind, key) => {
			const id = stackDataId(kind, key);
			expect(StackDataId.safeParse(id).success).toBe(true);
			expect(StackDataFolder.safeParse(`${id}.1`).success).toBe(true);
			expect(
				VolumeName.safeParse(stackDataVolume("a".repeat(40), id, "disk1", 999))
					.success,
			).toBe(true);
		},
	);

	it("two names that look alike do not share one", () => {
		expect(stackDataId("volume", "a_b")).not.toBe(stackDataId("volume", "a-b"));
		expect(stackDataId("volume", "a")).not.toBe(stackDataId("folder", "a"));
	});

	it("the volume of a place tells which data it is, and no other volume does", () => {
		const id = stackDataId("volume", "pgdata");
		for (const place of ["system", "disk1"] as const)
			expect(stackDataVolumeHash(stackDataVolume("shop", id, place, 2))).toBe(
				id.slice(-8),
			);
		for (const other of ["shop_pgdata", "a.b.disk1.1", "x.12345678.disk9.1"])
			expect(stackDataVolumeHash(other)).toBeNull();
	});

	it("a path on a data disk is told back, and nothing beside it", () => {
		const folder = `${stackDataId("volume", "pgdata")}.2`;
		const path = stackDataPath("disk1", "demo", folder);
		expect(path).toMatch(/^\/srv\/disks\/disk1\/neod\/apps\/demo\/vol-pgdata-/);
		expect(stackDataAt(path)).toEqual({ slot: "disk1", stack: "demo", folder });
		for (const other of [
			`${path}/x`,
			`${path}/..`,
			path.replace("disk1", "disk9"),
			path.replace("demo", ".."),
			"/srv/disks/disk1/neod/apps/demo",
			"/srv/disks/disk1/neod/drop",
		])
			expect(stackDataAt(other)).toBeNull();
	});

	it("the helper's shape of a folder is this one", () => {
		const data = `${stackDataId("folder", "media")}.1`;
		const app = { stack: "demo", data };
		const args = { slot: "disk1", folder: "apps", app };
		expect(DataDiskFolderArgs.safeParse(args).success).toBe(true);
		expect(
			DataDiskFolderArgs.safeParse({ ...args, folder: "drop" }).success,
		).toBe(false);
	});
});

describe("what a request can say", () => {
	const input = {
		opId: "00000000-0000-4000-8000-000000000001",
		name: "demo",
		to: "disk1",
		stop: true,
	};
	it("a stack, a place and ids; never a path", () => {
		expect(MoveStackDataInput.safeParse(input).success).toBe(true);
		for (const over of [
			{ to: "/srv/disks/disk1" },
			{ to: "disk9" },
			{ items: ["/etc"] },
			{ items: ["vol-x-0a1b2c3d/.."] },
			{ items: [] },
			{ path: "/etc" },
			{ name: "../demo" },
		])
			expect(MoveStackDataInput.safeParse({ ...input, ...over }).success).toBe(
				false,
			);
	});
});
