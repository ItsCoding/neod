import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { MockVm } from "@neo/host";
import { BackupManifest, NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { startTestHost, type TestHost } from "../agent/test-rig.js";
import { createDiskGuard } from "../machines/guard.js";
import { boxHelper } from "./box-test-helper.js";
import { finished, makeRig, type Rig } from "./test-rig.js";

// Backup and restore of machines on box 2 (second box, phase 2, milestone 2): the real agent in this process behind a pipe, a mock host
// behind it, and the engine, the jobs and the restore on box 1's side exactly as they run. Box 2's helper keeps the UEFI and TPM state.

const TARGET = { mount: "nas", folder: "neo-backups/vms" } as const;
const NAME = "box-vm-1";
const _GIB = 2 ** 30;
const b64 = (text: string) => Buffer.from(text).toString("base64");
const NVRAM = b64("NVRAM-VARS-OF-BOX-2");
const TPM = [{ name: "tpm2-00.permall", data: b64("SEALED-KEYS-OF-BOX-2") }];

let th: TestHost;
let rig: Rig;
let bh: ReturnType<typeof boxHelper>;
let uuid: string;

async function setup(
	opts: Parameters<typeof makeRig>[0] = {},
	poolBytes?: number,
) {
	bh = boxHelper();
	th = await startTestHost([NAME], poolBytes, bh.helper);
	uuid = (await th.box.vm.get(NAME))?.id as string;
	bh.state.set(uuid, { nvram: NVRAM, tpm: TPM }, NAME);
	rig = await makeRig({
		vm: th.composite as never,
		boxName: () => "box 2",
		...opts,
	});
	// the machines service has listed box 2's machine by now
	await rig.machines.refresh();
}
afterEach(async () => {
	rig?.dispose();
	await th?.stop();
	bh?.dispose();
});

const folderOf = (path: string) => join(rig.base, "mnt", "nas", path);
async function backup(over: Record<string, unknown> = {}) {
	const started = await rig.backups.run({
		name: NAME,
		target: TARGET,
		...over,
	});
	const view = await finished(rig.jobs, started.jobId);
	return {
		id: started.backupId,
		view,
		dir: folderOf(rig.backups.get(started.backupId).path),
	};
}
const poolNames = async (vm: MockVm) =>
	(await vm.volumes("neo-vms")).map((v) => v.name);
const sha = (path: string) =>
	createHash("sha256").update(readFileSync(path)).digest("hex");

describe("a backup of a machine on box 2", () => {
	beforeEach(() => setup());

	test("a stopped machine goes to a folder: its disk from box 2, its firmware from box 2's helper", async () => {
		const { view, dir } = await backup();
		expect(view.state, view.message).toBe("succeeded");
		const manifest = BackupManifest.parse(
			JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")),
		);
		expect(manifest.machine.uuid).toBe(uuid);
		expect(manifest.consistent).toBe("stopped");
		// the bytes of the disk are the bytes of the volume on box 2
		const read = await th.box.vm.readVolume("neo-vms", `${NAME}-disk0.qcow2`);
		const chunks: Buffer[] = [];
		for await (const c of read.stream) chunks.push(c as Buffer);
		const disk = manifest.disks[0];
		expect(disk?.sha256).toBe(
			createHash("sha256").update(Buffer.concat(chunks)).digest("hex"),
		);
		expect(readFileSync(join(dir, "nvram.qcow2")).toString()).toBe(
			"NVRAM-VARS-OF-BOX-2",
		);
		expect(readdirSync(join(dir, "tpm"))).toEqual(["tpm2-00.permall"]);
		// nothing was copied on box 1's own pool
		expect(
			(await poolNames(th.local as MockVm)).some((n) =>
				n.startsWith("neo-backup"),
			),
		).toBe(false);
	});

	test("a running machine is copied from a scratch volume of box 2, which is gone afterwards on box 2", async () => {
		await th.box.vm.power(NAME, "start");
		const { view, dir } = await backup();
		expect(view.state, view.message).toBe("succeeded");
		const manifest = BackupManifest.parse(
			JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")),
		);
		expect(manifest.consistent).toBe("crash-consistent");
		expect(sha(join(dir, "vda.qcow2"))).toBe(manifest.disks[0]?.sha256);
		expect(
			(await poolNames(th.box.vm)).filter((n) => /^neo-backup/.test(n)),
		).toEqual([]);
	});

	test("a machine that is started while its disk is copied fails the backup and leaves no partial folder", async () => {
		const read = th.box.vm.readVolume.bind(th.box.vm);
		th.box.vm.readVolume = async (pool, name, opts) => {
			await th.box.vm.power(NAME, "start");
			return await read(pool, name, opts);
		};
		const { view } = await backup();
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/was started while its disk was copied/);
		const parent = folderOf("neo-backups/vms");
		const left = existsSync(parent)
			? readdirSync(parent).flatMap((d) => readdirSync(join(parent, d)))
			: [];
		expect(left.filter((n) => n.startsWith(".partial"))).toEqual([]);
	});

	test("a disk file of no bytes is not backed up as an empty disk: the backup fails and says so (review m-T)", async () => {
		th.box.vm.readVolume = async () => ({
			bytes: 0,
			stream: Readable.from([]),
		});
		const { view } = await backup();
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/is empty \(0 bytes\)/);
		// only the failed row of this run: no backup that could be restored
		expect(rig.backups.store.byMachine(uuid, 5).map((r) => r.state)).toEqual([
			"failed",
		]);
		const parent = folderOf("neo-backups/vms");
		const left = existsSync(parent)
			? readdirSync(parent).flatMap((d) => readdirSync(join(parent, d)))
			: [];
		expect(left).toEqual([]);
	});

	test("an offline box refuses at once: nothing starts, no job, no row", async () => {
		th.box.setAway(true);
		await expect(
			rig.backups.run({ name: NAME, target: TARGET }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(rig.jobs.list({}).filter((j) => j.kind === "vm.backup")).toEqual([]);
	});
});

describe("a connection that breaks during a backup", () => {
	beforeEach(() =>
		setup({
			awayWait: {
				maxMs: 40,
				pollMs: 10,
				sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
			},
		}),
	);

	test("after the copy point: the job fails, the scratch copy stays on box 2 and is removed by the job's id when the box is back", async () => {
		await th.box.vm.power(NAME, "start");
		const real = th.box.vm.backupDisk.bind(th.box.vm);
		th.box.vm.backupDisk = async (...args) => {
			const made = await real(...args);
			// the connection breaks right after the copy point: the scratch copy is in box 2's pool and cannot be reached
			th.box.setAway(true);
			return made;
		};
		const { view, id } = await backup();
		expect(view.state).toBe("failed");
		expect(rig.backups.get(id).state).toBe("failed");
		const there = (await poolNames(th.box.vm)).filter((n) =>
			/^neo-backup/.test(n),
		);
		expect(there).toHaveLength(1);
		// the box is back: its scratch copy has a finished job's id in the name, and goes
		th.box.setAway(false);
		await new Promise((r) => setTimeout(r, 200));
		const removed = await rig.backups.sweepScratch();
		expect(removed).toEqual(there);
		expect(
			(await poolNames(th.box.vm)).filter((n) => /^neo-backup/.test(n)),
		).toEqual([]);
	});

	test("the sweep leaves a scratch copy alone while its job still runs, and any volume that is not one", async () => {
		await th.box.vm.createVolume(
			"neo-vms",
			"neo-backup-aaaaaaaaaaaa-vda.qcow2",
			1 << 20,
			"qcow2",
		);
		await th.box.vm.createVolume(
			"neo-vms",
			"other-disk.qcow2",
			1 << 20,
			"qcow2",
		);
		// no job of that id is known: a leak, not a loss
		expect(await rig.backups.sweepScratch()).toEqual([]);
		expect(await poolNames(th.box.vm)).toContain(
			"neo-backup-aaaaaaaaaaaa-vda.qcow2",
		);
		expect(await poolNames(th.box.vm)).toContain("other-disk.qcow2");
	});
});

describe("not enough room", () => {
	test("on box 2 (the scratch copy of a running machine): refused with what is needed and what is free, before anything is copied", async () => {
		await setup();
		await th.box.vm.power(NAME, "start");
		// box 2 keeps nearly all of its pool free by a reserve of 99 %: the copy of the disk does not fit
		const guard = createDiskGuard({
			driver: th.composite as never,
			reservePercent: () => 99,
		});
		rig.dispose();
		rig = await makeRig({
			vm: th.composite as never,
			guard,
			boxName: () => "box 2",
		});
		const error = await rig.backups.run({ name: NAME, target: TARGET }).then(
			() => null,
			(e: unknown) => e as Error,
		);
		expect(error).toMatchObject({ code: "CONFLICT" });
		expect(error?.message).toMatch(/box 2/);
		expect(error?.message).toMatch(/GB needed/);
		expect(error?.message).toMatch(/GB free/);
		expect(rig.jobs.list({}).filter((j) => j.kind === "vm.backup")).toEqual([]);
	});

	test("on box 1 (the staging folder): refused with the room needed and free, never saved unencrypted instead", async () => {
		await setup({ restic: true });
		rig.world.stagingFree = 1000;
		const error = await rig.backups.run({ name: NAME }).then(
			() => null,
			(e: unknown) => e as Error,
		);
		expect(error).toMatchObject({ code: "CONFLICT" });
		expect(error?.message).toMatch(
			/needs about .* free in neod's staging folder/,
		);
		expect(error?.message).toMatch(/not saved unencrypted/);
		expect(rig.jobs.list({}).filter((j) => j.kind === "vm.backup")).toEqual([]);
	});
});

describe("schedules of a machine on box 2", () => {
	beforeEach(() => setup());
	const DAY = 24 * 3_600_000;

	test("a box that is away makes a missed run: no failed row, no start; it runs when the box is back the same day, not a day late", async () => {
		// the schedule is saved at 03:30 on a Thursday: its next time is the Thursday after
		await rig.backups.setSchedule(
			NAME,
			{
				enabled: true,
				at: "03:00",
				days: ["thu"],
				target: TARGET,
				encryptFirmware: false,
				excludeDisks: [],
			},
			{ daily: 7, weekly: 4, monthly: 6 },
		);
		const kind = rig.backups.machineKind();
		rig.now.value += 7 * DAY + 3_600_000;
		expect((await kind.due(rig.now.value)).map((s) => s.kind)).toEqual([
			"machine",
		]);
		th.box.setAway(true);
		await new Promise((r) => setTimeout(r, 100));
		await rig.machines.refresh();
		expect(await kind.due(rig.now.value)).toEqual([]);
		expect(rig.backups.store.byMachine(uuid, 5)).toEqual([]);
		// back within the day: due again, and nothing was recorded as failed meanwhile
		th.box.setAway(false);
		await new Promise((r) => setTimeout(r, 200));
		await rig.machines.refresh();
		expect((await kind.due(rig.now.value)).length).toBe(1);
		// back the next day: the planned time has passed a day ago, it is a missed run
		rig.now.value += DAY;
		expect(await kind.due(rig.now.value)).toEqual([]);
	});

	test("a start that finds the box away between 'due' and the run is a missed run, not a failed one", async () => {
		await rig.backups.setSchedule(
			NAME,
			{
				enabled: true,
				at: "03:00",
				days: ["thu"],
				target: TARGET,
				encryptFirmware: false,
				excludeDisks: [],
			},
			{ daily: 7, weekly: 4, monthly: 6 },
		);
		const kind = rig.backups.machineKind();
		const subject = { kind: "machine" as const, uuid };
		th.box.setAway(true);
		await new Promise((r) => setTimeout(r, 100));
		await rig.machines.refresh();
		const error = await kind.start(subject).then(
			() => null,
			(e: unknown) => e,
		);
		expect(error).toMatchObject({ code: "UNAVAILABLE" });
		kind.failed?.(subject, error);
		expect(rig.backups.store.byMachine(uuid, 5)).toEqual([]);
	});
});

describe("a second machine on box 2 that cannot be read (review I-2)", () => {
	beforeEach(async () => {
		bh = boxHelper();
		th = await startTestHost([NAME, "broken"], undefined, bh.helper);
		uuid = (await th.box.vm.get(NAME))?.id as string;
		bh.state.set(uuid, { nvram: NVRAM, tpm: TPM }, NAME);
		rig = await makeRig({
			vm: th.composite as never,
			boxName: () => "box 2",
		});
		await rig.machines.refresh();
		const real = th.box.vm.definitions.bind(th.box.vm);
		th.box.vm.definitions = async (name: string) => {
			if (name === "broken")
				throw new NeoError("UNAVAILABLE", "libvirt is busy");
			return await real(name);
		};
	});

	test("the backup of a running machine still succeeds and its scratch copy is removed", async () => {
		await th.box.vm.power(NAME, "start");
		const { view } = await backup();
		expect(view.state, view.message).toBe("succeeded");
		expect(
			(await poolNames(th.box.vm)).filter((n) => /^neo-backup/.test(n)),
		).toEqual([]);
	});

	test("a scratch copy that a finished job left is removed by the sweep, and nothing else of the pool is touched", async () => {
		const first = await rig.backups.run({ name: NAME, target: TARGET });
		await finished(rig.jobs, first.jobId);
		const mine = `neo-backup-${first.jobId}-vda.qcow2`;
		await th.box.vm.createVolume("neo-vms", mine, 1 << 20, "qcow2");
		// a volume that only looks like one is not a scratch copy: it is not removed while a machine cannot be read
		await th.box.vm.createVolume("neo-vms", `${mine}.old`, 1 << 20, "qcow2");
		const removed = await rig.backups.sweepScratch();
		expect(removed).toContain(mine);
		const names = await poolNames(th.box.vm);
		expect(names).not.toContain(mine);
		expect(names).toContain(`${mine}.old`);
		expect(names).toContain(`${NAME}-disk0.qcow2`);
	});
});

describe("a raw disk of box 2 that is mostly empty (review I-3)", () => {
	beforeEach(() => setup());

	test("arrives on box 1 as a sparse file of the same length, so that the room it takes is the room it takes on box 2", async () => {
		await th.box.vm.createVolume(
			"neo-vms",
			"raw-disk.img",
			32 * 2 ** 20,
			"raw",
		);
		const file = join(rig.base, "raw-disk.copy");
		await th.box.driver.downloadVolume("neo-vms", "raw-disk.img", file);
		const info = statSync(file);
		expect(info.size).toBe(32 * 2 ** 20);
		// 32 MiB of zeros take (next to) nothing; a copy that wrote every byte would take them all
		expect(info.blocks * 512).toBeLessThan(2 ** 20);
	});
});
