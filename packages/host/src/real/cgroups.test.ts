import { rmSync } from "node:fs";
import { afterAll, describe, expect, test } from "vitest";
import { runActivityContract } from "../contract/activity.contract.js";
import { createRealActivity } from "./activity.js";
import { DOCKER_ID, standardTree, writeTree } from "./cgroup-fixture.js";
import {
	listScopes,
	parseCpuList,
	parseCpuStat,
	parseInactiveFile,
	parseIoStat,
	parseNumberFile,
	readScopes,
} from "./cgroups.js";

const roots: string[] = [];
const tree = (files = standardTree()) => {
	const root = writeTree(files);
	roots.push(root);
	return root;
};
afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

runActivityContract(() =>
	createRealActivity({
		root: tree(),
		exec: async () => ({ code: 0, stdout: "", stderr: "" }),
		statfs: async () => ({
			blocks: 1000,
			bsize: 4096,
			bfree: 400,
			bavail: 400,
		}),
	}),
);

describe("parsers", () => {
	test("cpu.stat", () => {
		expect(parseCpuStat("usage_usec 42\nuser_usec 1\n")).toBe(42);
		expect(parseCpuStat("nr_periods 0\n")).toBeNull();
		expect(parseCpuStat(null)).toBeNull();
		expect(parseCpuStat("usage_usec abc\n")).toBeNull();
	});
	test("a number file; max and garbage are null", () => {
		expect(parseNumberFile("123\n")).toBe(123);
		expect(parseNumberFile("max\n")).toBeNull();
		expect(parseNumberFile("-5")).toBeNull();
		expect(parseNumberFile("12 13")).toBeNull();
		expect(parseNumberFile(null)).toBeNull();
	});
	test("memory.stat inactive_file", () => {
		expect(parseInactiveFile("anon 1\ninactive_file 77\n")).toBe(77);
		expect(parseInactiveFile("anon 1\n")).toBe(0);
		expect(parseInactiveFile(null)).toBe(0);
	});
	test("io.stat sums devices and ignores lines without the counters", () => {
		expect(
			parseIoStat(
				"8:0 rbytes=10 wbytes=20 rios=1\n9:0 rbytes=5 wbytes=6\n8:16\n",
			),
		).toEqual({ read: 15, write: 26 });
		expect(parseIoStat(null)).toEqual({ read: 0, write: 0 });
		// a larger-than-2^53 counter is not the kernel's; nothing here breaks on it
		expect(parseIoStat("8:0 rbytes=abc wbytes=1\n").write).toBe(1);
	});
	test("the online cpu list", () => {
		expect(parseCpuList("0-3\n")).toBe(4);
		expect(parseCpuList("0,2-3,8\n")).toBe(4);
		expect(parseCpuList("0\n")).toBe(1);
		expect(parseCpuList("3-1")).toBeNull();
		expect(parseCpuList("x")).toBeNull();
		expect(parseCpuList(null)).toBeNull();
	});
});

describe("readScopes", () => {
	test("reads the VM, the container, the services and the user slice with the page cache taken out", async () => {
		const snapshot = await readScopes({ root: tree(), clock: () => 7 });
		expect(snapshot).toMatchObject({
			available: true,
			at: 7,
			cpuCount: 4,
			memTotalBytes: 16_000_000 * 1024,
		});
		const byPath = new Map(snapshot.scopes.map((s) => [s.path, s]));
		expect([...byPath.keys()].sort()).toEqual(
			[
				"machine.slice/machine-qemu\\x2d1\\x2dweb\\x2dvm.scope",
				`system.slice/docker-${DOCKER_ID}.scope`,
				"system.slice/neo.service",
				"system.slice/ssh.service",
				"user.slice",
			].sort(),
		);
		const container = byPath.get(`system.slice/docker-${DOCKER_ID}.scope`);
		expect(container).toEqual({
			path: `system.slice/docker-${DOCKER_ID}.scope`,
			cpuUsec: 1_000_000,
			memoryBytes: 40_000_000,
			memoryLimitBytes: 536_870_912,
			ioReadBytes: 1024,
			ioWriteBytes: 2026,
			pids: 7,
		});
		expect(byPath.get("system.slice/neo.service")?.memoryLimitBytes).toBeNull();
	});

	test("a host without cgroup v2 says so and lists nothing", async () => {
		const files = standardTree();
		delete files["sys/fs/cgroup/cgroup.controllers"];
		const snapshot = await readScopes({ root: tree(files) });
		expect(snapshot.available).toBe(false);
		expect(snapshot.reason).toMatch(/cgroup v2/);
		expect(snapshot.scopes).toEqual([]);
	});

	test("a scope that lacks files (no memory controller) is still listed with what it has; one with nothing is dropped", async () => {
		const files = standardTree();
		delete files["sys/fs/cgroup/system.slice/ssh.service/memory.current"];
		delete files["sys/fs/cgroup/system.slice/ssh.service/memory.stat"];
		files["sys/fs/cgroup/system.slice/empty.service/other"] = "x";
		const snapshot = await readScopes({ root: tree(files) });
		const ssh = snapshot.scopes.find((s) => s.path.endsWith("ssh.service"));
		expect(ssh).toMatchObject({ cpuUsec: 10_000, memoryBytes: 0 });
		expect(snapshot.scopes.some((s) => s.path.endsWith("empty.service"))).toBe(
			false,
		);
	});

	test("hostile directory names are never followed or listed: only .service and docker scopes of the fixed parents", async () => {
		const files = standardTree();
		files["sys/fs/cgroup/system.slice/..hidden/cpu.stat"] = "usage_usec 1\n";
		files["sys/fs/cgroup/system.slice/not-a-scope/cpu.stat"] = "usage_usec 1\n";
		files["sys/fs/cgroup/system.slice/docker-zz.scope/cpu.stat"] =
			"usage_usec 1\n";
		files["sys/fs/cgroup/machine.slice/libvirt/cpu.stat"] = "usage_usec 1\n";
		const root = tree(files);
		const paths = await listScopes(root);
		expect(paths.some((p) => p.includes("hidden"))).toBe(false);
		expect(paths.some((p) => p.includes("not-a-scope"))).toBe(false);
		expect(paths.some((p) => p.includes("docker-zz"))).toBe(false);
		expect(paths.some((p) => p.endsWith("machine.slice/libvirt"))).toBe(false);
	});

	test("a cgroupfs-driver Docker layout (docker/<id>) is read too", async () => {
		const files = standardTree();
		files[`sys/fs/cgroup/docker/${DOCKER_ID}/cpu.stat`] = "usage_usec 9\n";
		files[`sys/fs/cgroup/docker/${DOCKER_ID}/memory.current`] = "100\n";
		const snapshot = await readScopes({ root: tree(files) });
		expect(
			snapshot.scopes.find((s) => s.path === `docker/${DOCKER_ID}`),
		).toMatchObject({ cpuUsec: 9, memoryBytes: 100 });
	});

	test("a missing root is an unavailable host, not an error", async () => {
		const snapshot = await readScopes({ root: "/definitely/not/here" });
		expect(snapshot.available).toBe(false);
		expect(snapshot.scopes).toEqual([]);
	});
});
