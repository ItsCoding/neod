import { describe, expect, test } from "vitest";
import {
	countDiskNodes,
	DISK_LOCAL_FS_TYPES,
	DISK_MAX_NODES,
	DISK_NAS_FS_TYPES,
	DISK_SCAN_NAS_MAX_MS,
	DiskNode,
	DiskScanArgs,
	DiskScanResult,
	Filesystem,
	isControlChar,
} from "./disk.js";
import { HELPER_OPS, helperOpTimeoutMs } from "./helper.js";

const leaf = (name: string, disk = 10): DiskNode => ({
	name,
	disk,
	size: disk,
	dir: false,
});

const result = (tree: DiskNode) => ({
	root: "/srv",
	fsType: "ext4",
	device: "/dev/sda2",
	total: { disk: tree.disk, size: tree.size },
	files: 1,
	dirs: 1,
	unreadable: 0,
	complete: true,
	tree,
});

describe("DiskNode", () => {
	test("a nested tree with an `other` node parses", () => {
		const tree: DiskNode = {
			name: "/srv",
			disk: 100,
			size: 120,
			dir: true,
			children: [
				{ name: "a", disk: 60, size: 60, dir: true, children: [leaf("f", 60)] },
				{
					name: "3 smaller items",
					disk: 40,
					size: 60,
					dir: false,
					other: { count: 3 },
				},
			],
		};
		expect(DiskScanResult.safeParse(result(tree)).success).toBe(true);
	});

	test.each([
		["a negative size", { ...leaf("a"), disk: -1 }],
		["a fraction", { ...leaf("a"), size: 1.5 }],
		["an extra key", { ...leaf("a"), mode: 0o777 }],
		["a missing flag", { name: "a", disk: 1, size: 1 }],
		["a name of 1025 characters", leaf("x".repeat(1025))],
		[
			"more than 51 children",
			{
				...leaf("d"),
				dir: true,
				children: Array.from({ length: 52 }, (_, i) => leaf(`c${i}`)),
			},
		],
	])("%s is refused", (_label, node) => {
		expect(DiskNode.safeParse(node).success).toBe(false);
	});

	test("a tree of more nodes than the cap is refused as a result, and counts are exact", () => {
		const wide = (n: number): DiskNode => ({
			name: "/srv",
			disk: 1,
			size: 1,
			dir: true,
			children: Array.from({ length: n }, (_, i) => leaf(`c${i}`)),
		});
		expect(countDiskNodes(wide(3))).toBe(4);
		// 51 children per node at most: build 1000 dirs of 51 leaves = more than 50 000 nodes
		const big: DiskNode = {
			name: "/srv",
			disk: 1,
			size: 1,
			dir: true,
			children: Array.from({ length: 51 }, (_, i) => ({
				...wide(51),
				name: `d${i}`,
				children: Array.from({ length: 51 }, (_, j) => ({
					...wide(51),
					name: `e${i}-${j}`,
					children: Array.from({ length: 51 }, (_, k) => ({
						...wide(20),
						name: `f${i}-${j}-${k}`,
					})),
				})),
			})),
		};
		expect(countDiskNodes(big)).toBeGreaterThan(DISK_MAX_NODES);
		expect(DiskScanResult.safeParse(result(big)).success).toBe(false);
	});
});

describe("DiskScanArgs", () => {
	const ok = { root: "/srv", maxMs: 60_000, allowedNas: ["/mnt/neo/media"] };

	test("a good request parses", () => {
		expect(DiskScanArgs.safeParse(ok).success).toBe(true);
	});

	test.each([
		["a relative root", { root: "srv" }],
		["a root with ..", { root: "/srv/../etc" }],
		["a trailing slash", { root: "/srv/" }],
		["a doubled slash", { root: "/srv//x" }],
		["no time", { maxMs: undefined }],
		["a zero time", { maxMs: 0 }],
		["more than the NAS cap", { maxMs: DISK_SCAN_NAS_MAX_MS + 1 }],
		["a fractional time", { maxMs: 1000.5 }],
		["a relative NAS path", { allowedNas: ["mnt/neo"] }],
		["a NAS path with ..", { allowedNas: ["/mnt/../etc"] }],
		["no NAS list", { allowedNas: undefined }],
		[
			"too many NAS paths",
			{ allowedNas: Array.from({ length: 101 }, (_, i) => `/mnt/neo/n${i}`) },
		],
		["an extra key", { follow: true }],
	])("%s is refused", (_label, patch) => {
		expect(DiskScanArgs.safeParse({ ...ok, ...patch }).success).toBe(false);
	});
});

describe("the disk.scan operation", () => {
	test("is in the allow-list with a timer longer than the NAS time cap and its own schemas", () => {
		const op = HELPER_OPS["disk.scan"];
		expect(op.args).toBe(DiskScanArgs);
		expect(op.result).toBe(DiskScanResult);
		expect(helperOpTimeoutMs("disk.scan")).toBeGreaterThan(
			DISK_SCAN_NAS_MAX_MS,
		);
	});

	test("local file system types are the five of the spec, NAS types nfs, nfs4 and cifs", () => {
		expect([...DISK_LOCAL_FS_TYPES].sort()).toEqual([
			"btrfs",
			"ext4",
			"f2fs",
			"vfat",
			"xfs",
		]);
		expect([...DISK_NAS_FS_TYPES].sort()).toEqual(["cifs", "nfs", "nfs4"]);
	});
});

describe("Filesystem", () => {
	test("parses a local and a NAS entry", () => {
		const base = {
			mount: "/",
			device: "/dev/sda2",
			fsType: "ext4",
			kind: "local",
			sizeBytes: 100,
			usedBytes: 40,
			freeBytes: 60,
			usedPercent: 40,
		};
		expect(Filesystem.safeParse(base).success).toBe(true);
		expect(Filesystem.safeParse({ ...base, kind: "nas" }).success).toBe(true);
		expect(Filesystem.safeParse({ ...base, kind: "other" }).success).toBe(
			false,
		);
		expect(Filesystem.safeParse({ ...base, usedPercent: 101 }).success).toBe(
			false,
		);
	});
});

describe("isControlChar", () => {
	test.each([
		["NUL", 0x00],
		["line feed", 0x0a],
		["DEL", 0x7f],
		["a C1 control (NEL)", 0x85],
		["arabic letter mark", 0x061c],
		["left-to-right mark", 0x200e],
		["right-to-left mark", 0x200f],
		["line separator", 0x2028],
		["paragraph separator", 0x2029],
		["right-to-left override", 0x202e],
		["first strong isolate", 0x2068],
	])("%s steers a text and is replaced", (_name, code) => {
		expect(isControlChar(code)).toBe(true);
	});

	test.each([
		["a letter", 0x61],
		["a space", 0x20],
		["a slash", 0x2f],
		["a no-break space", 0xa0],
		["a zero width joiner (emoji sequences need it)", 0x200d],
		["an emoji", 0x1f4c1],
	])("%s is kept", (_name, code) => {
		expect(isControlChar(code)).toBe(false);
	});
});
