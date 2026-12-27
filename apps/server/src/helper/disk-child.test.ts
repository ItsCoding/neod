import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DataDiskMarker } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type DiskChildDeps,
	type DiskChildRequest,
	deviceNumber,
	mountStateAt,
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
		ownerGid: null,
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
			marker: { diskId: OTHER.diskId, slot: "disk3" },
			neodTaken: false,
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

	it("gives the top folder of an erased disk to the owner's group, so that only neod's things cannot be removed", async () => {
		mkdirSync(join(disk, "lost+found"));
		expect(await prepare({ ownerGid: GID })).toEqual({ ok: true });
		expect(owners).toContain(`/ ${UID}:${GID} 1775`);
	});

	it("leaves a disk alone that is not empty when it was said to be erased", async () => {
		writeFileSync(join(disk, "mine.txt"), "keep");
		expect(await prepare({ ownerGid: GID })).toEqual({
			ok: false,
			refusal: "not-empty",
		});
		expect(existsSync(join(disk, ".neod-disk"))).toBe(false);
		expect(existsSync(join(disk, "neod"))).toBe(false);
		expect(owners).toEqual([]);
	});

	it.each([
		["a file", () => writeFileSync(join(disk, "neod"), "mine")],
		["a link", () => symlinkSync(outside, join(disk, "neod"))],
	])("refuses when neod is %s, and writes nothing", async (_, make) => {
		make();
		expect(await prepare()).toEqual({ ok: false, refusal: "neod-taken" });
		expect(existsSync(join(disk, ".neod-disk"))).toBe(false);
		expect(existsSync(join(outside, "apps"))).toBe(false);
		expect(owners).toEqual([]);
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
				ownerGid: null,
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
				ownerGid: null,
			},
			{ ...deps(), rootUid: UID + 1 },
		);
		expect(out).toEqual({ ok: false, refusal: "marker-link" });
		expect(readFileSync(join(disk, ".neod-disk"), "utf8")).toBe(before);
	});

	it("gives the top folder through no link", async () => {
		const link = join(outside, "link");
		symlinkSync(disk, link);
		await expect(
			run({
				action: "prepare",
				root: link,
				device: "8:17",
				marker: MARKER,
				takeOver: false,
				ownerGid: GID,
			}),
		).rejects.toMatchObject({ code: "ENOTDIR" });
		expect(owners.some((o) => o.includes("1775"))).toBe(false);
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

describe("folders for apps and Drop", () => {
	const folder = (which: "apps" | "drop") =>
		run({
			action: "folder",
			root: disk,
			device: "8:17",
			folder: which,
			uid: UID,
			gid: GID,
		});

	it("makes apps for the stacks group and drop for neod alone", async () => {
		await prepare();
		owners = [];
		expect(await folder("apps")).toEqual({ ok: true });
		expect(await folder("drop")).toEqual({ ok: true });
		expect(owners).toEqual([
			`/neod/apps ${UID}:${GID} 2775`,
			`/neod/drop ${UID}:${GID} 700`,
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
			slots: [{ mounted: false, markerDiskId: null, totalBytes: null }],
		});
	});
});
