import {
	type DataDiskFits,
	type DriveList,
	driveLayoutDigest,
} from "@neo/shared";
import { describe, expect, it } from "vitest";
import type { MockDataDiskTroubles } from "./data-disks.js";
import { createMockHelper } from "./helper.js";

const DISK_ID = "c".repeat(32);
const OTHER_FS = "0f0e0d0c-1111-2222-3333-444455556666";

const rig = (
	encryptedSystem = false,
	dataTroubles?: () => MockDataDiskTroubles,
) => {
	const helper = createMockHelper({
		...(dataTroubles ? { dataTroubles } : {}),
		dataStepMs: 0,
		usbStick: true,
		encryptedSystem,
	});
	const drive = async (path: string) => {
		const list: DriveList = await helper.call("disk.drives", {});
		const found = list.drives.find((d) => d.path === path);
		if (!found) throw new Error(`no ${path}`);
		return {
			...found,
			pin: { driveId: found.id, expect: driveLayoutDigest(found) },
		};
	};
	const attach = async (path: string, over: object = {}) => {
		const d = await drive(path);
		return helper.call("datadisk.attach", {
			...d.pin,
			partition: d.partitions[0]?.path ?? "",
			uuid: d.partitions[0]?.uuid ?? "",
			slot: "disk1",
			diskId: DISK_ID,
			takeOver: false,
			...over,
		});
	};
	return { helper, drive, attach };
};

describe("data disks of the mock host", () => {
	it("shows what is on a disk, takes it with its files, and locks the drive", async () => {
		const { helper, drive, attach } = rig();
		const before = await drive("/dev/sdb");
		expect(
			await helper.call("datadisk.peek", { ...before.pin, partition: null }),
		).toMatchObject({
			partition: "/dev/sdb1",
			label: "old-backups",
			cannotKeep: null,
			entries: expect.arrayContaining(["photos", "vm-2025"]),
		});
		const steps: string[] = [];
		await helper.call(
			"datadisk.attach",
			{
				...before.pin,
				partition: "/dev/sdb1",
				uuid: before.partitions[0]?.uuid ?? "",
				slot: "disk1",
				diskId: DISK_ID,
				takeOver: false,
			},
			{ onProgress: (p: { step: string }) => steps.push(p.step) },
		);
		expect(steps).toEqual(["check-files", "protect", "connect", "folder"]);
		const after = await drive("/dev/sdb");
		expect(after.lockedReason).toBe("A data disk of neod");
		expect(after.partitions[0]?.mountpoints).toEqual(["/srv/disks/disk1"]);
		expect((await helper.call("datadisk.status", {})).slots).toMatchObject([
			{
				slot: "disk1",
				mounted: true,
				ours: true,
				markerDiskId: DISK_ID,
				markerFits: true,
			},
		]);
		await expect(attach("/dev/sdb")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await helper.call("datadisk.detach", { slot: "disk1" });
		expect((await drive("/dev/sdb")).changeable).toBe(true);
		expect((await helper.call("datadisk.status", {})).slots).toEqual([]);
	});

	it("finds the marker on the disk again when its unit is written again", async () => {
		const { helper, drive, attach } = rig();
		const uuid = (await drive("/dev/sdb")).partitions[0]?.uuid ?? "";
		await attach("/dev/sdb");
		await helper.call("datadisk.detach", { slot: "disk1" });
		const forgotten = await drive("/dev/sdb");
		expect(
			await helper.call("datadisk.peek", {
				...forgotten.pin,
				partition: null,
			}),
		).toMatchObject({ marker: { diskId: DISK_ID, slot: "disk1" }, neod: null });
		await expect(
			attach("/dev/sdb", { diskId: "d".repeat(32) }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await helper.call("datadisk.restore", {
			slot: "disk1",
			uuid,
			fsType: "ext4",
			removable: false,
			encrypted: false,
		});
		expect((await helper.call("datadisk.status", {})).slots).toMatchObject([
			{ slot: "disk1", mounted: true, markerDiskId: DISK_ID },
		]);
	});

	it("cannot keep a disk made for other computers, and erases it only when told it holds files", async () => {
		const { helper, drive, attach } = rig();
		const usb = await drive("/dev/sdc");
		expect(
			await helper.call("datadisk.peek", { ...usb.pin, partition: null }),
		).toMatchObject({ cannotKeep: "type" });
		await expect(
			helper.call("datadisk.erase", {
				...usb.pin,
				slot: "disk1",
				holdsFiles: false,
				label: "",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const made = await helper.call("datadisk.erase", {
			...usb.pin,
			slot: "disk1",
			holdsFiles: true,
			label: "travel",
		});
		await attach("/dev/sdc", { uuid: made.uuid });
		expect((await drive("/dev/sdc")).use).toContain("data-disk");
		await expect(
			helper.call("drive.format", {
				...(await drive("/dev/sdc")).pin,
				target: "/dev/sdc1",
				fs: "ext4",
				label: "",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	it("an erase cut after the new table leaves a partition with no file system, and runs again", async () => {
		const { helper, drive } = rig();
		const before = await drive("/dev/sdb");
		await expect(
			helper.call(
				"datadisk.erase",
				{ ...before.pin, slot: "disk1", holdsFiles: true, label: "" },
				{
					onProgress: (p: { step: string }) => {
						if (p.step === "format") throw new Error("power cut");
					},
				},
			),
		).rejects.toThrow("power cut");
		const cut = await drive("/dev/sdb");
		expect(cut.table).toBe("gpt");
		expect(cut.partitions.map((p) => p.fsType)).toEqual([null]);
		await expect(
			helper.call("datadisk.erase", {
				...cut.pin,
				slot: "disk1",
				holdsFiles: false,
				label: "",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await helper.call("datadisk.erase", {
			...cut.pin,
			slot: "disk1",
			holdsFiles: true,
			label: "",
		});
		expect((await drive("/dev/sdb")).partitions[0]?.fsType).toBe("ext4");
	});

	it("stops, starts and ejects a removable data disk", async () => {
		const { helper, drive, attach } = rig();
		const usb = await drive("/dev/sdc");
		const made = await helper.call("datadisk.erase", {
			...usb.pin,
			slot: "disk1",
			holdsFiles: true,
			label: "",
		});
		await attach("/dev/sdc", { uuid: made.uuid });
		await helper.call("datadisk.stop", { slot: "disk1" });
		expect((await helper.call("datadisk.status", {})).slots[0]?.mounted).toBe(
			false,
		);
		await helper.call("datadisk.start", { slot: "disk1" });
		expect(
			await helper.call("datadisk.eject", {
				slot: "disk1",
				...(await drive("/dev/sdc")).pin,
			}),
		).toEqual({ poweredOff: true });
		await expect(
			helper.call("datadisk.folder", { slot: "disk1", folder: "apps" }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	it("encrypts a disk it erases on an encrypted system, and shows only the volume from outside", async () => {
		const { helper, drive, attach } = rig(true);
		const made = await helper.call("datadisk.erase", {
			...(await drive("/dev/sdb")).pin,
			slot: "disk1",
			holdsFiles: true,
			label: "",
		});
		expect(made.encrypted).toBe(true);
		const part = (await drive("/dev/sdb")).partitions[0];
		expect(part?.fsType).toBe("crypto_LUKS");
		expect(part?.uuid).not.toBe(made.uuid);
		expect(await attach("/dev/sdb", { uuid: made.uuid })).toMatchObject({
			encrypted: true,
			fsType: "ext4",
		});
		await helper.call("datadisk.stop", { slot: "disk1" });
		expect((await helper.call("datadisk.status", {})).slots).toMatchObject([
			{ present: true, encrypted: true, locked: true, mounted: false },
		]);
		await helper.call("datadisk.detach", { slot: "disk1" });
		const again = {
			...(await drive("/dev/sdb")).pin,
			partition: part?.path ?? "",
		};
		expect(await helper.call("datadisk.peek", again)).toMatchObject({
			cannotKeep: "key-here",
		});
		const unlock = (slot: "disk1" | "disk2", fits: DataDiskFits) =>
			helper.call("datadisk.unlock", { ...again, slot, fits });
		const found = {
			uuid: made.uuid,
			fsType: "ext4",
			marker: { diskId: DISK_ID, slot: "disk1", fsUuid: made.uuid },
		};
		expect(await unlock("disk1", { not: [] })).toEqual(found);
		expect(await unlock("disk2", { only: made.uuid })).toEqual(found);
		for (const fits of [{ not: [made.uuid] }, { only: OTHER_FS }])
			await expect(unlock("disk1", fits)).rejects.toMatchObject({
				code: "CONFLICT",
			});
	});

	it("a disk can be pulled out, fail and come back", async () => {
		let troubles: MockDataDiskTroubles = { slots: new Map(), peek: null };
		const { helper, attach } = rig(false, () => troubles);
		await attach("/dev/sdb");
		const now = async () =>
			(await helper.call("datadisk.status", {})).slots.find(
				(s) => s.slot === "disk1",
			);
		troubles = { slots: new Map([["disk1", "read-only"]]), peek: null };
		expect(await now()).toMatchObject({ mounted: true, readOnly: true });
		troubles = { slots: new Map([["disk1", "missing"]]), peek: null };
		expect(await now()).toMatchObject({ present: false, mounted: false });
		await expect(
			helper.call("datadisk.start", { slot: "disk1" }),
		).rejects.toThrow("did not mount");
		troubles = { slots: new Map(), peek: null };
		expect(await now()).toMatchObject({ present: true, mounted: false });
		await helper.call("datadisk.start", { slot: "disk1" });
		expect(await now()).toMatchObject({ mounted: true, ours: true });
	});
});
