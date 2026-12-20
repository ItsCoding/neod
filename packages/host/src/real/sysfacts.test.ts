import { rmSync } from "node:fs";
import { afterAll, describe, expect, test } from "vitest";
import { standardTree, writeTree } from "./cgroup-fixture.js";
import {
	parseFailedUnits,
	parseLoadavg,
	parseMounts,
	parsePressure,
	readSystemFacts,
} from "./sysfacts.js";

const roots: string[] = [];
const tree = (files = standardTree()) => {
	const root = writeTree(files);
	roots.push(root);
	return root;
};
afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const FAILED = `● neo-backup.service loaded failed failed Neo backup run
  ● foo@1.service loaded failed failed A templated unit
UNIT LOAD ACTIVE SUB DESCRIPTION
not a unit line at all
`;

describe("parsers", () => {
	test("loadavg", () => {
		expect(parseLoadavg("0.52 0.40 0.31 2/512 1\n")).toEqual({
			one: 0.52,
			five: 0.4,
			fifteen: 0.31,
		});
		expect(parseLoadavg(null)).toEqual({ one: 0, five: 0, fifteen: 0 });
		expect(parseLoadavg("x y z")).toEqual({ one: 0, five: 0, fifteen: 0 });
	});
	test("pressure takes the some avg10 line, capped at 100", () => {
		expect(parsePressure("some avg10=12.50 avg60=1\nfull avg10=9\n")).toBe(
			12.5,
		);
		expect(parsePressure("some avg10=150.00 avg60=1\n")).toBe(100);
		expect(parsePressure("nothing")).toBeNull();
		expect(parsePressure(null)).toBeNull();
	});
	test("mounts: local types only, one per device, no runtime paths, octal escapes undone", () => {
		expect(parseMounts(standardTree()["proc/mounts"] ?? "")).toEqual([
			{ mount: "/", fstype: "ext4" },
			{ mount: "/mnt/data", fstype: "xfs" },
			{ mount: "/mnt/with space", fstype: "ext4" },
		]);
		expect(parseMounts(null)).toEqual([]);
		// a mount point with a line break in it (octal 012) is not shown
		expect(parseMounts("/dev/sdc1 /mnt/a\\012b ext4 rw 0 0\n")).toEqual([]);
	});
	test("failed units: the unit name column must look like a unit, descriptions lose control characters", () => {
		expect(parseFailedUnits(FAILED)).toEqual([
			{ unit: "neo-backup.service", description: "Neo backup run" },
			{ unit: "foo@1.service", description: "A templated unit" },
		]);
		expect(
			parseFailedUnits("x.service loaded failed failed bad\u0007text\n")[0]
				?.description,
		).toBe("bad text");
		expect(parseFailedUnits("")).toEqual([]);
	});
});

describe("readSystemFacts", () => {
	const options = (root: string) => ({
		root,
		clock: () => 99,
		exec: async () => ({ code: 0, stdout: FAILED, stderr: "" }),
		statfs: async (path: string) =>
			path.endsWith("/data")
				? { blocks: 2000, bsize: 1000, bfree: 500, bavail: 500 }
				: { blocks: 1000, bsize: 1000, bfree: 250, bavail: 200 },
	});

	test("reads load, memory, swap, pressure, uptime, disks, sensors and failed units", async () => {
		const facts = await readSystemFacts(options(tree()));
		expect(facts).toMatchObject({
			at: 99,
			cpuCount: 4,
			load: { one: 0.52, five: 0.4, fifteen: 0.31 },
			memory: { totalBytes: 16_000_000 * 1024, usedBytes: 10_000_000 * 1024 },
			swap: { totalBytes: 2_000_000 * 1024, usedBytes: 500_000 * 1024 },
			pressure: { cpu: 1.25, memory: 0, io: 3.5 },
			uptimeSeconds: 86_400.5,
		});
		expect(facts.mounts).toEqual([
			{ mount: "/", fstype: "ext4", totalBytes: 950_000, usedBytes: 750_000 },
			{
				mount: "/mnt/data",
				fstype: "xfs",
				totalBytes: 2_000_000,
				usedBytes: 1_500_000,
			},
			{
				mount: "/mnt/with space",
				fstype: "ext4",
				totalBytes: 950_000,
				usedBytes: 750_000,
			},
		]);
		expect(facts.sensors).toEqual([
			{
				chip: "coretemp",
				label: "Package id 0",
				kind: "temp",
				value: 54,
				high: 100,
			},
			{ chip: "nct6798", label: "fan2", kind: "fan", value: 1180, high: null },
			{ chip: "nct6798", label: "fan3", kind: "fan", value: 0, high: null },
		]);
		expect(facts.failedUnits).toEqual({
			known: true,
			units: [
				{ unit: "neo-backup.service", description: "Neo backup run" },
				{ unit: "foo@1.service", description: "A templated unit" },
			],
		});
	});

	test("a disk whose statfs fails is left out, a failed systemctl is 'not known', missing pressure files are null", async () => {
		const files = standardTree();
		delete files["proc/pressure/cpu"];
		const facts = await readSystemFacts({
			root: tree(files),
			exec: async () => {
				throw new Error("ENOENT");
			},
			statfs: async (path) => {
				if (path.endsWith("/data")) throw new Error("EIO");
				return { blocks: 10, bsize: 1, bfree: 5, bavail: 5 };
			},
		});
		expect(facts.mounts.map((m) => m.mount)).toEqual(["/", "/mnt/with space"]);
		expect(facts.failedUnits).toEqual({ known: false, units: [] });
		expect(facts.pressure.cpu).toBeNull();
	});

	test("a non-zero exit of systemctl is 'not known' as well", async () => {
		const facts = await readSystemFacts({
			root: tree(),
			exec: async () => ({ code: 1, stdout: "", stderr: "boom" }),
			statfs: async () => ({ blocks: 1, bsize: 1, bfree: 1, bavail: 1 }),
		});
		expect(facts.failedUnits.known).toBe(false);
	});

	test("an empty root gives zeros and empty lists, never a throw", async () => {
		const facts = await readSystemFacts({
			root: "/definitely/not/here",
			exec: async () => ({ code: 0, stdout: "", stderr: "" }),
		});
		expect(facts).toMatchObject({
			cpuCount: 0,
			memory: { totalBytes: 0, usedBytes: 0 },
			mounts: [],
			sensors: [],
			uptimeSeconds: 0,
		});
	});
});
