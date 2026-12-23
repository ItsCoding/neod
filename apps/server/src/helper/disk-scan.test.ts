import {
	linkSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	countDiskNodes,
	DISK_MAX_NODES,
	type DiskNode,
	DiskScanProgress,
	DiskScanResult,
	HELPER_OPS,
	helperOpTimeoutMs,
	isControlChar,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { MountInfoEntry } from "../mountinfo.js";
import {
	createDiskModule,
	type DiskDeps,
	pruneThreshold,
	runChildMain,
	runWalker,
	type WalkerInput,
	type WalkStat,
	walkTree,
} from "./disk-scan.js";
import { createOps, defaultOpsDeps, runOp } from "./ops.js";

const MIB = 2 ** 20;
const GIB = 2 ** 30;

// ---- an in-memory file system, so every number is exact and a tripwire shows what the walk touched ----

type Fake =
	| { kind: "file"; disk: number; size?: number; ino?: number; nlink?: number }
	| { kind: "link" }
	| {
			kind: "dir";
			children: Record<string, Fake>;
			dev?: number;
			denied?: boolean;
	  };
const file = (
	disk: number,
	extra: Partial<Extract<Fake, { kind: "file" }>> = {},
): Fake => ({
	kind: "file",
	disk,
	...extra,
});
const dir = (
	children: Record<string, Fake>,
	extra: { dev?: number; denied?: boolean } = {},
): Fake => ({
	kind: "dir",
	children,
	...extra,
});

function fakeFs(root: string, tree: Fake) {
	const lstats: string[] = [];
	const readdirs: string[] = [];
	let inode = 100;
	const inodes = new Map<Fake, number>();
	const idOf = (node: Fake): number => {
		if (node.kind === "file" && node.ino !== undefined) return node.ino;
		let id = inodes.get(node);
		if (id === undefined) {
			id = inode++;
			inodes.set(node, id);
		}
		return id;
	};
	const find = (path: string): { node: Fake; dev: number } | null => {
		if (path === root)
			return { node: tree, dev: tree.kind === "dir" ? (tree.dev ?? 1) : 1 };
		if (!path.startsWith(`${root === "/" ? "" : root}/`)) return null;
		let node = tree;
		let dev = tree.kind === "dir" ? (tree.dev ?? 1) : 1;
		const rest = path.slice(root === "/" ? 1 : root.length + 1).split("/");
		for (const name of rest) {
			if (node.kind !== "dir") return null;
			const next = node.children[name];
			if (next === undefined) return null;
			node = next;
			if (node.kind === "dir" && node.dev !== undefined) dev = node.dev;
		}
		return { node, dev };
	};
	return {
		lstats,
		readdirs,
		lstat: async (path: string): Promise<WalkStat> => {
			lstats.push(path);
			const hit = find(path);
			if (!hit) throw Object.assign(new Error("gone"), { code: "ENOENT" });
			const { node, dev } = hit;
			return {
				dev,
				ino: idOf(node),
				nlink: node.kind === "file" ? (node.nlink ?? 1) : 1,
				size: node.kind === "file" ? (node.size ?? node.disk) : 0,
				blocks: node.kind === "file" ? node.disk / 512 : 0,
				isDirectory: () => node.kind === "dir",
			};
		},
		readdir: async (path: string): Promise<string[]> => {
			readdirs.push(path);
			const hit = find(path);
			if (!hit || hit.node.kind !== "dir")
				throw new Error(
					`the walk read ${path}, which is not a folder (a link was followed?)`,
				);
			if (hit.node.denied)
				throw Object.assign(new Error("no"), { code: "EACCES" });
			return Object.keys(hit.node.children);
		},
	};
}

const rootEntry = (mountPoint: string, fstype = "ext4"): MountInfoEntry => ({
	id: 1,
	root: "/",
	mountPoint,
	fstype,
	source: "/dev/sda2",
	dev: "8:2",
});

const names = (n: DiskNode | undefined): string[] =>
	(n?.children ?? []).map((c) => c.name);
const child = (n: DiskNode, name: string): DiskNode => {
	const found = n.children?.find((c) => c.name === name);
	if (!found) throw new Error(`no ${name} in ${names(n).join(",")}`);
	return found;
};

async function walk(
	root: string,
	tree: Fake,
	over: Partial<Parameters<typeof walkTree>[1]> = {},
	mounts: MountInfoEntry[] = [rootEntry(root)],
) {
	const fs = fakeFs(root, tree);
	const result = await walkTree(root, {
		mounts,
		deadline: Number.MAX_SAFE_INTEGER,
		signal: new AbortController().signal,
		fsBytes: 100 * GIB,
		pruneMinBytes: 1,
		lstat: fs.lstat,
		readdir: fs.readdir,
		...over,
	});
	return { result, fs };
}

describe("pruneThreshold", () => {
	test("is the larger of 64 MiB and 0.05 % of the file system", () => {
		expect(pruneThreshold(10 * GIB)).toBe(64 * MIB);
		expect(pruneThreshold(1000 * GIB)).toBe(0.0005 * 1000 * GIB);
	});
});

describe("walkTree: sizes and pruning", () => {
	test("sums allocated bytes and keeps the apparent size beside them; a sparse file shows both", async () => {
		const { result } = await walk(
			"/srv",
			dir({
				full: file(4096),
				sparse: file(4096, { size: 10 * GIB }),
			}),
		);
		expect(result.total).toEqual({ disk: 8192, size: 4096 + 10 * GIB });
		expect(child(result.tree, "sparse")).toMatchObject({
			disk: 4096,
			size: 10 * GIB,
		});
		expect(result).toMatchObject({
			root: "/srv",
			fsType: "ext4",
			device: "/dev/sda2",
			complete: true,
			unreadable: 0,
			skipped: [],
		});
		expect(result.files).toBe(2);
		expect(result.dirs).toBe(1);
	});

	test("children below the threshold are one `other` node and the totals stay whole", async () => {
		const { result } = await walk(
			"/srv",
			dir({
				big: file(10 * MIB),
				mid: file(5 * MIB),
				tiny1: file(10),
				tiny2: file(20),
				sub: dir({ x: file(1), y: file(2) }),
			}),
			{ pruneMinBytes: MIB },
		);
		expect(result.total.disk).toBe(10 * MIB + 5 * MIB + 33);
		expect(names(result.tree)).toEqual([
			"big",
			"mid",
			expect.stringContaining("smaller"),
		]);
		const other = result.tree.children?.at(-1) as DiskNode;
		expect(other).toMatchObject({
			disk: 33,
			size: 33,
			other: { count: 3 },
			dir: false,
		});
		expect(other.children).toBeUndefined();
		const sum = (result.tree.children ?? []).reduce((a, c) => a + c.disk, 0);
		expect(sum).toBe(result.tree.disk);
	});

	test("at most 50 children per folder are kept, largest first, the rest is summed", async () => {
		const many: Record<string, Fake> = {};
		for (let i = 1; i <= 80; i++)
			many[`f${String(i).padStart(2, "0")}`] = file(i * 1000);
		const { result } = await walk("/srv", dir(many));
		const kept = result.tree.children ?? [];
		expect(kept).toHaveLength(51);
		expect(kept[0]?.name).toBe("f80");
		expect(kept[49]?.name).toBe("f31");
		const other = kept[50] as DiskNode;
		expect(other.other?.count).toBe(30);
		// f01..f30 = 1000 * (30 * 31 / 2)
		expect(other.disk).toBe(1000 * 465);
		expect(result.total.disk).toBe(1000 * ((80 * 81) / 2));
	});

	test("a folder counts its own entries and a nested folder keeps its own children", async () => {
		const { result } = await walk(
			"/srv",
			dir({ a: dir({ b: dir({ c: file(500) }) }), z: file(100) }),
		);
		expect(names(result.tree)).toEqual(["a", "z"]);
		expect(names(child(child(result.tree, "a"), "b"))).toEqual(["c"]);
		expect(result.dirs).toBe(3);
		expect(result.files).toBe(2);
	});

	test("the tree never has more nodes than the cap, whatever the shape, and the totals do not change", async () => {
		const wide: Record<string, Fake> = {};
		for (let d = 0; d < 20; d++) {
			const inner: Record<string, Fake> = {};
			for (let f = 0; f < 50; f++) inner[`f${f}`] = file(1000 + d * 50 + f);
			wide[`d${d}`] = dir(inner);
		}
		const full = await walk("/srv", dir(wide));
		expect(countDiskNodes(full.result.tree)).toBeGreaterThan(900);
		const capped = await walk("/srv", dir(wide), { maxNodes: 100 });
		expect(countDiskNodes(capped.result.tree)).toBeLessThanOrEqual(100);
		expect(capped.result.total).toEqual(full.result.total);
		expect(DiskScanResult.safeParse(capped.result).success).toBe(true);
		expect(DISK_MAX_NODES).toBe(50_000);
	});

	test("a folder below the depth limit is one node with its totals", async () => {
		let deep: Fake = dir({ leaf: file(7000) });
		for (let i = 0; i < 6; i++) deep = dir({ d: deep });
		const { result } = await walk("/srv", deep, { maxDepth: 3 });
		let node: DiskNode = result.tree;
		let depth = 0;
		while (node.children?.length) {
			node = node.children[0] as DiskNode;
			depth += 1;
		}
		expect(depth).toBe(3);
		expect(result.tree.disk).toBe(7000);
		expect(node.dir).toBe(true);
	});
});

describe("walkTree: what it does not touch", () => {
	test("a hard-linked file is counted once, however many names it has", async () => {
		const { result } = await walk(
			"/srv",
			dir({
				a: file(8192, { ino: 777, nlink: 3 }),
				b: dir({ again: file(8192, { ino: 777, nlink: 3 }) }),
				c: file(8192, { ino: 777, nlink: 3 }),
				other: file(100),
			}),
		);
		expect(result.total.disk).toBe(8192 + 100);
		expect(result.files).toBe(4);
	});

	test("a symbolic link is never followed or read", async () => {
		const { result, fs } = await walk(
			"/srv",
			dir({
				real: dir({ f: file(100) }),
				l: { kind: "link" },
				link2: { kind: "link" },
			}),
			{ pruneMinBytes: 0 },
		);
		expect(fs.readdirs).toEqual(["/srv", "/srv/real"]);
		expect(names(result.tree).sort()).toEqual(["l", "link2", "real"].sort());
		expect(result.total.disk).toBe(100);
	});

	test("the walk stays on the device of the root", async () => {
		const { result, fs } = await walk(
			"/srv",
			dir({ here: file(100), other: dir({ big: file(900) }, { dev: 2 }) }),
		);
		expect(result.total.disk).toBe(100);
		expect(fs.readdirs).not.toContain("/srv/other");
	});

	test("another mount point below the root is skipped, and /proc, /sys, /dev and /run below / too", async () => {
		const tree = dir({
			etc: file(10),
			mnt: dir({ nas: dir({ movie: file(5000) }) }),
			proc: dir({ x: file(1) }),
			sys: dir({ x: file(1) }),
			dev: dir({ x: file(1) }),
			run: dir({ x: file(1) }),
			home: dir({ me: file(20) }),
		});
		const { result, fs } = await walk("/", tree, {}, [
			rootEntry("/"),
			rootEntry("/mnt/nas", "nfs"),
		]);
		expect(result.total.disk).toBe(30);
		for (const skipped of ["/mnt/nas", "/proc", "/sys", "/dev", "/run"])
			expect(fs.readdirs).not.toContain(skipped);
		expect(fs.readdirs).toContain("/mnt");
		expect(fs.readdirs).toContain("/home");
	});

	test("a mount point elsewhere in the table does not skip anything inside the root", async () => {
		const { result } = await walk("/srv", dir({ a: file(10) }), {}, [
			rootEntry("/srv"),
			rootEntry("/srvx", "xfs"),
			rootEntry("/mnt/other", "ext4"),
		]);
		expect(result.total.disk).toBe(10);
	});

	test("a folder that cannot be read counts as unreadable and the walk goes on", async () => {
		const { result } = await walk(
			"/srv",
			dir({
				locked: dir({ x: file(5) }, { denied: true }),
				open: file(40),
				also: dir({ y: file(2) }, { denied: true }),
			}),
		);
		expect(result.unreadable).toBe(2);
		// what is inside a folder that cannot be read is not counted, what is beside it is
		expect(result.total.disk).toBe(40);
		expect(result.complete).toBe(true);
	});

	test("a folder swapped for something else while it was read is dropped as unreadable", async () => {
		const fs = fakeFs("/srv", dir({ a: dir({ f: file(5) }), b: file(1) }));
		let calls = 0;
		const result = await walkTree("/srv", {
			mounts: [rootEntry("/srv")],
			deadline: Number.MAX_SAFE_INTEGER,
			signal: new AbortController().signal,
			fsBytes: GIB,
			pruneMinBytes: 1,
			readdir: fs.readdir,
			lstat: async (path: string) => {
				const st = await fs.lstat(path);
				// the second look at /srv/a finds another inode
				if (path === "/srv/a" && ++calls === 2)
					return { ...st, ino: st.ino + 1 };
				return st;
			},
		});
		expect(result.unreadable).toBe(1);
		expect(result.total.disk).toBe(1);
	});

	test("a folder swapped for a link after its entries were looked at is dropped before the walk goes into it (review m-2)", async () => {
		const fs = fakeFs(
			"/srv",
			dir({ a: dir({ sub: dir({ f: file(5) }) }), b: file(1) }),
		);
		let calls = 0;
		const result = await walkTree("/srv", {
			mounts: [rootEntry("/srv")],
			deadline: Number.MAX_SAFE_INTEGER,
			signal: new AbortController().signal,
			fsBytes: GIB,
			pruneMinBytes: 1,
			readdir: fs.readdir,
			lstat: async (path: string) => {
				const st = await fs.lstat(path);
				// 1: by /srv, 2: the check after the listing, 3: the check after the entries were looked at
				if (path === "/srv/a" && ++calls === 3)
					return { ...st, isDirectory: () => false };
				return st;
			},
		});
		expect(fs.readdirs).toEqual(["/srv", "/srv/a"]);
		expect(result.unreadable).toBe(1);
		expect(result.total.disk).toBe(1);
	});

	test("the mount points it skipped are listed, the kernel's own file systems are not (review I-1)", async () => {
		const { result } = await walk(
			"/",
			dir({
				etc: file(10),
				home: dir({ me: file(5000) }),
				proc: dir({}),
			}),
			{},
			[
				rootEntry("/"),
				rootEntry("/proc", "proc"),
				rootEntry("/run", "tmpfs"),
				rootEntry("/run/user/1000", "tmpfs"),
				rootEntry("/sys/fs/cgroup", "cgroup2"),
				rootEntry("/var/tmp", "ext4"),
				rootEntry("/home", "ext4"),
			],
		);
		expect(result.skipped).toEqual(["/home", "/var/tmp"]);
		// the skipped folder's size is not in the total: that is what the list is for
		expect(result.total.disk).toBe(10);
	});

	test("a folder the sandbox only bound onto itself (ProtectHome=read-only, ReadWritePaths) is walked; a bind of another folder is skipped (owner decision)", async () => {
		// the kernel prints a self-bind of /home on the root file system as root=/home, same device; PrivateTmp's /var/tmp is a
		// bind of a private folder (root=/tmp/systemd-private-x/var/tmp), also on the same device
		const selfBind = (mountPoint: string) => ({
			...rootEntry(mountPoint),
			root: mountPoint,
		});
		const { result, fs } = await walk(
			"/",
			dir({
				etc: dir({ systemd: dir({ system: dir({ u: file(7) }) }) }),
				home: dir({ me: file(5000) }),
				var: dir({ tmp: dir({ t: file(900) }) }),
			}),
			{},
			[
				rootEntry("/"),
				selfBind("/home"),
				selfBind("/etc/systemd/system"),
				{
					...rootEntry("/var/tmp"),
					root: "/tmp/systemd-private-x-neo-helper.service-y/var/tmp",
				},
			],
		);
		expect(result.skipped).toEqual(["/var/tmp"]);
		expect(result.total.disk).toBe(7 + 5000);
		expect(fs.readdirs).toContain("/home");
		expect(fs.readdirs).not.toContain("/var/tmp");
	});

	test("under a btrfs subvolume root the expected root is joined, and another device is another file system", async () => {
		const sub = { ...rootEntry("/"), root: "/@", fstype: "btrfs" };
		const { result } = await walk(
			"/",
			dir({ home: dir({ me: file(10) }), other: dir({ x: file(20) }) }),
			{},
			[
				sub,
				{ ...sub, mountPoint: "/home", root: "/@/home" },
				{ ...sub, mountPoint: "/other", root: "/@/home" },
				{ ...rootEntry("/mnt"), dev: "8:3", root: "/mnt" },
			],
		);
		expect(result.skipped).toEqual(["/mnt", "/other"]);
	});

	test("a mount point below a scanned folder is listed, the root itself is not (review I-1)", async () => {
		const { result } = await walk("/srv", dir({ a: file(1) }), {}, [
			rootEntry("/srv"),
			rootEntry("/srv/inner"),
			rootEntry("/mnt/elsewhere"),
		]);
		expect(result.skipped).toEqual(["/srv/inner"]);
	});

	test("a folder on another device that is not a mount point (an unmounted btrfs subvolume) is left out and listed (review 2, m-19)", async () => {
		const { result } = await walk(
			"/",
			dir({
				var: dir({
					lib: dir({
						docker: dir({
							btrfs: dir({
								// each subvolume has a device number of its own and no mount point
								subvol1: dir({ layer: file(7000) }, { dev: 77 }),
								subvol2: dir({ layer: file(9000) }, { dev: 78 }),
							}),
						}),
					}),
					log: file(10),
				}),
			}),
			{},
			[rootEntry("/")],
		);
		expect(result.total.disk).toBe(10);
		expect(result.skipped).toEqual([
			"/var/lib/docker/btrfs/subvol1",
			"/var/lib/docker/btrfs/subvol2",
		]);
	});

	test("many folders of other devices in one folder are one entry with their number, and the mount points come first (review 1, m-1)", async () => {
		const subvolumes: Record<string, Fake> = {};
		for (let i = 0; i < 150; i++)
			subvolumes[`s${String(i).padStart(3, "0")}`] = dir({}, { dev: 100 + i });
		const { result } = await walk("/", dir({ vols: dir(subvolumes) }), {}, [
			rootEntry("/"),
			rootEntry("/var/tmp"),
		]);
		expect(result.skipped).toEqual(["/var/tmp", "/vols/* (150 folders)"]);
	});

	test("a folder with exactly three folders of other devices lists all three, four are one entry (review 2, m-5)", async () => {
		const three = await walk(
			"/",
			dir({
				v: dir({
					a: dir({}, { dev: 2 }),
					b: dir({}, { dev: 3 }),
					c: dir({}, { dev: 4 }),
				}),
			}),
			{},
			[rootEntry("/")],
		);
		expect(three.result.skipped).toEqual(["/v/a", "/v/b", "/v/c"]);
		const four = await walk(
			"/",
			dir({
				v: dir({
					a: dir({}, { dev: 2 }),
					b: dir({}, { dev: 3 }),
					c: dir({}, { dev: 4 }),
					d: dir({}, { dev: 5 }),
				}),
			}),
			{},
			[rootEntry("/")],
		);
		expect(four.result.skipped).toEqual(["/v/* (4 folders)"]);
	});

	test("folders of other devices directly under the root are `/*`, not `//*` (review 2, m-5)", async () => {
		const { result } = await walk(
			"/",
			dir({
				a: dir({}, { dev: 2 }),
				b: dir({}, { dev: 3 }),
				c: dir({}, { dev: 4 }),
				d: dir({}, { dev: 5 }),
			}),
			{},
			[rootEntry("/")],
		);
		expect(result.skipped).toEqual(["/* (4 folders)"]);
	});

	test("a grouped entry under a parent of about 4090 characters still fits the schema, so the scan does not fail (review 2, I-1)", async () => {
		// 20 levels, the parent is 4090 characters: with the group's text the entry is over the schema's 4096
		const names = Array.from(
			{ length: 20 },
			(_, i) =>
				`${String.fromCharCode(97 + i)}${"x".repeat(i === 19 ? 193 : 203)}`,
		);
		const leaves: Record<string, Fake> = {};
		for (const [i, n] of ["p", "q", "r", "s"].entries())
			leaves[`${n}${"z".repeat(60)}`] = dir({}, { dev: 10 + i });
		let node: Fake = dir(leaves);
		for (const name of names.reverse()) node = dir({ [name]: node });
		const parent = `/${[...names].reverse().join("/")}`;
		expect(parent.length).toBeGreaterThan(4082);
		const { result } = await walk("/", node, {}, [rootEntry("/")]);
		expect(result.skipped).toHaveLength(1);
		expect(result.skipped[0]?.length).toBeLessThanOrEqual(4096);
		expect(DiskScanResult.safeParse(result).success).toBe(true);
		// a long entry keeps its start and its end
		expect(result.skipped[0]).toContain("\u2026");
		expect(result.skipped[0]?.endsWith("/* (4 folders)")).toBe(true);
	});

	test("a mount point with characters that steer a text is shown with them replaced (review 2, m-1)", async () => {
		const { result } = await walk("/", dir({}), {}, [
			rootEntry("/"),
			rootEntry("/mnt/a\u202eb\nc"),
		]);
		expect(result.skipped).toEqual(["/mnt/a?b?c"]);
	});

	test("mount points are listed one by one while they fit (review 2, m-2)", async () => {
		const mounts = [rootEntry("/")];
		for (let i = 0; i < 60; i++)
			mounts.push(rootEntry(`/mnt/m${String(i).padStart(3, "0")}`));
		const { result } = await walk("/", dir({}), {}, mounts);
		expect(result.skipped).toHaveLength(60);
		expect(result.skipped[0]).toBe("/mnt/m000");
	});

	test("mount points are listed one by one; past the room the first ones are shown and the rest is counted (review 3)", async () => {
		const mounts = [rootEntry("/"), rootEntry("/var/tmp")];
		for (let i = 0; i < 150; i++)
			mounts.push(rootEntry(`/mnt/m${String(i).padStart(3, "0")}`));
		const { result } = await walk("/", dir({}), {}, mounts);
		// 151 mount points, room for 80: 79 of them and the count of the 72 others
		expect(result.skipped).toHaveLength(80);
		expect(result.skipped[0]).toBe("/mnt/m000");
		expect(result.skipped[78]).toBe("/mnt/m078");
		expect(result.skipped[79]).toBe("and 72 more mount points");
	});

	test("a mount point per container (overlay2) is one entry, and every real mount point is listed one by one (review 3, I-1)", async () => {
		const mounts = [
			rootEntry("/"),
			rootEntry("/var/tmp"),
			rootEntry("/home"),
			rootEntry("/boot/efi"),
		];
		for (let i = 0; i < 85; i++)
			mounts.push(
				rootEntry(
					`/var/lib/docker/overlay2/${String(i).padStart(4, "0")}/merged`,
				),
			);
		const { result } = await walk("/", dir({}), {}, mounts);
		expect(result.skipped).toEqual([
			"/boot/efi",
			"/home",
			"/var/tmp",
			"/var/lib/docker/overlay2/* (85 mount points)",
		]);
	});

	test("Docker's per-container mounts of up to three are listed by name (review 3)", async () => {
		const { result } = await walk("/", dir({}), {}, [
			rootEntry("/"),
			rootEntry("/var/lib/docker/overlay2/b/merged"),
			rootEntry("/var/lib/docker/overlay2/a/merged"),
		]);
		expect(result.skipped).toEqual([
			"/var/lib/docker/overlay2/a/merged",
			"/var/lib/docker/overlay2/b/merged",
		]);
	});

	test("containerd's per-container root file systems (rootfs/overlayfs) are one entry, and the real mount points are listed by name", async () => {
		const mounts = [
			rootEntry("/"),
			rootEntry("/var/tmp"),
			rootEntry("/home"),
			rootEntry("/boot/efi"),
		];
		for (let i = 0; i < 12; i++)
			mounts.push(
				rootEntry(
					`/var/lib/docker/rootfs/overlayfs/${i.toString(16).padStart(64, "0")}`,
				),
			);
		const { result } = await walk("/", dir({}), {}, mounts);
		expect(result.skipped).toEqual([
			"/boot/efi",
			"/home",
			"/var/tmp",
			"/var/lib/docker/rootfs/overlayfs/* (12 mount points)",
		]);
	});

	test("a long name is cut in the middle on code point boundaries, so no lone surrogate is left (review 3, m-1)", async () => {
		// the emoji at index 1999 and 2000 (a high and a low surrogate) are cut by a cut at 2000; the tail starts inside one
		const name = `/mnt/${"a".repeat(1994)}${"\u{1F600}".repeat(1100)}b`;
		expect(name.length).toBe(4200);
		const { result } = await walk("/", dir({}), {}, [
			rootEntry("/"),
			rootEntry(name),
		]);
		const [entry] = result.skipped;
		expect(result.skipped).toHaveLength(1);
		expect(entry?.length).toBeLessThanOrEqual(4096);
		expect(entry).toContain("\u2026");
		expect(entry).not.toMatch(
			/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
		);
		expect(entry?.endsWith("b")).toBe(true);
		expect(DiskScanResult.safeParse(result).success).toBe(true);
	});

	test("names of other-device folders that steer a text are replaced in the list (review 1, m-2)", async () => {
		const { result } = await walk(
			"/",
			dir({ a: dir({ "x\u202ey\nz": dir({}, { dev: 9 }) }) }),
			{},
			[rootEntry("/")],
		);
		expect(result.skipped).toEqual(["/a/x?y?z"]);
	});

	test("folders of other devices in more parents than are remembered count into the group that is shown (review 3, m-3)", async () => {
		const parents: Record<string, Fake> = {};
		for (let i = 0; i < 250; i++)
			parents[`p${String(i).padStart(3, "0")}`] = dir({
				v: dir({}, { dev: 500 + i }),
			});
		const { result } = await walk("/", dir({ z: dir(parents) }), {}, [
			rootEntry("/"),
		]);
		// 200 parents are remembered and merged into /z; the other 50 are counted into it
		expect(result.skipped).toEqual(["/z/* (250 folders)"]);
	});

	test("a turned-away parent with no group above it is counted as an entry that is left out (review 3, m-3)", async () => {
		const parents: Record<string, Fake> = {};
		for (let i = 0; i < 200; i++)
			parents[`p${String(i).padStart(3, "0")}`] = dir({
				v: dir({}, { dev: 500 + i }),
			});
		// found after the 200 parents of /z are remembered, and under no folder that is shown
		const { result } = await walk(
			"/",
			dir({ z: dir(parents), zz: dir({ k: dir({}, { dev: 9 }) }) }),
			{},
			[rootEntry("/")],
		);
		expect(result.skipped).toEqual([
			"/z/* (200 folders)",
			"and 1 more entries",
		]);
	});

	test("when more parents were turned away than are remembered, the rest is said to be uncounted (review 2, m-5)", async () => {
		const parents: Record<string, Fake> = {};
		for (let i = 0; i < 1300; i++)
			parents[`p${String(i).padStart(4, "0")}`] = dir({
				v: dir({}, { dev: 5 + i }),
			});
		const { result } = await walk("/", dir({ z: dir(parents) }), {}, [
			rootEntry("/"),
		]);
		// 200 remembered + 1000 counted parents; the last 100 are in no count
		expect(result.skipped).toEqual(["/z/* (1200 folders)", "and more entries"]);
	});

	test("a lone folder of another device near the root stays listed when deep ones are merged (review 3)", async () => {
		const parents: Record<string, Fake> = {};
		for (let i = 0; i < 120; i++)
			parents[`p${String(i).padStart(3, "0")}`] = dir({
				v: dir({}, { dev: 500 + i }),
			});
		const { result } = await walk(
			"/",
			dir({ z: dir(parents), lone: dir({}, { dev: 9 }) }),
			{},
			[rootEntry("/")],
		);
		expect(result.skipped).toEqual(["/lone", "/z/* (120 folders)"]);
	});
});

describe("walkTree: names that are not UTF-8 (review m-1)", () => {
	// 0xE9 is "é" in Latin-1 and not valid UTF-8 on its own
	const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9]);

	function badNameFs() {
		const lstats: string[] = [];
		const st = (disk: number, isDir: boolean): WalkStat => ({
			dev: 1,
			ino: 1000 + disk,
			nlink: 1,
			size: disk,
			blocks: disk / 512,
			isDirectory: () => isDir,
		});
		const text = (p: string | Buffer) =>
			typeof p === "string" ? p : p.toString("latin1");
		return {
			lstats,
			lstat: async (p: string | Buffer): Promise<WalkStat> => {
				lstats.push(text(p));
				switch (text(p)) {
					case "/srv":
						return st(0, true);
					case "/srv/ok.txt":
						return st(1024, false);
					case "/srv/café":
						return st(8192, true);
					case "/srv/café/big":
						return st(4096, false);
					default:
						throw Object.assign(new Error("gone"), { code: "ENOENT" });
				}
			},
			readdir: async (p: string | Buffer): Promise<(string | Buffer)[]> => {
				if (text(p) === "/srv") return ["ok.txt", latin1];
				if (text(p) === "/srv/café") return ["big"];
				throw new Error(`unexpected readdir ${text(p)}`);
			},
		};
	}

	test("a folder with such a name is walked by its raw bytes and counted, never dropped", async () => {
		const fs = badNameFs();
		const result = await walkTree("/srv", {
			mounts: [rootEntry("/srv")],
			deadline: Number.MAX_SAFE_INTEGER,
			signal: new AbortController().signal,
			fsBytes: GIB,
			pruneMinBytes: 1,
			lstat: fs.lstat,
			readdir: fs.readdir,
		});
		expect(result.total.disk).toBe(1024 + 8192 + 4096);
		expect(result.files).toBe(2);
		expect(result.dirs).toBe(2);
		// shown lossily: the bad byte is the replacement character
		expect(names(result.tree)).toContain("caf�");
		expect(result.unreadable).toBe(0);
	});

	test("a mount point whose name is not UTF-8 is skipped too: the mount table is text, the walk's path is bytes (review m-18)", async () => {
		const seen: string[] = [];
		const result = await walkTree("/srv", {
			// mountinfo read as UTF-8 text has the replacement character where the byte was
			mounts: [rootEntry("/srv"), rootEntry("/srv/caf�")],
			deadline: Number.MAX_SAFE_INTEGER,
			signal: new AbortController().signal,
			fsBytes: GIB,
			pruneMinBytes: 1,
			lstat: async (p) => {
				seen.push(typeof p === "string" ? p : p.toString("latin1"));
				return {
					dev: 1,
					ino: 5,
					nlink: 1,
					size: 4096,
					blocks: 8,
					isDirectory: () => true,
				};
			},
			readdir: async (p) =>
				typeof p === "string" && p === "/srv" ? [latin1] : [],
		});
		expect(seen).toEqual(["/srv", "/srv", "/srv"]);
		expect(result.skipped).toEqual(["/srv/caf�"]);
		expect(result.dirs).toBe(1);
	});

	test("an entry that cannot be looked at for another reason than being gone is counted as unreadable", async () => {
		const result = await walkTree("/srv", {
			mounts: [rootEntry("/srv")],
			deadline: Number.MAX_SAFE_INTEGER,
			signal: new AbortController().signal,
			fsBytes: GIB,
			pruneMinBytes: 1,
			lstat: async (p) => {
				if (p === "/srv/locked")
					throw Object.assign(new Error("no"), { code: "EACCES" });
				if (p === "/srv/gone")
					throw Object.assign(new Error("gone"), { code: "ENOENT" });
				return {
					dev: 1,
					ino: 1,
					nlink: 1,
					size: 0,
					blocks: 0,
					isDirectory: () => p === "/srv",
				};
			},
			readdir: async () => ["locked", "gone"],
		});
		expect(result.unreadable).toBe(1);
	});

	test("on a real file system a name with a stray byte is counted when the system allows one", async () => {
		const base = realpathSync(mkdtempSync(join(tmpdir(), "neo-disk-scan-")));
		try {
			const name = Buffer.concat([
				Buffer.from(`${base}/`),
				Buffer.from([0x63, 0xe9]),
			]);
			try {
				mkdirSync(name);
			} catch {
				return; // macOS (APFS) refuses a name that is not UTF-8; the in-memory test above covers the walk
			}
			writeFileSync(
				Buffer.concat([name, Buffer.from("/f")]),
				Buffer.alloc(8192, 1),
			);
			const result = await walkTree(base, {
				mounts: [rootEntry(base)],
				deadline: Number.MAX_SAFE_INTEGER,
				signal: new AbortController().signal,
				fsBytes: 100 * GIB,
				pruneMinBytes: 1,
			});
			expect(result.files).toBe(1);
			expect(result.total.disk).toBeGreaterThanOrEqual(8192);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});
});

describe("walkTree: ending early", () => {
	test("the time cap ends the walk with the tree seen so far and complete=false", async () => {
		const tree = dir(
			Object.fromEntries(
				Array.from({ length: 10 }, (_, i) => [`d${i}`, dir({ f: file(100) })]),
			),
		);
		const fs = fakeFs("/srv", tree);
		let clock = 0;
		const { result } = await walk("/srv", tree, {
			now: () => clock,
			deadline: 5,
			lstat: async (path: string) => {
				if (path.endsWith("/f")) clock += 1;
				return fs.lstat(path);
			},
			readdir: fs.readdir,
		});
		expect(result.complete).toBe(false);
		expect(result.total.disk).toBeGreaterThan(0);
		expect(result.total.disk).toBeLessThan(1000);
	});

	test("an abort stops it the same way", async () => {
		const tree = dir(
			Object.fromEntries(
				Array.from({ length: 10 }, (_, i) => [`d${i}`, dir({ f: file(100) })]),
			),
		);
		const fs = fakeFs("/srv", tree);
		const controller = new AbortController();
		let seen = 0;
		const { result } = await walk("/srv", tree, {
			signal: controller.signal,
			lstat: async (path: string) => {
				if (path.endsWith("/f") && ++seen === 3) controller.abort();
				return fs.lstat(path);
			},
			readdir: fs.readdir,
		});
		expect(result.complete).toBe(false);
		expect(result.total.disk).toBeLessThan(1000);
		expect(result.total.disk).toBeGreaterThan(0);
	});

	test("a deadline that has passed before the first folder gives an empty, incomplete tree", async () => {
		const { result } = await walk("/srv", dir({ a: file(10) }), {
			now: () => 10,
			deadline: 5,
		});
		expect(result.complete).toBe(false);
		expect(result.total.disk).toBe(0);
	});
});

describe("walkTree: refusals", () => {
	test("a root that is not in the mount table is refused", async () => {
		await expect(
			walk("/srv/sub", dir({}), {}, [rootEntry("/srv")]),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test.each(["/proc", "/sys", "/dev", "/run"])(
		"%s is refused even when the table lists it",
		async (root) => {
			await expect(
				walk(root, dir({}), {}, [rootEntry(root)]),
			).rejects.toMatchObject({ code: "INVALID" });
		},
	);
});

// ---- the real file system: links, a sparse file and a real mount-table skip on a temporary tree ----

describe("walkTree on a real folder", () => {
	let base = "";
	beforeEach(() => {
		base = realpathSync(mkdtempSync(join(tmpdir(), "neo-disk-scan-")));
	});
	afterEach(() => rmSync(base, { recursive: true, force: true }));

	const real = (
		over: Partial<Parameters<typeof walkTree>[1]> = {},
		mounts?: MountInfoEntry[],
	) =>
		walkTree(base, {
			mounts: mounts ?? [rootEntry(base)],
			deadline: Number.MAX_SAFE_INTEGER,
			signal: new AbortController().signal,
			fsBytes: 100 * GIB,
			pruneMinBytes: 1,
			...over,
		});

	test("a hard-linked file is counted once", async () => {
		writeFileSync(join(base, "a"), Buffer.alloc(64 * 1024, 1));
		linkSync(join(base, "a"), join(base, "a-link"));
		const result = await real();
		expect(result.files).toBe(2);
		// two names, one set of blocks: counted twice it would be at least 128 KiB
		expect(result.total.disk).toBeGreaterThanOrEqual(64 * 1024);
		expect(result.total.disk).toBeLessThan(128 * 1024);
	});

	test("a symlink and a symlink loop are not followed", async () => {
		mkdirSync(join(base, "d"));
		symlinkSync(base, join(base, "d", "up"));
		symlinkSync(join(base, "d"), join(base, "loop"));
		symlinkSync("/etc", join(base, "etc-link"));
		const result = await real();
		expect(result.complete).toBe(true);
		expect(result.unreadable).toBe(0);
		expect(result.dirs).toBe(2);
		// links use no blocks of their own; followed, /etc alone would be far above this
		expect(result.total.disk).toBeLessThan(16 * 1024);
	});

	test("a sparse file reports its apparent size above what it uses", async () => {
		const path = join(base, "sparse.img");
		writeFileSync(path, "x");
		truncateSync(path, 512 * MIB);
		const { tree } = await real();
		const node = child(tree, "sparse.img");
		expect(node.size).toBe(512 * MIB);
		expect(node.disk).toBeLessThan(node.size);
	});

	test("a folder listed as another mount is not entered", async () => {
		mkdirSync(join(base, "nas"));
		writeFileSync(join(base, "nas", "movie"), Buffer.alloc(8192, 1));
		writeFileSync(join(base, "keep"), Buffer.alloc(8192, 1));
		const withMount = await real({}, [
			rootEntry(base),
			rootEntry(join(base, "nas"), "nfs"),
		]);
		expect(names(withMount.tree)).toContain("keep");
		expect(names(withMount.tree)).not.toContain("nas");
		const without = await real();
		expect(without.total.disk).toBeGreaterThan(withMount.total.disk);
	});
});

// ---- the operation ----

const MOUNTINFO = [
	"1 0 8:2 / / rw - ext4 /dev/sda2 rw",
	"2 1 0:5 / /proc rw - proc proc rw",
	"3 1 0:21 / /run rw - tmpfs tmpfs rw",
	"4 1 8:3 / /srv rw - xfs /dev/sdb1 rw",
	"5 1 0:60 / /mnt/neo/media rw - nfs4 10.0.0.9:/vol rw",
	"6 1 0:61 / /mnt/neo/other rw - cifs //nas/other rw",
	"7 4 0:62 / /srv/inner rw - ext4 /dev/sdc1 rw",
	"8 1 0:63 / /mnt/ro rw - vfat /dev/sdd1 rw",
	"9 1 0:64 / /mnt/ram rw - tmpfs tmpfs rw",
].join("\n");

function moduleWith(over: Partial<DiskDeps> = {}) {
	const calls: { input: WalkerInput; signal: AbortSignal }[] = [];
	const deps: DiskDeps = {
		readMounts: async () => MOUNTINFO,
		probe: async () => ({
			type: "ext2/ext3",
			sizeBytes: 500 * GIB,
			freeBytes: 100 * GIB,
		}),
		now: () => 1_000,
		walk: async (input, signal) => {
			calls.push({ input, signal });
			return {
				root: input.root,
				fsType: "ext4",
				device: "/dev/sda2",
				total: { disk: 1, size: 1 },
				files: 1,
				dirs: 1,
				unreadable: 0,
				skipped: [],
				complete: true,
				tree: { name: input.root, disk: 1, size: 1, dir: true },
			};
		},
		...over,
	};
	const ops = createDiskModule(deps).ops;
	return { ops, calls, deps };
}

const args = (root: string, allowedNas: string[] = []) => ({
	root,
	maxMs: 60_000,
	allowedNas,
});

describe("disk.scan operation", () => {
	test("walks a local mount point with the other mount points below it and a deadline of now + maxMs", async () => {
		const { ops, calls } = moduleWith();
		const out = await ops["disk.scan"](args("/srv"));
		expect(out.root).toBe("/srv");
		expect(calls).toHaveLength(1);
		const input = calls[0]?.input as WalkerInput;
		expect(input).toMatchObject({
			root: "/srv",
			deadline: 61_000,
			fsBytes: 500 * GIB,
		});
		expect(input.mounts.map((m) => m.mountPoint).sort()).toEqual([
			"/srv",
			"/srv/inner",
		]);
		expect(input.mounts.find((m) => m.mountPoint === "/srv")?.fstype).toBe(
			"xfs",
		);
	});

	test("what the walk reports goes to the protocol's progress, and nothing is lost when nobody listens", async () => {
		const reports: DiskScanProgress[] = [];
		const { ops } = moduleWith({
			walk: async (input, _signal, onProgress) => {
				onProgress?.({ bytes: 5, entries: 1, folder: "/srv/a" });
				return {
					root: input.root,
					fsType: "ext4",
					device: "d",
					total: { disk: 1, size: 1 },
					files: 1,
					dirs: 1,
					unreadable: 0,
					skipped: [],
					complete: true,
					tree: { name: input.root, disk: 1, size: 1, dir: true },
				};
			},
		});
		await ops["disk.scan"](args("/srv"), {
			signal: new AbortController().signal,
			progress: (p) => reports.push(p as DiskScanProgress),
		});
		expect(reports).toEqual([{ bytes: 5, entries: 1, folder: "/srv/a" }]);
		await expect(ops["disk.scan"](args("/srv"))).resolves.toBeDefined();
	});

	test.each([
		["a folder that is not a mount point", "/srv/data"],
		["a folder that does not exist", "/nope"],
		["a parent of mount points that is none itself", "/mnt"],
		["/proc", "/proc"],
		["/run (tmpfs)", "/run"],
	])("%s is refused and nothing is walked", async (_label, root) => {
		const { ops, calls } = moduleWith();
		await expect(ops["disk.scan"](args(root))).rejects.toMatchObject({
			code: expect.stringMatching(/INVALID|FORBIDDEN/),
		});
		expect(calls).toEqual([]);
	});

	test("a file system type outside the lists (tmpfs, proc) is refused even if the caller names it", async () => {
		const { ops, calls } = moduleWith();
		await expect(
			ops["disk.scan"](args("/mnt/ram", ["/mnt/ram"])),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(calls).toEqual([]);
	});

	test("a local walk is held to 30 minutes whatever the caller asks, a NAS walk to what it asks (up to 2 hours)", async () => {
		const { ops, calls } = moduleWith();
		await ops["disk.scan"]({
			root: "/srv",
			maxMs: 2 * 3_600_000,
			allowedNas: [],
		});
		await ops["disk.scan"]({
			root: "/mnt/neo/media",
			maxMs: 2 * 3_600_000,
			allowedNas: ["/mnt/neo/media"],
		});
		expect(calls.map((c) => c.input.deadline)).toEqual([
			1_000 + 30 * 60_000,
			1_000 + 2 * 3_600_000,
		]);
	});

	test("a NAS root that neod does not manage is refused; one it lists is walked", async () => {
		const { ops, calls } = moduleWith();
		await expect(
			ops["disk.scan"](args("/mnt/neo/media")),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			ops["disk.scan"](args("/mnt/neo/media", ["/mnt/neo/other"])),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(calls).toEqual([]);
		await ops["disk.scan"](args("/mnt/neo/media", ["/mnt/neo/media"]));
		await ops["disk.scan"](
			args("/mnt/neo/other", ["/mnt/neo/media", "/mnt/neo/other"]),
		);
		expect(calls.map((c) => c.input.root)).toEqual([
			"/mnt/neo/media",
			"/mnt/neo/other",
		]);
	});

	test("listing a local mount point in allowedNas does not make it a NAS root, and listing / or / types does not widen the types", async () => {
		const { ops, calls } = moduleWith();
		await ops["disk.scan"](args("/", ["/"]));
		await ops["disk.scan"](args("/mnt/ro", []));
		expect(calls.map((c) => c.input.root)).toEqual(["/", "/mnt/ro"]);
	});

	test("the stacked mount at a path decides: the last line wins", async () => {
		const text = [
			"1 0 8:2 / /srv rw - ext4 /dev/a rw",
			"2 1 0:60 / /srv rw - tmpfs tmpfs rw",
		].join("\n");
		const { ops } = moduleWith({ readMounts: async () => text });
		await expect(ops["disk.scan"](args("/srv"))).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	test("a second scan while one runs is refused, and the next one runs after it", async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((r) => {
			release = r;
		});
		let n = 0;
		const { ops, deps } = moduleWith();
		const slow = createDiskModule({
			...deps,
			walk: async (input, signal) => {
				n += 1;
				await gate;
				return deps.walk(input, signal);
			},
		}).ops;
		const first = slow["disk.scan"](args("/srv"));
		await expect(slow["disk.scan"](args("/"))).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		release();
		await first;
		await slow["disk.scan"](args("/"));
		expect(n).toBe(2);
	});

	test("the signal of the request reaches the walk", async () => {
		const { ops, calls } = moduleWith();
		const controller = new AbortController();
		await ops["disk.scan"](args("/srv"), { signal: controller.signal });
		expect(calls[0]?.signal).toBe(controller.signal);
	});

	test("a request that was stopped before the walk began starts no walk (review m-20)", async () => {
		const { ops, calls } = moduleWith();
		const controller = new AbortController();
		controller.abort();
		await expect(
			ops["disk.scan"](args("/srv"), { signal: controller.signal }),
		).rejects.toMatchObject({ code: "UNAVAILABLE", message: /stopped/ });
		expect(calls).toHaveLength(0);
	});

	test("a probe that fails (a hung share) fails the scan and walks nothing", async () => {
		const { ops, calls } = moduleWith({
			probe: async () => {
				throw Object.assign(new Error("x"), {
					code: "UNAVAILABLE",
					name: "NeoError",
				});
			},
		});
		await expect(ops["disk.scan"](args("/srv"))).rejects.toThrow();
		expect(calls).toEqual([]);
	});

	test("hostile arguments never reach the handler: runOp refuses them", async () => {
		const { ops } = moduleWith();
		const handlers = { ...createOps(defaultOpsDeps(() => "1")), ...ops };
		for (const bad of [
			{ root: "../etc", maxMs: 60_000, allowedNas: [] },
			{ root: "/srv/../etc", maxMs: 60_000, allowedNas: [] },
			{ root: "/srv", maxMs: 60_000, allowedNas: [], follow: true },
			{ root: "/srv", maxMs: 1, allowedNas: [] },
		])
			await expect(runOp(handlers, "disk.scan", bad)).rejects.toMatchObject({
				code: "INVALID",
			});
	});

	test("is registered in the real op table with the 3-hour-or-less kill timer of the op list", () => {
		const ops = createOps(defaultOpsDeps(() => "1"));
		expect(typeof ops["disk.scan"]).toBe("function");
		expect(helperOpTimeoutMs("disk.scan")).toBe(
			HELPER_OPS["disk.scan"].timeoutMs,
		);
	});
});

// ---- the child process: the part that runs under nice and ionice ----

describe("runChildMain", () => {
	let base = "";
	beforeEach(() => {
		base = realpathSync(mkdtempSync(join(tmpdir(), "neo-disk-child-")));
	});
	afterEach(() => rmSync(base, { recursive: true, force: true }));

	test("reads the request as JSON, walks it and answers one JSON text that parses as a result", async () => {
		writeFileSync(join(base, "f"), Buffer.alloc(16384, 1));
		const input: WalkerInput = {
			root: base,
			deadline: Date.now() + 60_000,
			fsBytes: 100 * GIB,
			mounts: [rootEntry(base)],
		};
		const out = await runChildMain(
			JSON.stringify(input),
			new AbortController().signal,
		);
		const parsed = DiskScanResult.parse(JSON.parse(out));
		expect(parsed.root).toBe(base);
		expect(parsed.complete).toBe(true);
		expect(parsed.total.disk).toBeGreaterThan(0);
	});

	test("takes a progress callback for the walk (a real folder is too fast for a line: none comes)", async () => {
		writeFileSync(join(base, "f"), Buffer.alloc(16384, 1));
		const seen: DiskScanProgress[] = [];
		const out = await runChildMain(
			JSON.stringify({
				root: base,
				deadline: Date.now() + 60_000,
				fsBytes: 100 * GIB,
				mounts: [rootEntry(base)],
			}),
			new AbortController().signal,
			(p) => seen.push(p),
		);
		expect(DiskScanResult.parse(JSON.parse(out)).complete).toBe(true);
		expect(seen).toEqual([]);
	});

	test.each([
		["text that is not JSON", "nope"],
		["a missing root", JSON.stringify({ deadline: 1, fsBytes: 1, mounts: [] })],
		[
			"an extra key",
			JSON.stringify({
				root: "/srv",
				deadline: 1,
				fsBytes: 1,
				mounts: [],
				x: 1,
			}),
		],
		[
			"a relative root",
			JSON.stringify({
				root: "srv",
				deadline: 1,
				fsBytes: 1,
				mounts: [
					{
						root: "/",
						mountPoint: "srv",
						fstype: "ext4",
						source: "x",
						dev: "8:2",
					},
				],
			}),
		],
	])("%s is refused", async (_label, text) => {
		await expect(
			runChildMain(text, new AbortController().signal),
		).rejects.toThrow();
	});

	test("a root that is not in the mounts it was given is refused (the child re-checks)", async () => {
		const input: WalkerInput = {
			root: base,
			deadline: Date.now() + 60_000,
			fsBytes: GIB,
			mounts: [rootEntry("/somewhere/else")],
		};
		await expect(
			runChildMain(JSON.stringify(input), new AbortController().signal),
		).rejects.toMatchObject({ code: "INVALID" });
	});
});

describe("runWalker (the child process)", () => {
	let base = "";
	beforeEach(() => {
		base = realpathSync(mkdtempSync(join(tmpdir(), "neo-disk-walker-")));
	});
	afterEach(() => rmSync(base, { recursive: true, force: true }));

	const input: WalkerInput = {
		root: "/srv",
		deadline: Date.now() + 60_000,
		fsBytes: GIB,
		mounts: [rootEntry("/srv")],
	};
	const OK = JSON.stringify({
		root: "/srv",
		fsType: "ext4",
		device: "d",
		total: { disk: 1, size: 1 },
		files: 0,
		dirs: 1,
		unreadable: 0,
		skipped: [],
		complete: true,
		tree: { name: "/srv", disk: 1, size: 1, dir: true },
	});
	const script = (name: string, code: string) => {
		const path = join(base, name);
		writeFileSync(path, code);
		return { file: process.execPath, args: [path] };
	};

	test("sends the request on stdin and returns what the program prints", async () => {
		const cmd = script(
			"echo.js",
			`let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const i=JSON.parse(s);process.stdout.write(${JSON.stringify(OK)}.replace("/srv",i.root));});`,
		);
		const out = await runWalker(input, new AbortController().signal, { cmd });
		expect(JSON.parse(out).root).toBe("/srv");
	});

	test("the child runs with a minimal environment", async () => {
		process.env.NEO_DISK_SECRET = "no";
		const cmd = script(
			"env.js",
			`process.stdin.resume();process.stdin.on("end",()=>process.stdout.write(JSON.stringify(Object.keys(process.env).sort())));`,
		);
		const out = await runWalker(input, new AbortController().signal, { cmd });
		delete process.env.NEO_DISK_SECRET;
		expect(JSON.parse(out)).not.toContain("NEO_DISK_SECRET");
	});

	test("an abort sends SIGTERM and the program may still answer with what it has", async () => {
		const cmd = script(
			"term.js",
			// the program says it is ready (a progress line) once its SIGTERM handler is there; the test aborts on that line,
			// not after a fixed time, which a loaded machine could outlast (the start of node can take seconds)
			`process.stdin.resume();process.on("SIGTERM",()=>{process.stdout.write(${JSON.stringify(OK)});process.exit(0);});process.stdout.write('P {"bytes":1,"entries":1,"folder":""}\\n');setTimeout(()=>{},60000);`,
		);
		const controller = new AbortController();
		const run = runWalker(input, controller.signal, {
			cmd,
			onProgress: () => controller.abort(),
			progressMinIntervalMs: 0,
		});
		expect(JSON.parse(await run).complete).toBe(true);
	});

	test("a program that ignores SIGTERM is killed after the grace time", async () => {
		const cmd = script(
			"stubborn.js",
			`process.stdin.resume();process.on("SIGTERM",()=>{});setTimeout(()=>{},60000);`,
		);
		const controller = new AbortController();
		const started = Date.now();
		const run = runWalker(input, controller.signal, { cmd, graceMs: 300 });
		setTimeout(() => controller.abort(), 100);
		await expect(run).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(Date.now() - started).toBeLessThan(5000);
	});

	test("a program that runs past the deadline plus the grace time is killed", async () => {
		const cmd = script(
			"hang.js",
			`process.stdin.resume();setTimeout(()=>{},60000);`,
		);
		const late: WalkerInput = { ...input, deadline: Date.now() + 100 };
		const started = Date.now();
		await expect(
			runWalker(late, new AbortController().signal, { cmd, graceMs: 200 }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(Date.now() - started).toBeLessThan(5000);
	});

	test("too much output, a failing exit and a program that is not there are errors, never a result", async () => {
		const chatty = script(
			"chatty.js",
			`process.stdin.resume();setInterval(()=>process.stdout.write("x".repeat(65536)),1);`,
		);
		await expect(
			runWalker(input, new AbortController().signal, {
				cmd: chatty,
				maxOutputBytes: 100_000,
			}),
		).rejects.toMatchObject({ code: "INVALID" });
		const failing = script(
			"fail.js",
			`process.stdin.resume();process.stdin.on("end",()=>process.exit(3));`,
		);
		await expect(
			runWalker(input, new AbortController().signal, { cmd: failing }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		await expect(
			runWalker(input, new AbortController().signal, {
				cmd: { file: join(base, "missing"), args: [] },
			}),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	describe("progress lines", () => {
		const line = (bytes: number) =>
			`P ${JSON.stringify({ bytes, entries: bytes / 10, folder: "/srv/a" })}\n`;
		const printing = (name: string, lines: string[]) =>
			script(
				name,
				`process.stdin.resume();process.stdin.on("end",()=>{${lines
					.map((l) => `process.stdout.write(${JSON.stringify(l)});`)
					.join("")}process.stdout.write(${JSON.stringify(OK)});});`,
			);

		test("progress lines go to onProgress and stay out of the answer", async () => {
			const cmd = printing("p1.js", [line(10), line(20)]);
			const seen: DiskScanProgress[] = [];
			const out = await runWalker(input, new AbortController().signal, {
				cmd,
				onProgress: (p) => seen.push(p),
				progressMinIntervalMs: 0,
			});
			expect(JSON.parse(out).root).toBe("/srv");
			expect(seen).toEqual([
				{ bytes: 10, entries: 1, folder: "/srv/a" },
				{ bytes: 20, entries: 2, folder: "/srv/a" },
			]);
		});

		test("a program that prints progress without anybody listening still answers", async () => {
			const cmd = printing("p2.js", [line(10)]);
			const out = await runWalker(input, new AbortController().signal, {
				cmd,
			});
			expect(JSON.parse(out).root).toBe("/srv");
		});

		test("lines that come faster than the interval are dropped (a fake clock)", async () => {
			const cmd = printing("p3.js", [line(10), line(20), line(30)]);
			const seen: number[] = [];
			await runWalker(input, new AbortController().signal, {
				cmd,
				onProgress: (p) => seen.push(p.bytes),
				progressMinIntervalMs: 250,
				now: () => 5_000,
			});
			expect(seen).toEqual([10]);
		});

		test("a line that is not a progress report is dropped, the walk goes on", async () => {
			const cmd = printing("p4.js", [
				'P {"bytes":-1,"entries":0,"folder":""}\n',
				"P not json\n",
				line(30),
			]);
			const seen: number[] = [];
			const out = await runWalker(input, new AbortController().signal, {
				cmd,
				onProgress: (p) => seen.push(p.bytes),
				progressMinIntervalMs: 0,
			});
			expect(seen).toEqual([30]);
			expect(JSON.parse(out).root).toBe("/srv");
		});

		test("a progress line that is too long is dropped and the walk goes on (review round 1, I-1)", async () => {
			const cmd = printing("p5.js", [`P ${"x".repeat(5000)}\n`, line(70)]);
			const seen: number[] = [];
			const out = await runWalker(input, new AbortController().signal, {
				cmd,
				onProgress: (p) => seen.push(p.bytes),
				progressMinIntervalMs: 0,
			});
			expect(seen).toEqual([70]);
			expect(JSON.parse(out).root).toBe("/srv");
		});

		test("a too long line that arrives in pieces is dropped the same way", async () => {
			const cmd = script(
				"p5b.js",
				`process.stdin.resume();process.stdin.on("end",()=>{const w=s=>process.stdout.write(s);w("P ");for(let i=0;i<10;i++)w("x".repeat(500));w("\\n");w(${JSON.stringify(line(90))});w(${JSON.stringify(OK)});});`,
			);
			const seen: number[] = [];
			const out = await runWalker(input, new AbortController().signal, {
				cmd,
				onProgress: (p) => seen.push(p.bytes),
				progressMinIntervalMs: 0,
			});
			expect(seen).toEqual([90]);
			expect(JSON.parse(out).root).toBe("/srv");
		});

		test("there is no total over all the progress lines: the last of a long walk is forwarded like the first (review 2, N-4)", async () => {
			// 14 000 lines of about 640 bytes: 9 MB, past the 8 MiB total that used to freeze the figures. The child makes them.
			const cmd = script(
				"p6.js",
				`process.stdin.resume();process.stdin.on("end",()=>{const f=String.fromCodePoint(128193).repeat(150);for(let i=0;i<14000;i++)process.stdout.write("P "+JSON.stringify({bytes:i,entries:i,folder:f})+String.fromCharCode(10));process.stdout.write(${JSON.stringify(OK)});});`,
			);
			let count = 0;
			let last = -1;
			const out = await runWalker(input, new AbortController().signal, {
				cmd,
				onProgress: (p) => {
					count += 1;
					last = p.bytes;
				},
				progressMinIntervalMs: 0,
			});
			expect(count).toBe(14_000);
			expect(last).toBe(13_999);
			expect(JSON.parse(out).root).toBe("/srv");
		});

		test("the answer still counts against the output limit when progress came first", async () => {
			const cmd = script(
				"p7.js",
				`process.stdin.resume();process.stdout.write(${JSON.stringify(line(1))});setInterval(()=>process.stdout.write("x".repeat(65536)),1);`,
			);
			await expect(
				runWalker(input, new AbortController().signal, {
					cmd,
					maxOutputBytes: 100_000,
				}),
			).rejects.toMatchObject({ code: "INVALID" });
		});
	});

	test("the default command is nice -n 19, ionice -c 3, then node with a bounded heap and the child script", async () => {
		const { defaultWalkerCommand } = await import("./disk-scan.js");
		const cmd = defaultWalkerCommand();
		expect(cmd.file).toBe("/usr/bin/nice");
		expect(cmd.args.slice(0, 6)).toEqual([
			"-n",
			"19",
			"/usr/bin/ionice",
			"-c",
			"3",
			process.execPath,
		]);
		expect(cmd.args).toContain("--max-old-space-size=512");
		expect(cmd.args.at(-1)).toMatch(/disk-walk-child\.(js|ts)$/);
	});
});

describe("walkTree: progress", () => {
	const tree = dir({
		a: dir({ one: file(100), two: file(200), deep: dir({ three: file(300) }) }),
		b: dir({ four: file(400), five: file(500) }),
		loose: file(50),
	});

	/** A clock that moves with every `lstat` of the walk, so the progress timer is exact and no real time passes. */
	const ticking = (everyMs: number, stepMs = 100) => {
		let t = 1_000;
		const seen: DiskScanProgress[] = [];
		const fs = fakeFs("/srv", tree);
		const over: Partial<Parameters<typeof walkTree>[1]> = {
			now: () => t,
			lstat: async (p) => {
				t += stepMs;
				return fs.lstat(p as string);
			},
			readdir: fs.readdir,
			progressEveryMs: everyMs,
			onProgress: (p) => seen.push(p),
		};
		return { over, seen };
	};

	test("reports the bytes and entries counted so far and the top-level folder, no more often than the interval", async () => {
		const { over, seen } = ticking(500);
		const { result } = await walk("/srv", tree, over);
		expect(seen.length).toBeGreaterThan(1);
		for (const p of seen) {
			expect(DiskScanProgress.safeParse(p).success).toBe(true);
			expect(["/srv/a", "/srv/b", "/srv/loose", ""]).toContain(p.folder);
		}
		for (let i = 1; i < seen.length; i++) {
			expect(seen[i]?.bytes).toBeGreaterThanOrEqual(seen[i - 1]?.bytes ?? 0);
			expect(seen[i]?.entries).toBeGreaterThanOrEqual(
				seen[i - 1]?.entries ?? 0,
			);
		}
		// never more than the walk found in the end
		const last = seen[seen.length - 1];
		expect(last?.bytes).toBeLessThanOrEqual(result.total.disk);
		expect(last?.entries).toBeLessThanOrEqual(result.files + result.dirs);
		// 100 ms per look at an entry and 500 ms between lines: at most one line per 5 looks
		expect(seen.length).toBeLessThanOrEqual(
			Math.ceil((result.files + result.dirs) / 5) + 1,
		);
	});

	test("a fast walk reports nothing: the first line comes only after one interval", async () => {
		const { over, seen } = ticking(60_000);
		await walk("/srv", tree, over);
		expect(seen).toEqual([]);
	});

	test("a progress callback that throws does not end the walk", async () => {
		const { over } = ticking(100);
		over.onProgress = () => {
			throw new Error("boom");
		};
		const { result } = await walk("/srv", tree, over);
		expect(result.total.disk).toBe(1550);
		expect(result.complete).toBe(true);
	});

	test("the folder is cut to the schema's length", async () => {
		const long = "x".repeat(400);
		const t2 = dir({ [long]: dir({ f: file(10), g: file(10), h: file(10) }) });
		const fs = fakeFs("/srv", t2);
		let t = 0;
		const seen: DiskScanProgress[] = [];
		await walk("/srv", t2, {
			now: () => t,
			lstat: async (p) => {
				t += 1000;
				return fs.lstat(p as string);
			},
			readdir: fs.readdir,
			progressEveryMs: 500,
			onProgress: (p) => seen.push(p),
		});
		expect(seen.length).toBeGreaterThan(0);
		for (const p of seen) expect(p.folder.length).toBeLessThanOrEqual(300);
	});
});

describe("walkTree: a folder name never makes the progress line too big (review round 1, I-1)", () => {
	const reportsFor = async (name: string) => {
		const t2 = dir({ [name]: dir({ f: file(10), g: file(10), h: file(10) }) });
		const fs = fakeFs("/srv", t2);
		let t = 0;
		const seen: DiskScanProgress[] = [];
		await walk("/srv", t2, {
			now: () => t,
			lstat: async (p) => {
				t += 1000;
				return fs.lstat(p as string);
			},
			readdir: fs.readdir,
			progressEveryMs: 500,
			onProgress: (p) => seen.push(p),
		});
		return seen;
	};
	const wire = (p: DiskScanProgress) =>
		Buffer.byteLength(`P ${JSON.stringify(p)}\n`);

	test("255 control characters: replaced, and the line stays well under the 1024 byte limit", async () => {
		const seen = await reportsFor("\x01".repeat(255));
		expect(seen.length).toBeGreaterThan(0);
		for (const p of seen) {
			expect(wire(p)).toBeLessThan(800);
			expect(
				[...p.folder].some((c) => isControlChar(c.codePointAt(0) ?? 0)),
			).toBe(false);
		}
	});

	test("long multi-byte names are cut by their encoded size, not by their length", async () => {
		const seen = await reportsFor("\u{1F4C1}".repeat(250));
		expect(seen.length).toBeGreaterThan(0);
		for (const p of seen) {
			expect(wire(p)).toBeLessThan(800);
			expect(p.folder.length).toBeGreaterThan(0);
			// no half of a surrogate pair is left at the cut
			expect(Buffer.from(p.folder, "utf8").toString("utf8")).toBe(p.folder);
		}
	});

	test("quotes and backslashes (two bytes each once encoded) are counted too", async () => {
		const seen = await reportsFor('"\\'.repeat(200));
		for (const p of seen) expect(wire(p)).toBeLessThan(800);
	});
});
