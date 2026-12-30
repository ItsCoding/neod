import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DataDiskMarker } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type DiskChildDeps,
	DiskChildRequest,
	deviceNumber,
	mountStateAt,
	openFolder,
	realDiskChildDeps,
	runDiskChild,
} from "./disk-child.js";

// What runs inside a data disk. The disk is a temporary folder; its "root" is the user who runs the test.

const UID = process.getuid?.() ?? 1000;
const GID = process.getgid?.() ?? 1000;

const MARKER: DataDiskMarker = {
	format: "neod-disk",
	v: 1,
	diskId: "a".repeat(32),
	slot: "disk1",
	fsUuid: "0f0e0d0c-1111-2222-3333-444455556666",
	createdAt: 1_800_000_000_000,
};
const OTHER = { ...MARKER, diskId: "b".repeat(32), slot: "disk3" };

let base = "";
let disk = "";
let outside = "";
let owners: string[];
let mounted: boolean;
/** The device the host's table shows at the folder, and the one the child's own path leads to. */
let hostDevice: string;
let ownDevice: string;
let mounts: string[][];

const deps = (): DiskChildDeps => ({
	rootUid: UID,
	setOwner: async (handle, path, uid, gid, mode) => {
		owners.push(
			`${path.slice(disk.length) || "/"} ${uid}:${gid} ${mode.toString(8)}`,
		);
		await handle.chmod(mode);
	},
	mount: async (args) => {
		mounts.push(args);
		// The "disk" appears where the child asked for it.
		const target = args.at(-1) as string;
		rmSync(target, { recursive: true });
		symlinkSync(disk, target);
	},
	umount: async (target) => {
		mounts.push(["umount", readlinkSync(target)]);
		rmSync(target);
		mkdirSync(target);
	},
	space: async () => ({ total: 1000, free: 400 }),
	mountState: async () => ({
		mounted,
		readOnly: false,
		stale: false,
		device: hostDevice,
	}),
	statDevice: async () => ownDevice,
	tmp: base,
});

const run = (request: DiskChildRequest) => runDiskChild(request, deps());

beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-disk-"));
	disk = join(base, "disk");
	outside = join(base, "outside");
	mkdirSync(disk);
	mkdirSync(outside);
	owners = [];
	mounts = [];
	mounted = true;
	hostDevice = "8:17";
	ownDevice = "8:17";
});
afterEach(() => {
	rmSync(base, { recursive: true, force: true });
});

const marker = (value: unknown) =>
	writeFileSync(join(disk, ".neod-disk"), JSON.stringify(value), {
		mode: 0o644,
	});

const prepare = (
	over: Partial<Extract<DiskChildRequest, { action: "prepare" }>> = {},
) =>
	run({
		action: "prepare",
		root: disk,
		device: "8:17",
		marker: MARKER,
		takeOver: false,
		...over,
	});

describe("looking at a disk", () => {
	it("mounts read only, without the journal, and lets go again", async () => {
		writeFileSync(join(disk, "b.txt"), "x");
		mkdirSync(join(disk, "Photos"));
		mkdirSync(join(disk, "lost+found"));
		const out = await run({
			action: "peek",
			device: "/dev/sdb1",
			fsType: "ext4",
		});
		expect(out).toEqual({
			ok: true,
			entries: ["Photos", "b.txt"],
			more: 0,
			empty: false,
			marker: null,
			neodTaken: false,
			neod: null,
			totalBytes: 1000,
			freeBytes: 400,
		});
		expect(mounts[0]?.slice(0, -1)).toEqual([
			"-t",
			"ext4",
			"-o",
			// Through a read only loop device: the kernel finishes deleting open files even on a read only mount.
			"ro,loop,nosuid,nodev,noexec,noload,errors=remount-ro",
			"--",
			"/dev/sdb1",
		]);
		expect(mounts[1]?.[0]).toBe("umount");
		expect(owners).toEqual([]);
	});

	it("uses norecovery for xfs", async () => {
		await run({ action: "peek", device: "/dev/sdb1", fsType: "xfs" });
		expect(mounts[0]?.[3]).toBe(
			"ro,loop,nosuid,nodev,noexec,norecovery,nouuid",
		);
	});

	it.each([
		["ext4", "nosuid,nodev,noexec,errors=remount-ro"],
		["xfs", "nosuid,nodev,noexec,nouuid"],
	] as const)(
		"mounts a %s disk once where nobody sees it, and reads and changes no file itself",
		async (fsType, options) => {
			expect(
				await run({ action: "replay", device: "/dev/sdb1", fsType }),
			).toEqual({ ok: true });
			expect(mounts[0]?.slice(0, -1)).toEqual([
				"-t",
				fsType,
				"-o",
				options,
				"--",
				"/dev/sdb1",
			]);
			expect(mounts[1]?.[0]).toBe("umount");
			expect(owners).toEqual([]);
		},
	);

	it("shows at most twenty names, cleaned, and counts the rest", async () => {
		for (let i = 0; i < 25; i += 1)
			writeFileSync(join(disk, `f${String(i).padStart(2, "0")}`), "");
		writeFileSync(join(disk, "a\nb"), "");
		const out = await run({
			action: "peek",
			device: "/dev/sdb1",
			fsType: "ext4",
		});
		if (!out.ok || !("entries" in out)) throw new Error("no answer");
		expect(out.entries).toHaveLength(20);
		expect(out.entries[0]).toBe("a b");
		expect(out.more).toBe(6);
	});

	it("counts a disk with only lost+found and neod's own things as empty", async () => {
		mkdirSync(join(disk, "lost+found"));
		mkdirSync(join(disk, "neod"));
		marker(OTHER);
		const out = await run({
			action: "peek",
			device: "/dev/sdb1",
			fsType: "ext4",
		});
		expect(out).toMatchObject({
			entries: [],
			empty: true,
			marker: { diskId: OTHER.diskId, slot: "disk3", fsUuid: OTHER.fsUuid },
			neodTaken: false,
			neod: null,
		});
	});

	describe("what neod kept on it", () => {
		const kept = async () => {
			const out = await run({
				action: "peek",
				device: "/dev/sdb1",
				fsType: "ext4",
			});
			if (!out.ok || !("entries" in out)) throw new Error("no answer");
			return out;
		};
		const folder = (path: string) =>
			mkdirSync(join(disk, "neod", path), { recursive: true });

		it("is told by kind, with no name of a file or an app, also without the marker", async () => {
			folder("apps/secret-shop/data.1");
			folder("machines");
			writeFileSync(join(disk, "neod/machines/secret-vm.qcow2"), "x");
			folder("docker/containerd");
			folder("drop");
			writeFileSync(join(disk, "neod/drop/secret"), "x");
			writeFileSync(join(disk, "neod/secret-note"), "x");
			const out = await kept();
			expect(out).toMatchObject({
				entries: [],
				empty: true,
				marker: null,
				neod: ["apps", "machines", "docker", "drop", "other"],
			});
			expect(JSON.stringify(out)).not.toContain("secret");
		});

		it("leaves out the folders with nothing in them, and says that neod's own is there", async () => {
			folder("apps");
			folder("drop");
			expect((await kept()).neod).toEqual([]);
			folder("machines/x");
			expect((await kept()).neod).toEqual(["machines"]);
		});

		it("follows no link, and counts one as something", async () => {
			writeFileSync(join(outside, "x"), "x");
			folder("");
			symlinkSync(outside, join(disk, "neod/apps"));
			expect((await kept()).neod).toEqual(["apps"]);
			rmSync(join(disk, "neod"), { recursive: true });
			mkdirSync(join(outside, "apps/shop"), { recursive: true });
			symlinkSync(outside, join(disk, "neod"));
			expect(await kept()).toMatchObject({ neodTaken: true, neod: null });
		});

		it("counts a folder that cannot be read as one with something in it", async () => {
			folder("drop");
			chmodSync(join(disk, "neod/drop"), 0);
			expect((await kept()).neod).toEqual(UID === 0 ? [] : ["drop"]);
			chmodSync(join(disk, "neod/drop"), 0o700);
		});

		it("does not go on for ever in a folder with very many names", async () => {
			for (let i = 0; i < 150; i += 1) folder(`empty-${i}`);
			// more names than it looks at: what it did not see may hold something
			expect((await kept()).neod).toEqual(["other"]);
		});
	});

	it("says when something else is called neod, or the marker is a link", async () => {
		writeFileSync(join(disk, "neod"), "mine");
		expect(
			await run({ action: "peek", device: "/dev/sdb1", fsType: "ext4" }),
		).toMatchObject({ neodTaken: true });
		rmSync(join(disk, "neod"));
		symlinkSync(join(outside, "x"), join(disk, ".neod-disk"));
		expect(
			await run({ action: "peek", device: "/dev/sdb1", fsType: "ext4" }),
		).toMatchObject({ neodTaken: true, marker: null });
	});
});

describe("preparing a disk", () => {
	it("writes the marker and neod's folder and changes no owner of a kept disk", async () => {
		writeFileSync(join(disk, "mine.txt"), "keep");
		chmodSync(disk, 0o700);
		expect(await prepare()).toEqual({ ok: true });
		expect(JSON.parse(readFileSync(join(disk, ".neod-disk"), "utf8"))).toEqual(
			MARKER,
		);
		expect(lstatSync(join(disk, ".neod-disk")).mode & 0o777).toBe(0o644);
		expect(lstatSync(join(disk, "neod")).isDirectory()).toBe(true);
		expect(lstatSync(disk).mode & 0o7777).toBe(0o700);
		expect(owners).toEqual([`/neod ${UID}:${UID} 755`]);
	});

	it("refuses when neod is somebody's folder", async () => {
		mkdirSync(join(disk, "neod"));
		const out = await runDiskChild(
			{
				action: "prepare",
				root: disk,
				device: "8:17",
				marker: MARKER,
				takeOver: false,
			},
			{ ...deps(), rootUid: UID + 1 },
		);
		expect(out).toEqual({ ok: false, refusal: "neod-taken" });
	});

	it("never reads or replaces a marker that is not root's file", async () => {
		marker(MARKER);
		const before = readFileSync(join(disk, ".neod-disk"), "utf8");
		const out = await runDiskChild(
			{
				action: "prepare",
				root: disk,
				device: "8:17",
				marker: MARKER,
				takeOver: true,
			},
			{ ...deps(), rootUid: UID + 1 },
		);
		expect(out).toEqual({ ok: false, refusal: "marker-link" });
		expect(readFileSync(join(disk, ".neod-disk"), "utf8")).toBe(before);
	});

	it("opens no folder through a link", async () => {
		const link = join(outside, "link");
		symlinkSync(disk, link);
		await expect(openFolder(link)).rejects.toMatchObject({ code: "ENOTDIR" });
		await (await openFolder(disk)).close();
	});

	it("refuses the marker of another disk unless it is taken over", async () => {
		marker(OTHER);
		expect(await prepare()).toEqual({ ok: false, refusal: "marker-foreign" });
		expect(existsSync(join(disk, "neod"))).toBe(false);
		expect(await prepare({ takeOver: true })).toEqual({ ok: true });
		expect(JSON.parse(readFileSync(join(disk, ".neod-disk"), "utf8"))).toEqual(
			MARKER,
		);
	});

	it("uses a disk again that carries its own marker", async () => {
		marker({ ...MARKER, slot: "disk2" });
		mkdirSync(join(disk, "neod"));
		expect(await prepare()).toEqual({ ok: true });
		expect(
			JSON.parse(readFileSync(join(disk, ".neod-disk"), "utf8")).slot,
		).toBe("disk1");
	});

	it("never writes through a link where the marker goes", async () => {
		symlinkSync(join(outside, "victim"), join(disk, ".neod-disk"));
		expect(await prepare({ takeOver: true })).toEqual({
			ok: false,
			refusal: "marker-link",
		});
		expect(existsSync(join(outside, "victim"))).toBe(false);
	});

	it.each([
		["the host shows another device there", "8:33", "8:17"],
		["the child's own path leads elsewhere", "8:17", "259:1"],
	])("writes nothing when %s", async (_, host, own) => {
		hostDevice = host;
		ownDevice = own;
		expect(await prepare()).toEqual({ ok: false, refusal: "not-mounted" });
		expect(existsSync(join(disk, ".neod-disk"))).toBe(false);
		expect(owners).toEqual([]);
	});

	it("writes nothing when nothing is mounted there", async () => {
		mounted = false;
		expect(await prepare()).toEqual({ ok: false, refusal: "not-mounted" });
		expect(existsSync(join(disk, ".neod-disk"))).toBe(false);
	});
});

describe("folders for apps, Drop and machines", () => {
	const folder = (which: "apps" | "drop" | "machines") =>
		run({
			action: "folder",
			root: disk,
			device: "8:17",
			folder: which,
			uid: UID,
			gid: GID,
		});

	it("makes apps for the stacks group, drop for neod alone and machines like a pool's folder", async () => {
		await prepare();
		owners = [];
		expect(await folder("apps")).toEqual({ ok: true });
		expect(await folder("drop")).toEqual({ ok: true });
		expect(await folder("machines")).toEqual({ ok: true });
		expect(owners).toEqual([
			`/neod/apps ${UID}:${GID} 750`,
			`/neod/drop ${UID}:${GID} 700`,
			`/neod/machines ${UID}:${GID} 711`,
		]);
	});

	it("refuses a link or a file in its place", async () => {
		await prepare();
		owners = [];
		symlinkSync(outside, join(disk, "neod", "apps"));
		expect(await folder("apps")).toEqual({ ok: false, refusal: "link" });
		writeFileSync(join(disk, "neod", "drop"), "x");
		expect(await folder("drop")).toEqual({ ok: false, refusal: "link" });
		expect(owners).toEqual([]);
	});

	it("refuses when neod is gone, is a link, or nothing is mounted", async () => {
		expect(await folder("apps")).toEqual({
			ok: false,
			refusal: "neod-taken",
		});
		symlinkSync(outside, join(disk, "neod"));
		expect(await folder("apps")).toEqual({
			ok: false,
			refusal: "neod-taken",
		});
		mounted = false;
		expect(await folder("apps")).toEqual({
			ok: false,
			refusal: "not-mounted",
		});
		expect(existsSync(join(outside, "apps"))).toBe(false);
	});
});

describe("the folder of one app's data", () => {
	const DATA = "vol-pgdata-0a1b2c3d.1";
	const appData = (over: { stack?: string; data?: string } = {}) =>
		run({
			action: "folder",
			root: disk,
			device: "8:17",
			folder: "apps",
			uid: UID,
			gid: GID,
			app: { stack: "demo", data: DATA, ...over },
		});
	const at = (...parts: string[]) => join(disk, "neod", "apps", ...parts);

	it("is new, root's own, and lies in a folder nobody else can look into", async () => {
		await prepare();
		owners = [];
		expect(await appData()).toEqual({ ok: true });
		expect(owners).toEqual([
			`/neod/apps ${UID}:${GID} 750`,
			`/neod/apps/demo ${UID}:${GID} 710`,
			`/neod/apps/demo/${DATA} ${UID}:${UID} 755`,
		]);
		expect(statSync(at("demo")).mode & 0o7777).toBe(0o710);
	});

	it("is never one that is there already", async () => {
		await prepare();
		await appData();
		writeFileSync(at("demo", DATA, "kept"), "x");
		expect(await appData()).toEqual({ ok: false, refusal: "there" });
		expect(existsSync(at("demo", DATA, "kept"))).toBe(true);
		expect(await appData({ data: "vol-pgdata-0a1b2c3d.2" })).toEqual({
			ok: true,
		});
	});

	it("does not go through a link, at the app's folder or at its data", async () => {
		await prepare();
		await run({
			action: "folder",
			root: disk,
			device: "8:17",
			folder: "apps",
			uid: UID,
			gid: GID,
		});
		symlinkSync(outside, at("demo"));
		expect(await appData()).toEqual({ ok: false, refusal: "link" });
		rmSync(at("demo"));
		mkdirSync(at("demo"));
		symlinkSync(outside, at("demo", DATA));
		expect(await appData()).toEqual({ ok: false, refusal: "there" });
		expect(readdirSync(outside)).toEqual([]);
	});

	it.each([
		{ stack: ".." },
		{ stack: "a/b" },
		{ stack: "Demo" },
		{ data: ".." },
		{ data: "vol-x-0a1b2c3d.1/../../y" },
		{ data: "vol-pgdata-0a1b2c3d" },
	])("a name that is not one of neod's own is no request: %o", (over) => {
		expect(
			DiskChildRequest.safeParse({
				action: "folder",
				root: disk,
				device: "8:17",
				folder: "apps",
				uid: UID,
				gid: GID,
				app: { stack: "demo", data: DATA, ...over },
			}).success,
		).toBe(false);
	});
});

describe("the mount table", () => {
	it("packs a device number as the host writes it", () => {
		expect(deviceNumber(0x811n)).toBe("8:17");
		// minor 256 and more lives in the higher bits
		expect(deviceNumber((259n << 8n) | (1n << 20n) | 1n)).toBe("259:257");
	});

	const line = (options: string, superOptions: string) =>
		`36 1 8:17 / /srv/disks/disk1 ${options} shared:1 - ext4 /dev/sdb1 ${superOptions}`;

	it("takes read only from the mount or from the file system", () => {
		const at = (text: string) => mountStateAt(text, "/srv/disks/disk1");
		expect(at(line("rw,noatime", "rw"))).toEqual({
			mounted: true,
			readOnly: false,
			device: "8:17",
		});
		expect(at(line("rw,noatime", "ro,errors=remount-ro")).readOnly).toBe(true);
		expect(at(line("ro", "rw")).readOnly).toBe(true);
		expect(at("")).toEqual({
			mounted: false,
			readOnly: false,
			device: null,
		});
		expect(mountStateAt(line("rw", "rw"), "/srv/disks/disk2").mounted).toBe(
			false,
		);
	});
});

describe("the host's mount table", () => {
	it("is the one read, not the unit's own, where writable paths are mounts and the rest is read only", async () => {
		const read: string[] = [];
		const real = realDiskChildDeps(async (path) => {
			read.push(path);
			return "36 1 8:17 / /srv/disks/disk1 rw - ext4 /dev/sdb1 rw";
		});
		expect(await real.mountState("/srv/disks/disk1")).toMatchObject({
			mounted: true,
			readOnly: false,
			device: "8:17",
		});
		expect(read).toEqual(["/proc/1/mountinfo"]);
	});
});

describe("status", () => {
	it("says per slot what is mounted and which disk the marker names", async () => {
		marker(MARKER);
		expect(
			await run({ action: "status", slots: [{ slot: "disk1", path: disk }] }),
		).toEqual({
			ok: true,
			slots: [
				{
					slot: "disk1",
					mounted: true,
					stale: false,
					readOnly: false,
					markerDiskId: MARKER.diskId,
					markerFor: { slot: MARKER.slot, fsUuid: MARKER.fsUuid },
					totalBytes: 1000,
					freeBytes: 400,
				},
			],
		});
	});

	it("reads nothing under a slot with nothing mounted", async () => {
		marker(MARKER);
		mounted = false;
		expect(
			await run({ action: "status", slots: [{ slot: "disk1", path: disk }] }),
		).toMatchObject({
			slots: [
				{
					mounted: false,
					markerDiskId: null,
					markerFor: null,
					totalBytes: null,
				},
			],
		});
	});
});
