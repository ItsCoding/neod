import { Readable } from "node:stream";
import { qcow2Header } from "@neo/host";
import type { BoxId } from "@neo/shared";
import { AttentionItem, NeoError } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { startTestHost, type TestHost } from "../agent/test-rig.js";
import { permissiveGuard } from "../machines/guard.js";
import { createMachineDriver } from "./items/drivers/machine.js";
import { finished, makeRig, type Rig } from "./test-rig.js";

// Which route a VM backup into the repository takes, the room it asks for, and what happens to the layers a backup left behind.

const WIN = "win11-desktop";
const HAOS = "haos";
const GIB = 2 ** 30;
const nvramState = Buffer.from("NVRAM-VARS").toString("base64");

let rig: Rig;
afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
	rig.dispose();
});

async function setup(opts: Parameters<typeof makeRig>[0] = {}) {
	rig = await makeRig({ restic: true, ...opts });
	for (const name of [WIN, HAOS]) {
		const detail = await rig.vm.get(name);
		rig.helper.setFirmware(detail?.id ?? "", { nvram: nvramState, tpm: [] });
	}
	// the seeded win11 has a snapshot of its own, which keeps a machine on the copy route
	for (const s of await rig.vm.snapshots(WIN))
		await rig.vm.deleteSnapshot(WIN, s.name);
	await rig.machines.refresh();
}

/** The params of the backup jobs started from here on. */
function jobParams() {
	const seen: Record<string, unknown>[] = [];
	const start = rig.jobs.start.bind(rig.jobs);
	vi.spyOn(rig.jobs, "start").mockImplementation(
		async (kind, params, ...rest) => {
			if (kind === "vm.backup") seen.push(params as Record<string, unknown>);
			return start(kind, params as never, ...(rest as []));
		},
	);
	return seen;
}

async function backup(name: string) {
	const started = await rig.backups.run({ name });
	const view = await finished(rig.jobs, started.jobId);
	return {
		...started,
		view,
		row: () => rig.backups.store.get(started.backupId),
	};
}

/** A guard that lets everything through and notes what it was asked for. */
function notingGuard() {
	const asked: number[] = [];
	return {
		asked,
		guard: {
			...permissiveGuard,
			check: async (input: Parameters<typeof permissiveGuard.check>[0]) => {
				asked.push(input.bytes);
				return permissiveGuard.check(input);
			},
		},
	};
}

/** A layer as a killed job leaves it, on the machine's disks. */
async function leaveLayer(name: string, id = "deadbeef0000") {
	const detail = await rig.vm.get(name);
	await rig.vm.beginBackupSnapshot(
		name,
		id,
		(detail?.disks ?? []).map((d) => d.target),
	);
}
const layers = () => rig.vm.backupOverlays();
const items = () => rig.backups.attention().map((i) => i.id);

describe("the route", () => {
	test("a running qcow2 machine is read in place: the pool is asked for twice the budget, and the row keeps the parts", async () => {
		const g = notingGuard();
		await setup({ guard: g.guard });
		const params = jobParams();
		const made = await backup(WIN);
		expect(made.view.state).toBe("succeeded");
		// 5 % of 160 GiB
		expect(params[0]).toMatchObject({ route: "stream", budgetBytes: 8 * GIB });
		expect(g.asked).toEqual([16 * GIB]);
		expect(made.row()).toMatchObject({
			state: "succeeded",
			message: null,
			consistent: "crash-consistent",
		});
		expect(made.row()?.diskSnapshots).toHaveLength(1);
	});

	test("a small machine asks for at least 2 GiB of budget", async () => {
		const g = notingGuard();
		await setup({ guard: g.guard });
		await rig.vm.power(HAOS, "start");
		await rig.machines.refresh();
		const params = jobParams();
		await backup(HAOS);
		expect(params[0]).toMatchObject({ route: "stream", budgetBytes: 2 * GIB });
		expect(g.asked).toEqual([4 * GIB]);
	});

	test("staging needs room for the head only, not for the disks", async () => {
		await setup();
		rig.world.stagingFree = GIB;
		expect((await backup(WIN)).view.state).toBe("succeeded");
		rig.world.stagingFree = GIB / 8;
		await expect(rig.backups.run({ name: WIN })).rejects.toThrow(
			"This backup needs about 0.3 GiB free in neod's staging folder; 0.1 GiB are free. Free up space and try again: it is not saved unencrypted instead.",
		);
	});

	test("a pool without room refuses with what the machine writes meanwhile, and nothing is started", async () => {
		await setup({
			guard: {
				...permissiveGuard,
				check: async () => {
					throw new NeoError("CONFLICT", "Only 3 GiB are free in neo-vms.");
				},
			},
		});
		await expect(rig.backups.run({ name: WIN })).rejects.toThrow(
			"This backup needs about 16.0 GiB free on the disk that holds the VM pool, for what win11-desktop writes while its disks are read (the copy itself needs no room on this host). Only 3 GiB are free in neo-vms.",
		);
		expect(rig.backups.list()).toEqual([]);
	});

	test("a stopped machine is read in place without asking the pool for anything", async () => {
		const g = notingGuard();
		await setup({ guard: g.guard });
		const params = jobParams();
		const made = await backup(HAOS);
		expect(made.view.state).toBe("succeeded");
		expect(params[0]).toMatchObject({ route: "stream" });
		expect(params[0]).not.toHaveProperty("budgetBytes");
		expect(g.asked).toEqual([]);
		expect(made.row()?.consistent).toBe("stopped");
	});

	test("a machine with a snapshot of its own is copied the old way, with the reason on its row and the old preflight", async () => {
		await setup();
		await rig.vm.power(WIN, "forceOff");
		await rig.vm.createSnapshot(WIN, {
			snapshot: "mine",
			description: "",
			memory: false,
		});
		await rig.vm.power(WIN, "start");
		await rig.machines.refresh();
		const params = jobParams();
		const made = await backup(WIN);
		expect(made.view.state).toBe("succeeded");
		expect(params[0]).not.toHaveProperty("route");
		expect(made.row()?.message).toMatch(
			/^Copied the old way \(needs a full copy on this host\): win11-desktop has snapshots of its own/,
		);
		// and the history shows it under the run
		const driver = createMachineDriver({
			backups: rig.backups,
			clock: () => 0,
		});
		expect(driver.runs({ limit: 5 })[0]).toMatchObject({
			result: "succeeded",
			error: made.row()?.message,
		});
		// short of room: the old refusal, and never a plain folder
		rig.world.stagingFree = GIB;
		await expect(
			rig.backups.run({
				name: WIN,
				target: { mount: "nas", folder: "neo-backups/vms" },
			}),
		).rejects.toThrow(
			/This backup needs about .* it is not saved unencrypted instead/,
		);
		expect(rig.backups.list().map((b) => b.format)).toEqual(["restic"]);
	});

	test("a stopped machine with a raw disk is copied the old way", async () => {
		await setup();
		const real = rig.vm.get.bind(rig.vm);
		vi.spyOn(rig.vm, "get").mockImplementation(async (name) => {
			const detail = await real(name);
			return detail && name === HAOS
				? {
						...detail,
						disks: detail.disks.map((d) => ({ ...d, format: "raw" as const })),
					}
				: detail;
		});
		const params = jobParams();
		const made = await backup(HAOS);
		expect(params[0]).not.toHaveProperty("route");
		expect(made.row()?.message).toBe(
			"Copied the old way (needs a full copy on this host): the disk vda of haos is not a qcow2 image in neod's machine storage",
		);
	});

	test("a disk outside the machine storage refuses the backup before anything starts, and says what to do", async () => {
		await setup();
		const real = rig.vm.get.bind(rig.vm);
		vi.spyOn(rig.vm, "get").mockImplementation(async (name) => {
			const detail = await real(name);
			const disks = detail?.disks ?? [];
			return detail && name === HAOS
				? {
						...detail,
						disks: disks.map((d) => ({
							...d,
							pool: null,
							volume: null,
							path: "/mnt/ssd/haos.qcow2",
						})),
					}
				: detail;
		});
		const params = jobParams();
		await expect(rig.backups.run({ name: HAOS })).rejects.toThrow(
			"The disk vda of haos cannot be backed up: it lies at /mnt/ssd/haos.qcow2, outside neod's machine storage. Move it to /var/lib/libvirt/images/neo-vms and point the machine at it there, or leave this disk out of the backup.",
		);
		expect(params).toEqual([]);
		expect(rig.backups.list()).toEqual([]);
	});

	test("the folder route is as before", async () => {
		await setup();
		rig.world.repo = "unset";
		const params = jobParams();
		const started = await rig.backups.run({
			name: WIN,
			target: { mount: "nas", folder: "neo-backups/vms" },
		});
		await finished(rig.jobs, started.jobId);
		expect(params[0]).not.toHaveProperty("route");
		expect(rig.backups.get(started.backupId).message).toBeNull();
	});
});

describe("a disk that is not whole by itself", () => {
	const headerOf = async (name: string, head: Buffer) => {
		const detail = await rig.vm.get(name);
		const volume = detail?.disks.find((d) => !d.readonly)?.volume as string;
		await rig.vm.writeVolume(
			"neo-vms",
			volume,
			head.length,
			Readable.from([head]),
		);
	};

	test.each([
		["a base image", { backing: "cloud.qcow2" }, "it needs a backing file"],
		[
			"an external data file",
			{ dataFile: "disk.raw" },
			"it keeps its data in another file",
		],
		[
			"a size above the limit",
			{ sizeBytes: 2 ** 50 },
			"it claims a size that is larger than allowed",
		],
	])(
		"a running machine with %s is copied the old way, as before",
		async (_what, header, why) => {
			await setup();
			await headerOf(WIN, qcow2Header(header));
			const params = jobParams();
			const made = await backup(WIN);
			expect(made.view.state).toBe("succeeded");
			expect(params[0]).not.toHaveProperty("route");
			expect(made.row()?.message).toBe(
				`Copied the old way (needs a full copy on this host): The disk vda of win11-desktop cannot be backed up this way: ${why}`,
			);
		},
	);

	test("a stopped machine is refused: its copy could never be restored", async () => {
		await setup();
		await headerOf(HAOS, qcow2Header({ backing: "cloud.qcow2" }));
		const made = await backup(HAOS);
		expect(made.view.state).toBe("failed");
		expect(made.row()?.message).toContain("it needs a backing file");
	});
});

describe("layers a backup left behind", () => {
	test("a machine still on one is refused, and the merge starts at once", async () => {
		await setup();
		await leaveLayer(WIN);
		await rig.machines.refresh();
		await expect(rig.backups.run({ name: WIN })).rejects.toThrow(
			"The last backup of win11-desktop left its working layer in place; neod merges it first. Try again in a few minutes",
		);
		await vi.waitFor(async () => expect(await layers()).toEqual([]));
		expect((await backup(WIN)).view.state).toBe("succeeded");
	});

	test("the machine is not exported, moved or restored over meanwhile", async () => {
		await setup();
		await leaveLayer(WIN);
		for (const op of ["export", "move", "restore"] as const)
			await expect(rig.machines.hold(WIN, op)).rejects.toThrow(
				"still runs on the working layer of a backup",
			);
		// and a refused hold holds nothing
		(await rig.machines.hold(WIN, "backup"))();
	});

	test("the start merges them, without the server waiting for it", async () => {
		await setup();
		await leaveLayer(WIN);
		await rig.backups.start();
		await vi.waitFor(async () => expect(await layers()).toEqual([]));
		expect(rig.info.map((i) => i.message)).toContain(
			"a backup layer that was left behind was merged",
		);
	});

	// at a shutdown neod is stopped before libvirt: a merge it starts then would be cut, with libvirt-guests next
	test("once neod is stopping it merges nothing more; the next start does", async () => {
		await setup();
		await leaveLayer(WIN);
		rig.backups.stopMerging();
		await rig.backups.recoverOverlays();
		expect(await layers()).not.toEqual([]);
		await rig.backups.start();
		await vi.waitFor(async () => expect(await layers()).toEqual([]));
	});

	// preClose comes while a round is under way: what that round has not begun is left too
	test("a stop while one merge runs leaves the next layer to the next start", async () => {
		await setup();
		await rig.vm.power(HAOS, "start");
		await rig.machines.refresh();
		await leaveLayer(WIN);
		await leaveLayer(HAOS, "deadbeef0001");
		const merge = rig.vm.endBackupSnapshot.bind(rig.vm);
		const end = vi
			.spyOn(rig.vm, "endBackupSnapshot")
			.mockImplementation(async (...args) => {
				rig.backups.stopMerging();
				return merge(...args);
			});
		await rig.backups.recoverOverlays();
		expect(end).toHaveBeenCalledTimes(1);
		const left = new Set((await layers()).map((l) => l.machine));
		expect(left.size).toBe(1);
		end.mockRestore();
		await rig.backups.start();
		await vi.waitFor(async () => expect(await layers()).toEqual([]));
	});

	test("a stop that arrives while the machine is being taken starts no merge and lets the machine go", async () => {
		await setup();
		await leaveLayer(WIN);
		const end = vi.spyOn(rig.vm, "endBackupSnapshot");
		const hold = rig.machines.hold.bind(rig.machines);
		vi.spyOn(rig.machines, "hold").mockImplementationOnce(async (name, op) => {
			const release = await hold(name, op);
			rig.backups.stopMerging();
			return release;
		});
		await rig.backups.recoverOverlays();
		expect(end).not.toHaveBeenCalled();
		(await rig.machines.hold(WIN, "backup"))();
		await rig.backups.start();
		await vi.waitFor(async () => expect(await layers()).toEqual([]));
	});

	// the backup's job is a unit of its own: it outlives neod, and its layer stays its own
	test("a stop while a backup holds its layer merges nothing, and the next start leaves it to the job", async () => {
		await setup();
		let go!: () => void;
		const held = new Promise<void>((resolve) => {
			go = resolve;
		});
		const merge = rig.vm.endBackupSnapshot.bind(rig.vm);
		// the job's own merge waits: it has its layer on the disks until then
		const end = vi
			.spyOn(rig.vm, "endBackupSnapshot")
			.mockImplementationOnce(async (...args) => {
				await held;
				return merge(...args);
			});
		const started = await rig.backups.run({ name: WIN });
		await vi.waitFor(() => expect(end).toHaveBeenCalledTimes(1));
		const before = await layers();
		expect(before).not.toEqual([]);

		rig.backups.stop();
		await rig.backups.recoverOverlays();
		await rig.backups.start();
		await rig.backups.recoverOverlays();
		expect(end).toHaveBeenCalledTimes(1);
		expect(await layers()).toEqual(before);

		go();
		expect((await finished(rig.jobs, started.jobId)).state).toBe("succeeded");
		await vi.waitFor(() =>
			expect(rig.backups.store.get(started.backupId)?.state).toBe("succeeded"),
		);
		expect(await layers()).toEqual([]);
		expect(end).toHaveBeenCalledTimes(1);
	});

	test("a merge that fails is on Home until a later one succeeds, and backups of the machine wait", async () => {
		await setup();
		await leaveLayer(WIN);
		const end = vi
			.spyOn(rig.vm, "endBackupSnapshot")
			.mockRejectedValue(new Error("block job failed."));
		await rig.backups.recoverOverlays();
		expect(rig.backups.attention()).toContainEqual({
			id: "vm-backup-merge-pending:win11-desktop",
			level: "warn",
			title: "neod could not merge the backup layer of win11-desktop",
			detail:
				"block job failed. neod tries again every hour; until then backups of this machine wait",
			href: "/backups",
		});
		await expect(rig.backups.run({ name: WIN })).rejects.toThrow(
			"left its working layer in place",
		);
		end.mockRestore();
		await rig.backups.recoverOverlays();
		expect(items()).not.toContain("vm-backup-merge-pending:win11-desktop");
		expect(await layers()).toEqual([]);
	});

	test("Home keeps a long reason whole: its commands are copied from there", async () => {
		await setup();
		await leaveLayer(WIN);
		const command = `"sudo virsh -c qemu:///system snapshot-delete m${"a".repeat(63)} NAME --metadata"`;
		const reason = `${"x".repeat(900 - command.length)}${command}`;
		vi.spyOn(rig.vm, "endBackupSnapshot").mockRejectedValue(new Error(reason));
		await rig.backups.recoverOverlays();
		const item = rig.backups
			.attention()
			.find((i) => i.id === "vm-backup-merge-pending:win11-desktop");
		expect(item?.detail).toContain(reason);
		// the router checks every item it sends: one that is too long would take the whole list with it
		expect(AttentionItem.parse(item).detail).toBe(item?.detail);
	});

	test("the hourly round looks again", async () => {
		await setup();
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		await rig.backups.start();
		await leaveLayer(WIN);
		await vi.advanceTimersByTimeAsync(3_600_000);
		vi.useRealTimers();
		await vi.waitFor(async () => expect(await layers()).toEqual([]));
	});

	test("a backup that fails and leaves its layer is merged right away", async () => {
		await setup();
		// the job's own merge fails once: the recovery that follows the failed row mends it
		const end = vi
			.spyOn(rig.vm, "endBackupSnapshot")
			.mockRejectedValueOnce(new Error("busy"));
		const made = await backup(WIN);
		expect(made.view.state).toBe("failed");
		await vi.waitFor(async () => expect(await layers()).toEqual([]));
		expect(end).toHaveBeenCalledTimes(2);
	});

	test("is looked for before a backup into a plain folder too", async () => {
		await setup();
		rig.world.repo = "unset";
		await leaveLayer(WIN);
		await expect(
			rig.backups.run({
				name: WIN,
				target: { mount: "nas", folder: "neo-backups/vms" },
			}),
		).rejects.toThrow("left its working layer in place");
		await vi.waitFor(async () => expect(await layers()).toEqual([]));
	});

	const STRAY = "gone-disk0.neo-bk-deadbeef0000.qcow2";

	test("that no machine uses goes only an hour after it was first found so", async () => {
		await setup();
		await rig.vm.createVolume("neo-vms", STRAY, GIB, "qcow2");
		await rig.backups.recoverOverlays();
		await rig.backups.recoverOverlays();
		expect(await layers()).toHaveLength(1);
		rig.now.value += 3_600_000;
		await rig.backups.recoverOverlays();
		expect(await layers()).toEqual([]);
	});

	test("that no machine uses and that holds data is kept, and Home says so", async () => {
		await setup();
		await rig.vm.createVolume("neo-vms", STRAY, GIB, "qcow2");
		const remove = vi
			.spyOn(rig.vm, "removeBackupLayer")
			.mockResolvedValue("data");
		await rig.backups.recoverOverlays();
		expect(rig.backups.attention()).toContainEqual({
			id: `vm-backup-layer-kept:${STRAY}`,
			level: "warn",
			title: "A backup layer no machine uses holds data",
			detail: `${STRAY} in the machine pool holds what was written during a backup, and no machine uses it. Often it was merged already, but neod cannot tell, so it keeps it. Do not delete it. If something you made while that backup ran is missing, shut down the machine whose disk the file name starts with, so that its disk changes no further, and get help before you do anything with the file`,
			href: "/backups",
		});
		// no way to lose the only copy of anything is offered
		expect(
			rig.backups
				.attention()
				.map((i) => i.detail)
				.join(" "),
		).not.toMatch(/vol-delete|virsh|\brm\b|remove it/i);
		remove.mockResolvedValue("used");
		await rig.backups.recoverOverlays();
		expect(items()).not.toContain(`vm-backup-layer-kept:${STRAY}`);
	});

	test("is not called unused while a machine's files cannot all be read", async () => {
		await setup();
		await rig.vm.createVolume("neo-vms", STRAY, GIB, "qcow2");
		const remove = vi
			.spyOn(rig.vm, "removeBackupLayer")
			.mockResolvedValue({ unread: ["own-box", "other box"] });
		await rig.backups.recoverOverlays();
		expect(rig.backups.attention()).toContainEqual({
			id: `vm-backup-layer-unread:${STRAY}`,
			level: "warn",
			title: "A backup layer is kept: neod cannot read all disk files",
			detail: `neod cannot follow the disk files of own-box, other box to their end, so it cannot tell whether ${STRAY} is in use, and keeps it. Do not delete it. neod looks again every hour, and this warning goes once it can follow those files; a disk file in a folder that is no libvirt storage pool can be the reason. If something you made while that backup ran is missing, shut down the machine whose disk the file name starts with, so that its disk changes no further, and get help before you do anything with the file`,
			href: "/backups",
		});
		expect(items()).not.toContain(`vm-backup-layer-kept:${STRAY}`);
		remove.mockResolvedValue("used");
		await rig.backups.recoverOverlays();
		expect(items()).not.toContain(`vm-backup-layer-unread:${STRAY}`);
	});

	test("are looked for again after a minute when libvirt could not say", async () => {
		await setup();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const look = vi
			.spyOn(rig.vm, "backupOverlays")
			.mockRejectedValueOnce(new NeoError("UNAVAILABLE", "libvirt is away"));
		await rig.backups.recoverOverlays();
		expect(look).toHaveBeenCalledTimes(1);
		// a machine may sit on a layer that nobody looks for: said on Home, not only in the log
		expect(rig.backups.attention()).toContainEqual(
			expect.objectContaining({
				id: "vm-backup-layers-unknown",
				detail:
					"neod could not ask which machines still run on a backup's working layer. Nothing was changed, and it asks again every minute. If this message stays, restart the server. If it is still there after that, this is what is broken: libvirt is away",
			}),
		);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(look).toHaveBeenCalledTimes(2);
		expect(items()).not.toContain("vm-backup-layers-unknown");
	});

	test("a backup that still runs after a restart of neod keeps its machine", async () => {
		await setup();
		let go!: () => void;
		rig.gate.wait = new Promise<void>((resolve) => {
			go = resolve;
		});
		const started = await rig.backups.run({ name: WIN });
		const hold = vi.spyOn(rig.machines, "hold");
		// what the start of a new neod does with a row that is still running: the machine is busy for this server already, so
		// the hold is looked at through the call
		await rig.backups.reconcile();
		expect(hold).toHaveBeenCalledWith(WIN, "backup");
		go();
		await finished(rig.jobs, started.jobId);
		rig.gate.wait = null;
	});
});

describe("a machine of another box", () => {
	let th: TestHost;
	afterEach(async () => {
		await th?.stop();
	});

	// the running ones and those that are still copied: `box-stream.test.ts`
	test("is read where its disks lie, on that box", async () => {
		th = await startTestHost(["box-vm-1"], undefined, {
			async call(op) {
				return op === "vm.firmware.read"
					? { nvram: null, tpm: null, skipped: [] }
					: { ok: true };
			},
		});
		rig = await makeRig({
			restic: true,
			vm: th.composite as never,
			boxName: (_: BoxId) => "box 2",
		});
		await rig.machines.refresh();
		const params = jobParams();
		const made = await backup("box-vm-1");
		expect(made.view.state).toBe("succeeded");
		expect(params[0]).toMatchObject({ route: "stream", box: th.box.id });
		expect(made.row()?.message).toBeNull();
	});
});
