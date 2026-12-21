import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createDiskGuard } from "../machines/guard.js";
import { FALLBACK_NOTE } from "./engine.js";
import { finished, makeRig, type Rig } from "./test-rig.js";

// Where the VM backups and exports go (review 5, I1; lead decision, spec section 5): never a stop because of the encryption.
//   no state lock, no ready repository -> the plain folder as before, and a standing Home item says so
//   repository ready                   -> the repository; a folder host moving there is told once
//   state lock configured              -> a plain folder is refused, with the reason

const WIN = "win11-desktop";
const WIN_UUID = "6f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0a02";
const SCHEDULE = {
	enabled: true,
	at: "03:30",
	days: ["mon" as const],
	target: { mount: "nas" as const, folder: "neo-backups/vms" },
	encryptFirmware: false,
	excludeDisks: [],
};
const POLICY = { daily: 7, weekly: 4, monthly: 6 };

let rig: Rig;
beforeEach(async () => {
	rig = await makeRig({ restic: true });
});
afterEach(() => rig.dispose());

async function backup() {
	const started = await rig.backups.run({ name: WIN, target: SCHEDULE.target });
	const view = await finished(rig.jobs, started.jobId);
	return { id: started.backupId, view };
}
const ids = () => rig.backups.attention().map((i) => i.id);

describe("without the state lock and without a repository", () => {
	beforeEach(() => {
		rig.world.repo = "unset";
	});

	test("a backup goes to the plain folder, exactly as before", async () => {
		const { id, view } = await backup();
		expect(view.state).toBe("succeeded");
		expect(rig.backups.get(id).format).toBe("folder");
		expect(rig.restic?.repo?.snapshots).toEqual([]);
		expect(await rig.backups.destination()).toMatchObject({ kind: "folder" });
		// the folder route does not stage anything on this host
		expect(
			existsSync(rig.stagingDir) ? readdirSync(rig.stagingDir) : [],
		).toEqual([]);
	});

	test("a host that has made encrypted backups does not go back to plain folders while the moved repository is not set up yet (review 6, N-m11)", async () => {
		rig.world.repo = "ready";
		await backup();
		// the owner moved the Docker backups' target: the new repository is not initialised yet
		rig.world.repo = "unset";
		expect(await rig.backups.destination()).toMatchObject({
			kind: "refused",
			reason: expect.stringMatching(/Set up the backup repository/),
		});
		await expect(
			rig.backups.run({ name: WIN, target: SCHEDULE.target }),
		).rejects.toThrow(/Set up the backup repository/);
	});

	test("an export to the NAS keeps its folder (no repository is given)", async () => {
		expect(await rig.backups.exportRepo()).toBeNull();
	});

	test("Home carries a standing item with a link while VM backups are scheduled", async () => {
		await rig.backups.setSchedule(WIN, SCHEDULE, POLICY);
		await rig.backups.refreshDestination();
		const item = rig.backups
			.attention()
			.find((i) => i.id === "vm-backups-plain");
		expect(item).toMatchObject({
			level: "warn",
			title: "VM backups are not encrypted",
			href: "/backups/storage",
		});
		expect(item?.detail).toMatch(/set up the backup repository/i);
		expect(item?.detail).toMatch(/Backups/);
		// standing: it is still there after the next look
		await rig.backups.refreshDestination();
		expect(ids()).toContain("vm-backups-plain");
	});

	test("a host that backs up no VM has nothing to warn about", async () => {
		await rig.backups.refreshDestination();
		expect(ids()).not.toContain("vm-backups-plain");
	});

	test("a schedule can be saved without a share that is set up for the repository", async () => {
		await rig.backups.setSchedule(WIN, SCHEDULE, POLICY);
		expect(rig.backups.schedule(WIN_UUID)?.enabled).toBe(true);
	});
});

describe("a schedule", () => {
	const elsewhere = {
		...SCHEDULE,
		target: { mount: "elsewhere" as const, folder: "neo-backups/vms" },
	};

	test("does not need a share that is set up for backups while the backups go to the repository", async () => {
		await rig.backups.setSchedule(WIN, elsewhere, POLICY);
		expect(rig.backups.schedule(WIN_UUID)?.target.mount).toBe("elsewhere");
	});

	test("still needs its share on the folder route", async () => {
		rig.world.repo = "unset";
		await expect(
			rig.backups.setSchedule(WIN, elsewhere, POLICY),
		).rejects.toThrow("No NAS share named elsewhere");
	});
});

describe("a repository that is set up but cannot be reached now", () => {
	test("is a refusal with the reason, never a plain copy", async () => {
		rig.world.repo = "down";
		await expect(rig.backups.run({ name: WIN })).rejects.toThrow(
			"The NAS share nas is not reachable",
		);
		await expect(rig.backups.exportRepo()).rejects.toThrow(
			"The NAS share nas is not reachable",
		);
		expect(rig.backups.list()).toEqual([]);
		expect(await rig.backups.destination()).toMatchObject({ kind: "refused" });
	});
});

describe("with a ready repository", () => {
	test("a backup is a snapshot, and the destination says where", async () => {
		const { id } = await backup();
		expect(rig.backups.get(id).format).toBe("restic");
		expect(await rig.backups.destination()).toMatchObject({
			kind: "repository",
			mount: "nas",
		});
		expect(await rig.backups.exportRepo()).toMatchObject({
			repoDir: rig.repoDir,
		});
	});

	test("a host that backed up to the folder is told once that the target moved", async () => {
		rig.world.repo = "unset";
		await backup();
		await rig.backups.refreshDestination();
		expect(ids()).not.toContain("vm-backups-moved");
		// the owner sets up the repository
		rig.world.repo = "ready";
		await rig.backups.refreshDestination();
		const item = rig.backups
			.attention()
			.find((i) => i.id === "vm-backups-moved");
		expect(item).toMatchObject({
			level: "warn",
			href: "/backups/storage",
		});
		expect(item?.detail).toMatch(/encrypted/);
		expect(item?.detail).toMatch(/nas/);
		expect(ids()).not.toContain("vm-backups-plain");
		// it stays until the owner has seen it, then it is gone for good
		await rig.backups.refreshDestination();
		expect(ids()).toContain("vm-backups-moved");
		rig.backups.destinationSeen();
		expect(ids()).not.toContain("vm-backups-moved");
		await rig.backups.refreshDestination();
		expect(ids()).not.toContain("vm-backups-moved");
	});

	test("a fresh host, which never backed up to a folder, gets no notice", async () => {
		await rig.backups.refreshDestination();
		await backup();
		await rig.backups.refreshDestination();
		expect(ids()).not.toContain("vm-backups-moved");
	});

	// Owner decision 2026-12-21: a backup that does not fit the repository route is refused, never saved as a plain folder.
	test("without room to stage the copy a host without the lock refuses the backup too, with the room needed and free, and writes no folder", async () => {
		rig.world.stagingFree = 1;
		await expect(
			rig.backups.run({ name: WIN, target: SCHEDULE.target }),
		).rejects.toThrow(
			/needs about [\d.]+ GiB free in neod's staging folder.*; 0\.0 GiB are free/,
		);
		await expect(
			rig.backups.run({ name: WIN, target: SCHEDULE.target }),
		).rejects.toThrow(/not saved unencrypted/);
		expect(rig.backups.list()).toEqual([]);
		expect(
			existsSync(rig.stagingDir) ? readdirSync(rig.stagingDir) : [],
		).toEqual([]);
		expect(existsSync(join(rig.base, "mnt", "nas", "neo-backups", "vms"))).toBe(
			false,
		);
	});

	test("Home does not say that the next backup goes to the repository after an older plain copy, and the item stays until a backup succeeds", async () => {
		// a row an earlier version left behind: saved as a plain folder for lack of room
		rig.backups.store.insert({
			id: "legacylegacy",
			machineUuid: WIN_UUID,
			machineName: WIN,
			mount: "nas",
			path: "neo-backups/vms/win11-desktop-6f1d1c52/20261105-033000",
			format: "folder",
			kind: "scheduled",
			state: "succeeded",
			startedAt: 1,
			finishedAt: 2,
			bytes: 1,
			jobId: "legacyjobid1",
			verifiedAt: null,
			message: FALLBACK_NOTE,
			consistent: null,
			firmwareEncrypted: false,
		});
		await rig.backups.refreshDestination();
		const item = rig.backups
			.attention()
			.find((i) => i.id === `backup-not-encrypted:${WIN_UUID}`);
		expect(item?.title).toMatch(/was not encrypted/);
		expect(item?.detail).not.toMatch(/Free up room on this host; the next/);
		expect(item?.detail).toMatch(/refused/);
		expect(item?.href).toBe(`/backups/item/vm-${WIN_UUID}`);
		// a later backup with room goes to the repository and the item goes
		rig.now.value += 60_000;
		const { id } = await backup();
		expect(rig.backups.get(id).format).toBe("restic");
		expect(rig.backups.attention().map((i) => i.id)).not.toContain(
			`backup-not-encrypted:${WIN_UUID}`,
		);
	});
});

describe("with the state lock configured", () => {
	beforeEach(() => {
		rig.world.locked = true;
	});

	test("without a ready repository a backup and an export are refused, with the reason and no row", async () => {
		rig.world.repo = "unset";
		await expect(rig.backups.run({ name: WIN })).rejects.toThrow(
			/state lock.*never saved as plain folders/i,
		);
		await expect(rig.backups.run({ name: WIN })).rejects.toThrow(
			"Set up the backup repository first",
		);
		await expect(rig.backups.exportRepo()).rejects.toThrow(/state lock/i);
		expect(rig.backups.list()).toEqual([]);
		expect(await rig.backups.destination()).toMatchObject({ kind: "refused" });
	});

	test("with a ready repository the backup goes there", async () => {
		const { id } = await backup();
		expect(rig.backups.get(id).format).toBe("restic");
	});

	test("without room to stage the copy the backup is refused with the numbers, and nothing is left behind", async () => {
		rig.world.stagingFree = 1;
		await expect(rig.backups.run({ name: WIN })).rejects.toThrow(
			/needs about [\d.]+ GiB free.*GiB are free/,
		);
		expect(rig.backups.list()).toEqual([]);
		expect(
			existsSync(rig.stagingDir) ? readdirSync(rig.stagingDir) : [],
		).toEqual([]);
	});
});

describe("a host without the Docker backups at all", () => {
	test("keeps the folder route, and refuses it under the state lock", async () => {
		const plain = await makeRig({});
		expect(await plain.backups.destination()).toMatchObject({ kind: "folder" });
		(plain.backups.deps as { stateLocked?: () => boolean }).stateLocked = () =>
			true;
		await expect(plain.backups.run({ name: WIN })).rejects.toThrow(
			/state lock/i,
		);
		plain.dispose();
	});
});

// A running machine is copied into the VM pool first and moved to the staging folder after (one disk at a time), so when both
// are on one file system the staged copies and the pool copy of the largest disk exist together. A failed first backup of a
// 130 GB disk on a 183 GB free disk (the staging check alone said yes) ran the disk full halfway through the move.
describe("a running machine whose staging folder shares the file system of the VM pool", () => {
	const sizes = async () => {
		const detail = await rig.vm.get(WIN);
		const disks = detail?.disks ?? [];
		return {
			running: detail?.state !== "stopped",
			need: disks.reduce((sum, d) => sum + d.allocationBytes, 0),
			biggest: Math.max(...disks.map((d) => d.allocationBytes)),
		};
	};
	let shared: ReturnType<typeof vi.spyOn>;
	beforeEach(() => {
		shared = vi
			.spyOn(rig.machines.guard, "samePool")
			.mockResolvedValue(true) as never;
	});
	afterEach(() => shared.mockRestore());

	test("room for the staged copies alone is not enough: the backup is refused with the room needed and free, never saved as a folder", async () => {
		const { running, need, biggest } = await sizes();
		expect(running).toBe(true);
		rig.world.stagingFree = need + 1;
		const gib = (n: number) => (n / 2 ** 30).toFixed(1);
		await expect(
			rig.backups.run({ name: WIN, target: SCHEDULE.target }),
		).rejects.toThrow(
			`This backup needs about ${gib(need + biggest)} GiB free on the disk that the VM pool and neod's staging folder share, for its two working copies`,
		);
		await expect(
			rig.backups.run({ name: WIN, target: SCHEDULE.target }),
		).rejects.toThrow(`${gib(need + 1)} GiB are free`);
		expect(rig.backups.list()).toEqual([]);
	});

	test("room for the staged copies and the pool copy of the largest disk goes to the repository", async () => {
		const { need, biggest } = await sizes();
		rig.world.stagingFree = need + biggest;
		const check = vi.spyOn(rig.machines.guard, "check");
		const { id, view } = await backup();
		expect(view.state).toBe("succeeded");
		expect(rig.backups.get(id).format).toBe("restic");
		// the pool is asked for both at once, so a second request sees the room as taken
		expect(check).toHaveBeenCalledWith({
			bytes: need + biggest,
			purpose: "disk",
		});
		check.mockRestore();
	});

	test("under the state lock it is refused the same way", async () => {
		rig.world.locked = true;
		const { need, biggest } = await sizes();
		rig.world.stagingFree = need + 1;
		await expect(rig.backups.run({ name: WIN })).rejects.toThrow(
			new RegExp(
				`needs about ${((need + biggest) / 2 ** 30).toFixed(1)} GiB free on the disk that the VM pool and neod's staging folder share`,
			),
		);
		expect(rig.backups.list()).toEqual([]);
	});

	test("a staging folder on another file system needs the staged copies only", async () => {
		shared.mockResolvedValue(false);
		const { need } = await sizes();
		rig.world.stagingFree = need;
		const { id, view } = await backup();
		expect(view.state).toBe("succeeded");
		expect(rig.backups.get(id).format).toBe("restic");
	});
});

// The real pool guard (not the permissive one): the staging check counts Disk > VM reserve like the guard does, so a backup that
// passes the one is not refused by the other once the job is half started.
describe("with the real disk guard on a running machine whose staging folder shares the pool's file system", () => {
	let need = 0;
	let biggest = 0;
	let reserve = 0;
	const gib = (n: number) => (n / 2 ** 30).toFixed(1);

	beforeEach(async () => {
		const detail = await rig.vm.get(WIN);
		const disks = detail?.disks ?? [];
		need = disks.reduce((sum, d) => sum + d.allocationBytes, 0);
		biggest = Math.max(...disks.map((d) => d.allocationBytes));
		// Disk > VM reserve (10 %) is as large as the two working copies together
		const capacity = 10 * (need + biggest);
		reserve = need + biggest;
		const pool = {
			name: "neo-vms",
			path: "/pool",
			active: true,
			capacityBytes: capacity,
			allocationBytes: 0,
			availableBytes: need + biggest + reserve,
		};
		rig.dispose();
		rig = await makeRig({
			restic: true,
			guard: createDiskGuard({
				driver: { pools: async () => [pool] },
				reservePercent: () => 10,
				deviceOf: () => 1,
			}),
		});
	});

	test("room for the copies without the reserve is refused before anything is copied, with the same numbers as the guard keeps", async () => {
		rig.world.stagingFree = need + biggest + 1;
		await expect(
			rig.backups.run({ name: WIN, target: SCHEDULE.target }),
		).rejects.toThrow(
			`needs about ${gib(need + biggest + reserve)} GiB free on the disk that the VM pool and neod's staging folder share`,
		);
		await expect(
			rig.backups.run({ name: WIN, target: SCHEDULE.target }),
		).rejects.toThrow(/Disk > VM reserve keeps free/);
		expect(rig.backups.list()).toEqual([]);
		expect(
			existsSync(rig.stagingDir) ? readdirSync(rig.stagingDir) : [],
		).toEqual([]);
	});

	test("room for the copies and the reserve passes the staging check and the guard, and the backup goes to the repository", async () => {
		rig.world.stagingFree = need + biggest + reserve;
		const { id, view } = await backup();
		expect(view.state).toBe("succeeded");
		expect(rig.backups.get(id).format).toBe("restic");
	});
});
