import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	parseDataUnit,
	readDataDiskUuids,
	volumeDropInName,
} from "./data-disk-units.js";
import { DATA_DISK_BINS } from "./data-disks.js";
import {
	blank,
	DISK_ID,
	encryptedSystem,
	LUKS,
	type N,
	photos,
	refused,
	rig,
	root,
	SDB,
	system,
	U_NEW,
	U_PHOTOS,
	unitDir,
} from "./data-disks-world.js";

// Encrypted data disks, on the host of data-disks-world.ts with its root on neod's own encrypted volume.

const THEIRS = "77777777-1111-2222-3333-444455556666";
const MOUNT = "srv-disks-disk1.mount";
const OPEN = "neo-data-disk-open@disk1.service";

type Rig = ReturnType<typeof rig>;
const encrypted = () => rig(encryptedSystem(), photos(), blank());
const erase = (r: Rig, over: object = {}) =>
	r.drive("datadisk.erase", SDB, {
		slot: "disk1",
		holdsFiles: true,
		label: "",
		...over,
	}) as Promise<{ uuid: string; partition: string; encrypted: boolean }>;
/** The disk erased and connected, as the job does it. */
async function connected() {
	const r = encrypted();
	const made = await erase(r);
	await r.attach({ uuid: made.uuid });
	const volume = r.world.uuidOf("/dev/sdb1") as string;
	r.world.order.length = 0;
	r.world.cmds.length = 0;
	return { ...r, volume };
}
/** The steps that change something, in their order. */
const steps = (r: Rig) =>
	r.world.order.filter((o) =>
		/^(wipefs \/|sfdisk|mkfs|keys|cryptsetup|umount|closed|systemctl (en|dis|start|stop))/.test(
			o,
		),
	);
const slot = async (r: Rig) =>
	((await r.call("datadisk.status", {})) as { slots: N[] }).slots[0];
const unitText = (name: string) => readFileSync(join(unitDir, name), "utf8");

describe("a restart of the server", () => {
	it("opens and connects the disk, and leaves one that was stopped closed until it is used again", async () => {
		const r = await connected();
		await r.world.restart();
		expect(await slot(r)).toMatchObject({ mounted: true, locked: false });
		await r.call("datadisk.stop", { slot: "disk1" });
		await r.world.restart();
		expect(r.world.mapper("neo-disk1")).toBeUndefined();
		expect(await slot(r)).toMatchObject({ mounted: false, comesBack: false });
		await r.call("datadisk.start", { slot: "disk1" });
		await r.world.restart();
		expect(await slot(r)).toMatchObject({ mounted: true, comesBack: true });
	});
});

describe("erasing on an encrypted system", () => {
	it("makes both keys, then the partition, the volume on it and the file system in that", async () => {
		const r = encrypted();
		expect(await erase(r)).toMatchObject({
			partition: "/dev/sdb1",
			uuid: U_NEW,
			encrypted: true,
		});
		expect(steps(r)).toEqual([
			"keys make",
			"wipefs /dev/sdb1",
			"wipefs /dev/sdb",
			"sfdisk /dev/sdb",
			"cryptsetup luksFormat",
			"keys recovery",
			"cryptsetup open",
			"mkfs.ext4 /dev/dm-1",
			"cryptsetup close",
		]);
		expect(r.world.uuidOf("/dev/sdb1")).toBe(r.world.keys.get("disk1"));
		expect(r.world.mapper("neo-disk1")).toBeUndefined();
	});

	it("asks no memory for the key of the system, which is random, and names it by its path", async () => {
		const r = encrypted();
		await erase(r);
		const format = r.world.cmds.find((c) => c.args[0] === "luksFormat");
		expect(format?.args).toEqual([
			"luksFormat",
			"--batch-mode",
			"--type",
			"luks2",
			"--uuid",
			r.world.keys.get("disk1"),
			"--key-slot",
			"0",
			"--key-file",
			"/etc/neo/disk-keys/disk1.key",
			"--pbkdf",
			"pbkdf2",
			"--pbkdf-force-iterations",
			"1000",
			"--",
			"/dev/sdb1",
		]);
	});

	it("gives no key to a unit: none has input but the one that writes the table", async () => {
		const r = await connected();
		await r.call("datadisk.stop", { slot: "disk1" });
		await r.call("datadisk.start", { slot: "disk1" });
		const fresh = encrypted();
		await erase(fresh);
		for (const c of [...r.world.cmds, ...fresh.world.cmds]) {
			if (c.file === DATA_DISK_BINS.sfdisk) continue;
			expect(
				c.props.filter((p) =>
					/^(StandardInput|Environment|SetCredential)/.test(p),
				),
				c.file,
			).toEqual([]);
		}
	});

	it("stays plain on a system that is not encrypted, also one with the older state lock", async () => {
		const r = rig(system(), photos(), blank());
		expect(await erase(r)).toMatchObject({ encrypted: false });
		expect(r.world.keyCalls).toEqual([]);
		expect(steps(r).filter((s) => s.startsWith("cryptsetup"))).toEqual([]);
		// the state lock has a volume of its own name; the root is a plain partition
		const lock = rig(system(), photos(), blank());
		lock.world.openVolume(
			Object.assign(lock.world.lsblk[2] as N, { fstype: LUKS, uuid: THEIRS }),
			"neo-state",
		);
		expect(await erase(lock)).toMatchObject({ encrypted: false });
	});

	it("a look says beforehand whether an erased disk will be encrypted, or that nobody can tell", async () => {
		const look = (r: ReturnType<typeof rig>) =>
			r.drive("datadisk.peek", SDB, { partition: null });
		const r = encrypted();
		expect(await look(r)).toMatchObject({ encrypts: true });
		r.world.noDm = true;
		expect(await look(r)).toMatchObject({ encrypts: null });
		expect(await look(rig(system(), photos(), blank()))).toMatchObject({
			encrypts: false,
		});
	});

	it("erases nothing when it cannot be told whether the system is encrypted", async () => {
		const r = encrypted();
		r.world.noDm = true;
		await refused(erase(r), "UNAVAILABLE", /cannot tell/);
		expect(r.world.wrote).toEqual([]);
		const table = encrypted();
		table.world.text = (
			(text) => (path: string) =>
				path === "/proc/1/mountinfo" ? "" : text(path)
		)(table.world.text);
		await refused(erase(table), "UNAVAILABLE");
		expect(table.world.wrote).toEqual([]);
	});

	it("erases nothing when the keys cannot be written", async () => {
		const r = encrypted();
		r.world.keyFails.add("make");
		await refused(erase(r), "UNAVAILABLE", /prepare the encryption/);
		expect(r.world.wrote).toEqual([]);
	});

	it.each([
		[
			"cryptsetup luksFormat",
			(r: Rig) => r.world.exit.set("cryptsetup luksFormat", 1),
		],
		["the recovery key", (r: Rig) => r.world.keyFails.add("recovery")],
		["cryptsetup open", (r: Rig) => r.world.exit.set("cryptsetup open", 1)],
		["mkfs", (r: Rig) => r.world.exit.set(DATA_DISK_BINS.mkfs, 1)],
	])(
		"takes the keys away and closes the volume when %s fails",
		async (_what, fail) => {
			const r = encrypted();
			fail(r);
			await refused(erase(r), "UNAVAILABLE", /could not be erased/);
			expect(r.world.keys.size).toBe(0);
			expect(r.world.mapper("neo-disk1")).toBeUndefined();
		},
	);

	it("looks at the drive again before luksFormat and before mkfs", async () => {
		for (const [before, never] of [
			[DATA_DISK_BINS.sfdisk, "cryptsetup luksFormat"],
			[DATA_DISK_BINS.cryptsetup, "mkfs.ext4 /dev/dm-1"],
		] as const) {
			// another medium
			const medium = encrypted();
			medium.world.onRun = (file) => {
				if (file === before) medium.world.diskseq = "8";
			};
			await refused(erase(medium), "CONFLICT");
			expect(steps(medium), never).not.toContain(never);
			// something of the host sits on the new partition
			const taken = encrypted();
			taken.world.onRun = (file) => {
				if (file === before) taken.world.holders.set("sdb1", ["dm-77"]);
			};
			await refused(erase(taken), "CONFLICT");
			expect(steps(taken), never).not.toContain(never);
			expect(taken.world.keys.size).toBe(0);
		}
	});

	it("refuses a volume of that name on another device, and does not close it", async () => {
		const r = encrypted();
		r.world.openVolume(
			Object.assign(r.world.lsblk[2] as N, { fstype: LUKS, uuid: THEIRS }),
			"neo-disk1",
		);
		await refused(erase(r), "CONFLICT", /neo-disk1/);
		expect(r.world.wrote).toEqual([]);
		expect(r.world.mapper("neo-disk1")).toBeDefined();
		expect(steps(r)).toEqual([]);
	});

	it("carries on after a cut that left the volume open, whatever place it was for", async () => {
		for (const name of ["neo-disk1", "neo-disk4"]) {
			const r = encrypted();
			const part = (r.world.lsblk[1] as { children: N[] }).children[0] as N;
			Object.assign(part, { fstype: LUKS, uuid: THEIRS });
			r.world.openVolume(part, name);
			// as the owner does it: the drive is looked at first
			await r.drive("datadisk.peek", SDB, { partition: null });
			expect(r.world.mapper(name)).toBeUndefined();
			r.world.openVolume(part, name);
			expect(await erase(r)).toMatchObject({ encrypted: true });
			expect(steps(r).filter((s) => s.startsWith("cryptsetup"))[1]).toBe(
				"cryptsetup close",
			);
		}
	});

	it("closes what is left open when the helper starts, but not the disk of a unit or one in use", async () => {
		const r = await connected();
		const stray = Object.assign(r.world.lsblk[2] as N, {
			fstype: LUKS,
			uuid: THEIRS,
		});
		r.world.openVolume(stray, "neo-disk4");
		r.world.left = ["disk3"];
		await r.atStart();
		expect(r.world.mapper("neo-disk4")).toBeUndefined();
		expect(r.world.mapper("neo-disk1")).toBeDefined();
		expect(r.world.keyCalls.at(-1)).toEqual({ action: "clear", slot: null });
		expect(await slot(r)).toMatchObject({ mounted: true });

		const busy = encrypted();
		const part = (busy.world.lsblk[1] as { children: N[] }).children[0] as N;
		Object.assign(part, { fstype: LUKS, uuid: THEIRS });
		busy.world.openVolume(part, "neo-disk2");
		(busy.world.mapper("neo-disk2") as N).mountpoints = ["/mnt/x"];
		await busy.atStart();
		expect(busy.world.mapper("neo-disk2")).toBeDefined();
		expect(busy.world.keyCalls).toEqual([]);
	});

	it("puts the keys of the disk that had the place back when it is refused or fails", async () => {
		for (const fail of [
			(r: Rig) => r.world.exit.set(DATA_DISK_BINS.mkfs, 1),
			(r: Rig) => r.world.holders.set("sdb1", ["dm-77"]),
		]) {
			const r = encrypted();
			r.world.keys.set("disk1", THEIRS);
			fail(r);
			await expect(erase(r)).rejects.toThrow();
			expect(r.world.keys.get("disk1")).toBe(THEIRS);
		}
	});

	it("does not close a volume a machine or the owner opened under another name", async () => {
		const r = encrypted();
		const part = (r.world.lsblk[1] as { children: N[] }).children[0] as N;
		Object.assign(part, { fstype: LUKS, uuid: THEIRS });
		r.world.openVolume(part, "mine");
		await refused(erase(r), "CONFLICT", /encrypted volume of it is open/);
		expect(r.world.mapper("mine")).toBeDefined();
	});
});

describe("connecting an encrypted disk", () => {
	it("looks into the open volume, closes it, and lets the units open it", async () => {
		const r = encrypted();
		const made = await erase(r);
		r.world.order.length = 0;
		expect(await r.attach({ uuid: made.uuid })).toEqual({
			fsType: "ext4",
			removable: false,
			encrypted: true,
		});
		expect(steps(r)).toEqual([
			"keys fetch",
			"cryptsetup open",
			"cryptsetup close",
			"systemctl enable",
		]);
		const peek = r.world.childCalls.find((c) => c.action === "peek");
		expect(peek?.device).toBe("/dev/dm-2");
		// the marker is for the file system, and is written only to the volume
		expect(r.world.childCalls.at(-1)).toMatchObject({
			action: "prepare",
			device: "254:3",
			marker: { fsUuid: made.uuid, diskId: DISK_ID },
		});
		expect(r.world.mapper("neo-disk1")?.mountpoints).toEqual([
			join(root, "disk1"),
		]);
	});

	it("writes a unit that opens it before the mount, and wants nothing of the start of the host", async () => {
		const { volume } = await connected();
		const id = volume.replaceAll("-", "\\x2d");
		expect(unitText(OPEN)).toBe(`# written by neo-helper
# neod data disk (change it in Disk > Drives)
[Unit]
Description=neod opens the encrypted data disk disk1
DefaultDependencies=no
IgnoreOnIsolate=yes
BindsTo=dev-disk-by\\x2duuid-${id}.device
After=dev-disk-by\\x2duuid-${id}.device
RequiresMountsFor=/etc/neo/disk-keys
Conflicts=umount.target
Before=umount.target
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/cryptsetup open --batch-mode --type luks2 --allow-discards --key-slot 0 --key-file /etc/neo/disk-keys/disk1.key -- /dev/disk/by-uuid/${volume} neo-disk1
ExecStop=/usr/sbin/cryptsetup close -- neo-disk1
TimeoutStartSec=30
TimeoutStopSec=10
`);
		const mount = unitText(MOUNT);
		expect(mount).toContain(`Requires=${OPEN}\nAfter=${OPEN}\n`);
		expect(mount).toContain("What=/dev/mapper/neo-disk1\n");
		expect(mount).toContain("WantedBy=local-fs.target\n");
		expect(parseDataUnit(mount)).toEqual({
			uuid: U_NEW,
			volume,
			fsType: "ext4",
			removable: false,
		});
		for (const text of [mount, unitText(OPEN)])
			expect(text).not.toMatch(/RequiredBy|local-fs-pre/);
		expect(unitText(volumeDropInName("disk1"))).toContain(
			`Requires=${OPEN}\nAfter=${OPEN}\nJobRunningTimeoutSec=10s\n`,
		);
		expect(
			unitText(`dev-disk-by\\x2duuid-${id}.device.d/50-neo-timeout.conf`),
		).toContain("JobRunningTimeoutSec=10s");
	});

	it("does not take a volume this system has no key for", async () => {
		const r = rig(
			encryptedSystem(),
			photos({}, { fstype: LUKS, uuid: THEIRS }),
			blank(),
		);
		r.world.keys.set("disk1", U_PHOTOS);
		await refused(r.attach({ uuid: THEIRS }), "CONFLICT", /no key for it/);
		await refused(
			r.attach({ uuid: THEIRS, slot: "disk2" }),
			"CONFLICT",
			/use-again/,
		);
		expect(steps(r).filter((s) => s !== "keys fetch")).toEqual([]);
		expect(
			await r.drive("datadisk.peek", SDB, { partition: "/dev/sdb1" }),
		).toMatchObject({ cannotKeep: "type" });
	});

	it("finds the key by the disk, not by the place, and says that it has it", async () => {
		const r = encrypted();
		const made = await erase(r);
		const volume = r.world.uuidOf("/dev/sdb1") as string;
		// set up at disk1 once and forgotten; then that place went to another disk
		r.world.oldKeys.add(volume);
		r.world.keys.set("disk1", THEIRS);
		expect(
			await r.drive("datadisk.peek", SDB, { partition: null }),
		).toMatchObject({ cannotKeep: "key-here" });
		// refused behind the move: the other disk's keys come back
		await refused(r.attach({ uuid: U_PHOTOS }), "CONFLICT", /changed/);
		expect(r.world.keys.get("disk1")).toBe(THEIRS);
		expect(await r.attach({ uuid: made.uuid })).toMatchObject({
			encrypted: true,
		});
		expect(r.world.keys.get("disk1")).toBe(volume);
	});

	it("closes the volume again after a refusal and after a mount that failed", async () => {
		const r = encrypted();
		const made = await erase(r);
		await refused(r.attach({ uuid: U_PHOTOS }), "CONFLICT", /changed/);
		expect(r.world.mapper("neo-disk1")).toBeUndefined();
		r.world.systemctlExit.set("enable", 1);
		await refused(r.attach({ uuid: made.uuid }), "UNAVAILABLE");
		expect(r.world.mapper("neo-disk1")).toBeUndefined();
		expect(readdirSync(unitDir)).toEqual([]);
		// the disk is made: its keys stay
		expect(r.world.keys.has("disk1")).toBe(true);
		r.world.systemctlExit.clear();
		await r.attach({ uuid: made.uuid });
	});

	it("keeps a plain disk plain on an encrypted system", async () => {
		const r = encrypted();
		expect(await r.attach()).toMatchObject({ encrypted: false });
		expect(existsSync(join(unitDir, OPEN))).toBe(false);
		expect(r.world.keyCalls).toEqual([]);
	});
});

describe("an encrypted disk in use", () => {
	it("is closed by stop and opened by start", async () => {
		const r = await connected();
		expect(await slot(r)).toMatchObject({
			uuid: U_NEW,
			present: true,
			encrypted: true,
			locked: false,
			mounted: true,
			ours: true,
			markerFits: true,
		});
		await r.call("datadisk.stop", { slot: "disk1" });
		expect(r.world.mapper("neo-disk1")).toBeUndefined();
		expect(await slot(r)).toMatchObject({
			present: true,
			locked: true,
			mounted: false,
		});
		await r.call("datadisk.start", { slot: "disk1" });
		expect(await slot(r)).toMatchObject({ locked: false, mounted: true });
	});

	it("is closed before a start when the last stop could not close it", async () => {
		const r = await connected();
		const mount = r.world.mapper("neo-disk1") as N;
		// another mount namespace still had it: the stop let the folder go, and the unit that opens it failed
		mount.mountpoints = [null];
		r.world.unitStates.set(OPEN, "failed");
		r.world.order.length = 0;
		await r.call("datadisk.start", { slot: "disk1" });
		expect(steps(r)).toEqual([
			"systemctl stop",
			"closed disk1",
			"systemctl start",
			"systemctl enable",
		]);
		expect(await slot(r)).toMatchObject({ mounted: true, ours: true });

		// still held: said as what it is, and not started a second time
		const held = await connected();
		const open = held.world.mapper("neo-disk1") as N;
		open.mountpoints = [null];
		held.world.unitStates.set(OPEN, "failed");
		held.world.closeVolume = () => false;
		held.world.order.length = 0;
		await refused(
			held.call("datadisk.start", { slot: "disk1" }),
			"CONFLICT",
			/still using this disk/,
		);
		expect(steps(held)).not.toContain("systemctl start");
	});

	it("is left alone while its mount still works on it after the wait for the start ended", async () => {
		const r = await connected();
		await r.call("datadisk.stop", { slot: "disk1" });
		// a long journal: the job of the start ends after a minute, the mount goes on
		r.world.systemctlExit.set("start", 1);
		r.world.openVolume(
			(r.world.lsblk[1] as { children: N[] }).children[0],
			"neo-disk1",
		);
		r.world.unitStates.set(MOUNT, "activating");
		r.world.order.length = 0;
		await refused(
			r.call("datadisk.start", { slot: "disk1" }),
			"UNAVAILABLE",
			/still being checked/,
		);
		// the mount goes on; the next start of the host connects the disk too
		expect(steps(r)).toEqual(["systemctl start", "systemctl enable"]);
		expect(r.world.mapper("neo-disk1")).toBeDefined();
		// one that did fail is closed, as before
		r.world.unitStates.set(MOUNT, "failed");
		await refused(
			r.call("datadisk.start", { slot: "disk1" }),
			"UNAVAILABLE",
			/did not mount/,
		);
		expect(r.world.mapper("neo-disk1")).toBeUndefined();
	});

	it("stopped and then not opened with its key: it is locked, not left alone, and the next start of the host tries it", async () => {
		const r = await connected();
		await r.call("datadisk.stop", { slot: "disk1" });
		expect(await slot(r)).toMatchObject({ comesBack: false });
		r.world.systemctlExit.set("start", 1);
		r.world.unitStates.set(MOUNT, "inactive");
		await refused(
			r.call("datadisk.start", { slot: "disk1" }),
			"UNAVAILABLE",
			/did not mount/,
		);
		expect(await slot(r)).toMatchObject({
			comesBack: true,
			present: true,
			locked: true,
			mounted: false,
		});
		expect(r.world.mapper("neo-disk1")).toBeUndefined();
		// and it can be put aside again, closed as it is
		await r.call("datadisk.stop", { slot: "disk1" });
		expect(await slot(r)).toMatchObject({ comesBack: false, mounted: false });
	});

	it("the mount on top at its place is compared with its open volume", async () => {
		const r = await connected();
		expect(await slot(r)).toMatchObject({ ours: true });
		const place = /^Where=(.*)$/m.exec(unitText(MOUNT))?.[1] as string;
		r.world.over.push([place, "8:32"]);
		expect(await slot(r)).toMatchObject({ ours: false });
	});

	it("is closed by detach; its units go and its keys stay", async () => {
		const r = await connected();
		await r.call("datadisk.detach", { slot: "disk1" });
		expect(r.world.mapper("neo-disk1")).toBeUndefined();
		expect(readdirSync(unitDir)).toEqual([]);
		expect(r.world.keys.has("disk1")).toBe(true);
		expect(r.world.keyCalls.filter((c) => c.action === "drop")).toEqual([]);
	});

	it("is closed before a removable drive is switched off, and only its own volume is left out of the rule", async () => {
		const r = await connected();
		(r.world.lsblk[1] as N).rm = true;
		await r.drive("datadisk.eject", SDB, { slot: "disk1" });
		const order = r.world.order;
		expect(r.world.mapper("neo-disk1")).toBeUndefined();
		expect(order.indexOf("closed disk1")).toBeGreaterThan(-1);
		expect(order.indexOf("closed disk1")).toBeLessThan(
			order.findIndex((o) => o.startsWith("tee")),
		);

		const two = await connected();
		const drive = two.world.lsblk[1] as N;
		drive.rm = true;
		const second = { ...((drive.children as N[])[0] as N) };
		Object.assign(second, {
			kname: "sdb2",
			name: "sdb2",
			path: "/dev/sdb2",
			"maj:min": "8:18",
			partn: 2,
			fstype: LUKS,
			uuid: THEIRS,
			children: undefined,
		});
		delete second.children;
		(drive.children as N[]).push(second);
		two.world.openVolume(second, "mine");
		await refused(
			two.drive("datadisk.eject", SDB, { slot: "disk1" }),
			"CONFLICT",
			/encrypted volume of it is open/,
		);
		expect(two.world.mapper("neo-disk1")).toBeDefined();
	});

	it("tells a disk that is closed from one that is not connected", async () => {
		const r = await connected();
		await r.call("datadisk.stop", { slot: "disk1" });
		r.world.pull("sdb");
		expect(await slot(r)).toMatchObject({ present: false, locked: false });
	});

	it("counts one that was pulled out while open as gone, and start clears mount and volume", async () => {
		const r = await connected();
		const drive = r.world.pull("sdb");
		expect(await slot(r)).toMatchObject({
			present: false,
			locked: false,
			mounted: true,
			ours: false,
		});
		await refused(r.call("datadisk.start", { slot: "disk1" }), "UNAVAILABLE");
		expect(
			r.world.cmds.find((c) => c.file === DATA_DISK_BINS.umount)?.args,
		).toEqual(["-l", "--", join(root, "disk1")]);
		expect(r.world.mapper("neo-disk1")).toBeUndefined();
		r.world.lsblk.push(drive);
		await r.call("datadisk.start", { slot: "disk1" });
		expect(await slot(r)).toMatchObject({ present: true, mounted: true });
	});

	it("still counts as gone when it is plugged in again before that was cleared", async () => {
		const r = await connected();
		const drive = r.world.pull("sdb");
		r.world.lsblk.push(drive);
		expect(await slot(r)).toMatchObject({ present: false, mounted: true });
		await r.call("datadisk.start", { slot: "disk1" });
		expect(await slot(r)).toMatchObject({
			present: true,
			mounted: true,
			ours: true,
		});
	});

	it("leaves another volume under its name alone, whatever is asked", async () => {
		const r = await connected();
		await r.call("datadisk.stop", { slot: "disk1" });
		r.world.openVolume(
			Object.assign(r.world.lsblk[2] as N, { fstype: LUKS, uuid: THEIRS }),
			"neo-disk1",
		);
		r.world.order.length = 0;
		for (const op of [
			"datadisk.start",
			"datadisk.stop",
			"datadisk.detach",
		] as const)
			await refused(r.call(op, { slot: "disk1" }), "CONFLICT", /neo-disk1/);
		expect(steps(r)).toEqual([]);
		expect(r.world.mapper("neo-disk1")?.volume).toBe(THEIRS);
		expect(await slot(r)).toMatchObject({ locked: true });
	});

	it("writes neod's folders to the volume only", async () => {
		const r = await connected();
		await r.call("datadisk.folder", { slot: "disk1", folder: "apps" });
		expect(r.world.childCalls.at(-1)).toMatchObject({
			action: "folder",
			device: r.world.mapper("neo-disk1")?.["maj:min"],
		});
	});

	it("never writes into the empty folder of a disk that is closed", async () => {
		const r = await connected();
		await r.call("datadisk.stop", { slot: "disk1" });
		const calls = r.world.childCalls.length;
		await refused(
			r.call("datadisk.folder", { slot: "disk1", folder: "apps" }),
			"UNAVAILABLE",
		);
		expect(r.world.childCalls).toHaveLength(calls);
		expect(readdirSync(join(root, "disk1"))).toEqual([]);
	});
});

describe("the copy of the header on the backup share", () => {
	it("is made by the child with the keys, as neod's user, for the volume of the unit", async () => {
		const r = await connected();
		const ask = () =>
			r.call("datadisk.header", { slot: "disk1", share: "nas" });
		const all = { here: true, shared: true, olderLeft: false };
		expect(await ask()).toEqual(all);
		expect(r.world.keyCalls.at(-1)).toEqual({
			action: "copy-header",
			slot: "disk1",
			volume: r.volume,
			share: "nas",
			uid: 995,
			gid: 994,
		});
		r.world.olderLeft = true;
		expect(await ask()).toEqual({ ...all, olderLeft: true });
		r.world.keyFails.add("copy-header");
		expect(await ask()).toEqual({ ...all, shared: false });
		expect(await slot(r)).toMatchObject({ mounted: true });
	});

	it("comes after the one here, which is made first when it was missed", async () => {
		const r = await connected();
		r.world.headers.clear();
		r.world.keyFails.add("header");
		const ask = (share: string | null) =>
			r.call("datadisk.header", { slot: "disk1", share });
		r.world.keyCalls.length = 0;
		const none = { here: false, shared: false, olderLeft: false };
		expect(await ask("nas")).toEqual(none);
		expect(r.world.keyCalls.map((c) => c.action)).toEqual([
			"finish",
			"has-header",
		]);
		expect(r.world.keyCalls[0]?.device).toBe("/dev/sdb1");
		r.world.keyFails.clear();
		expect(await ask(null)).toEqual({ ...none, here: true });
		// the disk is away: the copy that is here can still go to the share
		r.world.pull("sdb");
		r.world.keyCalls.length = 0;
		expect(await ask("nas")).toMatchObject({ here: true, shared: true });
		expect(r.world.keyCalls.map((c) => c.action)).not.toContain("finish");
	});

	it("is said to be missing by the erase that could not make it", async () => {
		const r = encrypted();
		expect(await erase(r)).toMatchObject({ headerMissed: false });
		const missed = encrypted();
		missed.world.keyFails.add("header");
		expect(await erase(missed)).toMatchObject({ headerMissed: true });
	});

	it("is not made for a plain disk, or a place without one", async () => {
		const r = encrypted();
		const ask = () =>
			r.call("datadisk.header", { slot: "disk1", share: "nas" });
		await refused(ask(), "NOT_FOUND");
		await r.attach();
		await refused(ask(), "INVALID", /not encrypted/);
		expect(r.world.keyCalls).toEqual([]);
	});
});

describe("the lock of an encrypted data disk", () => {
	it("holds while it is open and while it is closed", async () => {
		const r = await connected();
		const again = () => erase(r, { slot: "disk2" });
		await refused(again(), "CONFLICT", /A data disk of neod/);
		await r.call("datadisk.stop", { slot: "disk1" });
		await refused(again(), "CONFLICT", /A data disk of neod/);
		expect(r.world.wrote).toEqual([]);
	});

	it("holds by either unit, also when one was changed by hand", async () => {
		const { volume } = await connected();
		const units = unitDir;
		writeFileSync(join(units, MOUNT), "[Mount]\nWhat=/dev/sdx\n");
		expect([...(await readDataDiskUuids(units))]).toEqual([volume]);
	});
});

describe("writing the units again", () => {
	const restore = (r: Rig, over: object = {}) =>
		r.call("datadisk.restore", {
			slot: "disk1",
			uuid: U_NEW,
			fsType: "ext4",
			removable: false,
			encrypted: true,
			...over,
		});

	it("finds the volume by the key of the place", async () => {
		const r = encrypted();
		await erase(r);
		r.world.order.length = 0;
		expect(await restore(r)).toEqual({ ok: true, mounted: true });
		expect(await slot(r)).toMatchObject({ encrypted: true, ours: true });
		// again, while it is in use: looked into where it is open
		r.world.order.length = 0;
		expect(await restore(r)).toEqual({ ok: true, mounted: true });
		expect(steps(r)).not.toContain("cryptsetup close");
	});

	it("writes nothing for a volume that holds another file system than the one neod remembers", async () => {
		const r = encrypted();
		await erase(r);
		r.world.order.length = 0;
		await refused(
			restore(r, { uuid: U_PHOTOS }),
			"CONFLICT",
			/another disk at this place/,
		);
		await refused(restore(r, { fsType: "xfs" }), "CONFLICT");
		expect(readdirSync(unitDir)).toEqual([]);
		expect(r.world.mapper("neo-disk1")).toBeUndefined();
		expect(steps(r).filter((s) => s.startsWith("systemctl"))).toEqual([]);
	});

	it("says what to do when this system has no key, and writes nothing", async () => {
		const r = encrypted();
		await erase(r);
		r.world.keys.clear();
		await refused(restore(r), "CONFLICT", /neo disks use-again/);
		expect(readdirSync(unitDir)).toEqual([]);
	});
});

describe("the key folder", () => {
	it("is changed by one child at a time, also when an earlier helper left one running", async () => {
		const r = encrypted();
		r.world.keysLocked = true;
		await refused(erase(r), "CONFLICT", /still working on the encryption/);
		expect(r.world.wrote).toEqual([]);
	});
});

describe("a disk of an earlier system", () => {
	/** An encrypted disk as another system left it. */
	const earlier = async (marker: object | null = {}) => {
		const r = encrypted();
		await erase(r);
		r.world.keys.clear();
		r.world.foreignKey.add(r.world.uuidOf("/dev/sdb1") as string);
		r.world.child.set("peek", {
			ok: true,
			entries: [],
			more: 0,
			empty: true,
			marker: marker && {
				diskId: DISK_ID,
				slot: "disk3",
				fsUuid: U_NEW,
				...marker,
			},
			neodTaken: false,
			neod: null,
			totalBytes: 3000,
			freeBytes: 1000,
		});
		r.world.order.length = 0;
		return r;
	};
	const unlock = (r: Rig, over: object = {}) =>
		r.drive("datadisk.unlock", SDB, {
			partition: "/dev/sdb1",
			slot: "disk1",
			fits: { not: [] },
			...over,
		});

	it("gets a key of this system and is then connected like any other", async () => {
		const r = await earlier();
		r.world.recoveryLeft = true;
		const found = {
			uuid: U_NEW,
			fsType: "ext4",
			marker: { diskId: DISK_ID, slot: "disk3", fsUuid: U_NEW },
		};
		expect(await unlock(r)).toEqual(found);
		expect(r.world.mapper("neo-disk1")).toBeUndefined();
		// asked again, without a recovery key: this system has its own now
		r.world.recoveryLeft = false;
		expect(await unlock(r)).toEqual(found);
		expect(r.world.keyCalls.filter((c) => c.action === "adopt")).toHaveLength(
			1,
		);
		expect(await r.attach({ uuid: U_NEW })).toMatchObject({ encrypted: true });
	});

	it("is refused without the recovery key, and nothing is changed", async () => {
		const r = await earlier();
		await refused(unlock(r), "CONFLICT", /neo disks use-again/);
		expect(r.world.keys.size).toBe(0);
		expect(r.world.wrote).toEqual(
			expect.arrayContaining([DATA_DISK_BINS.mkfs]), // of the set up before
		);
		expect(steps(r)).toEqual(["keys fetch", "keys try", "keys clear"]);
	});

	it("gets a key only after it was looked into, read only", async () => {
		const r = await earlier();
		r.world.recoveryLeft = true;
		await unlock(r);
		expect(steps(r)).toEqual([
			"keys fetch",
			"keys try",
			"cryptsetup close",
			"keys adopt",
		]);
		expect(r.world.order.indexOf("child peek")).toBeLessThan(
			r.world.order.indexOf("keys adopt"),
		);
	});

	it("is left as it is without neod's marker for that file system: it may be a system disk", async () => {
		for (const [marker, fits, text] of [
			[null, { not: [] }, /no data disk of neod/],
			[{ fsUuid: U_PHOTOS }, { not: [] }, /no data disk of neod/],
			// one that neod remembers elsewhere, and a place that belongs to another
			[{}, { not: [U_NEW] }, /at another place/],
			[{}, { only: U_PHOTOS }, /another disk at this place/],
		] as const) {
			const r = await earlier(marker);
			r.world.keys.set("disk1", THEIRS);
			r.world.recoveryLeft = true;
			const code = /no data disk/.test(text.source) ? "INVALID" : "CONFLICT";
			await refused(unlock(r, { fits }), code, text);
			expect(steps(r)).toEqual([
				"keys fetch",
				"keys try",
				"cryptsetup close",
				"keys clear",
			]);
			expect(r.world.keys).toEqual(new Map([["disk1", THEIRS]]));
			expect(r.world.mapper("neo-disk1")).toBeUndefined();
		}
	});

	it("whose key is still here is refused for a place it does not fit, and nothing moves", async () => {
		const r = await earlier();
		const volume = r.world.uuidOf("/dev/sdb1") as string;
		r.world.foreignKey.clear();
		r.world.oldKeys.add(volume);
		r.world.keys.set("disk1", THEIRS);
		await refused(unlock(r, { fits: { only: U_PHOTOS } }), "CONFLICT");
		expect(r.world.keys.get("disk1")).toBe(THEIRS);
		expect(await unlock(r)).toMatchObject({ uuid: U_NEW });
		expect(r.world.keys.get("disk1")).toBe(volume);
	});

	it("is refused for a plain disk, a taken place and a locked drive", async () => {
		const plain = encrypted();
		await refused(unlock(plain), "INVALID", /not encrypted/);
		const taken = await connected();
		await refused(unlock(taken), "CONFLICT", /place is taken/);
		await refused(
			unlock(taken, { slot: "disk2" }),
			"CONFLICT",
			/A data disk of neod/,
		);
	});

	it("asks nothing of the caller but where the disk is", async () => {
		const r = await earlier();
		r.world.recoveryLeft = true;
		await unlock(r);
		expect(r.world.keyCalls.find((c) => c.action === "adopt")).toEqual({
			action: "adopt",
			slot: "disk1",
			volume: r.world.uuidOf("/dev/sdb1"),
			device: "/dev/sdb1",
		});
	});
});
