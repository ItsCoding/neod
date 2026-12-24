import { rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { DiskCounters } from "@neo/shared";
import { afterAll, describe, expect, test } from "vitest";
import { DOCKER_ID, standardTree, writeTree } from "./cgroup-fixture.js";
import { parseIoStat, readScopes } from "./cgroups.js";
import { ioDevices, readDiskCounters } from "./disk-counters.js";

const roots: string[] = [];
const tree = (files: Record<string, string>) => {
	const root = writeTree(files);
	roots.push(root);
	return root;
};
afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const group = (path: string, name: string) => ({
	[`sys/fs/cgroup/${path}/${name}`]: "",
});

/** The standard tree with LVM on the SATA disk, and more kinds of cgroups. */
function encrypted(): Record<string, string> {
	return {
		...standardTree(),
		"proc/diskstats":
			"   8       0 sda 10 0 100 0 20 0 200 0 0 0 0\n 259       0 nvme0n1 30 0 300 0 40 0 400 0 0 0 0\n 253       0 dm-0 1 0 8 0 1 0 8 0 0 0 0\n 253       1 dm-1 1 0 8 0 1 0 8 0 0 0 0\n",
		"sys/block/dm-0/dm/uuid": "CRYPT-LUKS2-0123-root\n",
		"sys/block/dm-1/dm/uuid": "LVM-0123\n",
		"sys/fs/cgroup/system.slice/neo.service/io.stat":
			"253:1 rbytes=5 wbytes=6\n253:0 rbytes=5 wbytes=6\n8:0 rbytes=5 wbytes=0\n",
	};
}

describe("readDiskCounters", () => {
	test("the drives and the cgroups of the fixture, in the shape the agent carries", async () => {
		const root = tree(standardTree());
		const look = DiskCounters.parse(await readDiskCounters(root));
		expect(look.bootId).toBe("5f3c1a2e-7a40-4d0b-9a4c-0000000000b1");
		expect(look.uptimeMs).toBe(86_400_500);
		expect(look.truncated).toBe(false);
		// a partition and a loop device are no drives
		expect(look.disks).toEqual([
			{
				name: "nvme0n1",
				seq: 1,
				sizeBytes: 2000409264 * 512,
				readBytes: 300 * 512,
				writeBytes: 400 * 512,
			},
			{
				name: "sda",
				seq: 2,
				sizeBytes: 1000215216 * 512,
				readBytes: 100 * 512,
				writeBytes: 200 * 512,
			},
		]);
		const paths = look.groups.map((g) => g.path);
		expect(paths).toContain("system.slice");
		expect(paths).toContain("user.slice");
		expect(paths).toContain(`system.slice/docker-${DOCKER_ID}.scope`);
		// the slices below the top are read after what is in them
		expect(paths.indexOf("system.slice/neo.service")).toBeLessThan(
			paths.indexOf("system.slice"),
		);
		const service = look.groups.find(
			(g) => g.path === "system.slice/neo.service",
		);
		expect(service?.id).toBe(
			statSync(join(root, "sys/fs/cgroup/system.slice/neo.service")).ino,
		);
		expect(service?.io).toEqual([
			{ dev: "sda", layer: "disk", readBytes: 1000, writeBytes: 2000 },
			{ dev: "nvme0n1", layer: "disk", readBytes: 24, writeBytes: 26 },
		]);
	});

	test("dm-crypt lines are kept as such; LVM lines are left out", async () => {
		const look = await readDiskCounters(tree(encrypted()));
		expect(look.disks.map((d) => d.name)).toEqual(["nvme0n1", "sda"]);
		expect(
			look.groups.find((g) => g.path === "system.slice/neo.service")?.io,
		).toEqual([
			{ dev: "dm-0", layer: "crypt", readBytes: 5, writeBytes: 6 },
			{ dev: "sda", layer: "disk", readBytes: 5, writeBytes: 0 },
		]);
	});

	test("no io.stat is null; an empty one, and one with other devices only, is no lines", async () => {
		const look = await readDiskCounters(
			tree({
				...standardTree(),
				...group("system.slice/off.service", "cpu.stat"),
				...group("system.slice/idle.service", "io.stat"),
				"sys/fs/cgroup/system.slice/looped.service/io.stat":
					"7:0 rbytes=5 wbytes=6\n",
			}),
		);
		const io = (name: string) =>
			look.groups.find((g) => g.path === `system.slice/${name}`)?.io;
		expect(io("off.service")).toBeNull();
		expect(io("idle.service")).toEqual([]);
		expect(io("looped.service")).toEqual([]);
	});

	test("more than 400 cgroups: the top is kept, the rest is cut and said so", async () => {
		const files = standardTree();
		for (let i = 0; i < 405; i += 1)
			Object.assign(
				files,
				group(`system.slice/s${String(i).padStart(3, "0")}.service`, "io.stat"),
			);
		const look = DiskCounters.parse(await readDiskCounters(tree(files)));
		expect(look.groups).toHaveLength(400);
		expect(look.truncated).toBe(true);
		for (const top of ["system.slice", "machine.slice", "user.slice"])
			expect(look.groups.map((g) => g.path)).toContain(top);
	});

	test("a cgroup with a name that is not printable ASCII is left out", async () => {
		const look = await readDiskCounters(
			tree({
				...standardTree(),
				...group("system.slice/é.service", "io.stat"),
			}),
		);
		expect(look.groups.map((g) => g.path)).not.toContain(
			"system.slice/é.service",
		);
	});

	test("without /proc/uptime the look fails instead of answering a wrong one", async () => {
		const files = standardTree();
		delete files["proc/uptime"];
		await expect(readDiskCounters(tree(files))).rejects.toThrow();
	});
});

describe("the devices that count for Activity's rates", () => {
	test("reads on the drives, writes on the drives and dm-crypt, never on LVM", async () => {
		const devices = await ioDevices(tree(encrypted()));
		expect([...(devices?.read ?? [])].sort()).toEqual(["259:0", "8:0"]);
		expect([...(devices?.write ?? [])].sort()).toEqual([
			"253:0",
			"259:0",
			"8:0",
		]);
		expect(
			parseIoStat(
				"253:1 rbytes=5 wbytes=6\n253:0 rbytes=5 wbytes=6\n8:0 rbytes=5 wbytes=0\n",
				devices,
			),
		).toEqual({ read: 5, write: 6 });
	});

	test("a scope on LVM over LUKS is not counted three times", async () => {
		const { scopes } = await readScopes({ root: tree(encrypted()) });
		expect(
			scopes.find((s) => s.path === "system.slice/neo.service"),
		).toMatchObject({ ioReadBytes: 5, ioWriteBytes: 6 });
	});

	test("one round without the block devices goes by the last known ones: the rates do not jump", async () => {
		const root = tree(encrypted());
		const known = await ioDevices(root);
		rmSync(join(root, "proc/diskstats"));
		expect(await ioDevices(root)).toEqual(known);
	});

	test("where no drive is found, every line counts", async () => {
		const files = standardTree();
		delete files["proc/diskstats"];
		expect(await ioDevices(tree(files))).toBeUndefined();
	});
});
