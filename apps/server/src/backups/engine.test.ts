import { randomBytes } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createMockVm } from "@neo/host";
import { BackupManifest, NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { writeLayout } from "../storage/layout.js";
import { backupFirmwareKey, keyFingerprint, openFirmware } from "./key.js";
import { finished, makeRig, type Rig } from "./test-rig.js";

const WIN = "win11-desktop";
const WIN_UUID = "6f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0a02";
const HAOS = "haos";
const TARGET = { mount: "nas", folder: "neo-backups/vms" } as const;
const tpmState = [
	{
		name: "tpm2-00.permall",
		data: Buffer.from("SEALED-KEYS").toString("base64"),
	},
];
const nvramState = Buffer.from("NVRAM-VARS").toString("base64");

let rig: Rig;
const dataKey = randomBytes(32);

const mode = (path: string) => statSync(path).mode & 0o777;
const folderOf = (path: string) => join(rig.base, "mnt", "nas", path);

async function backup(
	name = WIN,
	over: Record<string, unknown> = {},
): Promise<{
	id: string;
	dir: string;
	view: Awaited<ReturnType<typeof finished>>;
}> {
	const started = await rig.backups.run({ name, target: TARGET, ...over });
	const view = await finished(rig.jobs, started.jobId);
	return {
		id: started.backupId,
		dir: folderOf(rig.backups.get(started.backupId).path),
		view,
	};
}

beforeEach(async () => {
	rig = await makeRig({ dataKey });
	rig.helper.setFirmware(WIN_UUID, { nvram: nvramState, tpm: tpmState });
});
afterEach(() => rig.dispose());

describe("a backup of a running machine", () => {
	test("is laid out as <folder>/<machine>-<uuid8>/<utc time>, modes 0600 and 0700, with a manifest and SHA256SUMS", async () => {
		const { id, dir, view } = await backup();
		expect(view.state).toBe("succeeded");
		const row = rig.backups.get(id);
		expect(row.state).toBe("succeeded");
		expect(row.path).toBe(
			"neo-backups/vms/win11-desktop-6f1d1c52/20261105-033000",
		);
		expect(readdirSync(dir).sort()).toEqual([
			"SHA256SUMS",
			"domain.xml",
			"manifest.json",
			"nvram.qcow2",
			"tpm",
			"vda.qcow2",
		]);
		for (const file of [
			"SHA256SUMS",
			"domain.xml",
			"manifest.json",
			"nvram.qcow2",
			"vda.qcow2",
			"tpm/tpm2-00.permall",
		])
			expect(mode(join(dir, file)), file).toBe(0o600);
		for (const directory of [
			dir,
			join(dir, "tpm"),
			join(dir, ".."),
			join(dir, "../.."),
		])
			expect(mode(directory), directory).toBe(0o700);
		const manifest = BackupManifest.parse(
			JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")),
		);
		expect(manifest.machine.uuid).toBe(WIN_UUID);
		expect(manifest.consistent).toBe("crash-consistent");
		expect(manifest.disks[0]).toMatchObject({
			target: "vda",
			pool: "neo-vms",
			format: "qcow2",
		});
		expect(manifest.excluded).toEqual([]);
		expect(readFileSync(join(dir, "tpm/tpm2-00.permall"), "utf8")).toBe(
			"SEALED-KEYS",
		);
		expect(manifest.firmwareEncrypted).toBe(false);
	});

	test("the pool scratch copy is gone and the partial folder was renamed", async () => {
		const { dir } = await backup();
		const scratch = (await rig.vm.volumes("neo-vms")).filter((v) =>
			v.name.startsWith("neo-backup-"),
		);
		expect(scratch).toEqual([]);
		expect(
			readdirSync(join(dir, "..")).filter((n) => n.startsWith(".partial-")),
		).toEqual([]);
	});

	test("the firmware state is read right after the copy point, before the disk is moved out", async () => {
		const order: string[] = [];
		const download = rig.vm.downloadVolume.bind(rig.vm);
		rig.vm.downloadVolume = async (...args) => {
			order.push("download");
			return download(...args);
		};
		const call = rig.helper.call.bind(rig.helper);
		rig.helper.call = (async (op: string, args: never) => {
			if (op === "vm.firmware.read") order.push("firmware");
			return call(op as never, args);
		}) as never;
		await backup();
		expect(order).toEqual(["firmware", "download"]);
	});

	test("the machine is held against power and hardware changes while the job runs", async () => {
		let release: () => void = () => {};
		rig.gate.wait = new Promise((resolve) => {
			release = resolve;
		});
		const started = await rig.backups.run({ name: WIN, target: TARGET });
		expect(rig.machines.list().find((m) => m.name === WIN)?.busy?.op).toBe(
			"backup",
		);
		await expect(
			rig.machines.power(WIN, "forceOff", crypto.randomUUID()),
		).rejects.toThrow(/busy|backup/i);
		release();
		await finished(rig.jobs, started.jobId);
		await vi.waitFor(() =>
			expect(rig.machines.list().find((m) => m.name === WIN)?.busy).toBeNull(),
		);
	});

	test("verify passes, a corrupted byte fails it, delete removes the folder and the row", async () => {
		const { id, dir } = await backup();
		const ok = await rig.backups.verify(id);
		expect((await finished(rig.jobs, ok.jobId)).state).toBe("succeeded");
		expect(rig.backups.get(id).verifiedAt).not.toBeNull();
		writeFileSync(join(dir, "tpm/tpm2-00.permall"), "SEALED-KEYZ");
		const bad = await rig.backups.verify(id);
		const view = await finished(rig.jobs, bad.jobId);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/tpm\/tpm2-00\.permall: checksum differs/);
		await rig.backups.delete(id);
		expect(existsSync(dir)).toBe(false);
		expect(() => rig.backups.get(id)).toThrow(NeoError);
	});
});

describe("a backup of a stopped machine", () => {
	test("is marked stopped and copies the volume", async () => {
		const { dir } = await backup(HAOS);
		const manifest = BackupManifest.parse(
			JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")),
		);
		expect(manifest.consistent).toBe("stopped");
		expect(manifest.machine.name).toBe(HAOS);
		expect(existsSync(join(dir, "vda.qcow2"))).toBe(true);
	});
});

// neo.service sees a share that was mounted before it started as read-only: nothing is written into a share from the
// server itself, folders are made and removed by job units (they start from the host's mount namespace).
describe("writes into the share run in jobs", () => {
	const kindsOf = (kind: "vm.backup.folder" | "vm.backup.prune") =>
		rig.jobs.list({ kind });

	test("the first backup of a machine makes its folders in a vm.backup.folder job, the second does not", async () => {
		await backup();
		const first = kindsOf("vm.backup.folder");
		expect(first).toHaveLength(1);
		expect(first[0]?.state).toBe("succeeded");
		expect(first[0]?.target).toBe("win11-desktop-6f1d1c52");
		rig.now.value += 3_600_000;
		await backup();
		expect(kindsOf("vm.backup.folder")).toHaveLength(1);
	});

	test("delete removes the folder in a vm.backup.prune job and keeps its neighbours", async () => {
		const only = await backup();
		const neighbour = join(dirname(only.dir), "20200101-000000");
		mkdirSync(neighbour);
		const start = vi.spyOn(rig.jobs, "start");
		await rig.backups.delete(only.id);
		expect(start).toHaveBeenCalledWith(
			"vm.backup.prune",
			expect.objectContaining({
				dir: dirname(only.dir),
				remove: ["20261105-033000"],
			}),
		);
		expect(existsSync(only.dir)).toBe(false);
		expect(existsSync(neighbour)).toBe(true);
		expect(() => rig.backups.get(only.id)).toThrow(NeoError);
	});

	test.skipIf(process.getuid?.() === 0)(
		"a folder job that fails fails the start with the reason, and nothing is held",
		async () => {
			const share = join(rig.base, "mnt", "nas");
			chmodSync(share, 0o500);
			try {
				await expect(
					rig.backups.run({ name: WIN, target: TARGET }),
				).rejects.toMatchObject({
					code: "UNAVAILABLE",
					message: expect.stringMatching(/could not be written to/),
				});
			} finally {
				chmodSync(share, 0o700);
			}
			expect(rig.backups.list().filter((b) => b.state === "running")).toEqual(
				[],
			);
			// Once the share can be written again the same request goes through.
			const { view } = await backup();
			expect(view.state).toBe("succeeded");
		},
	);

	test("a job that never ends is cancelled and the share counts as not answering", async () => {
		rig.backups.deps.folderJobMs = 50;
		const start = vi.spyOn(rig.jobs, "start").mockResolvedValue({
			id: "stuckjob0001",
		} as never);
		vi.spyOn(rig.jobs, "watch").mockReturnValue(() => {});
		const cancel = vi.spyOn(rig.jobs, "cancel").mockResolvedValue();
		await expect(
			rig.backups.run({ name: WIN, target: TARGET }),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: "The NAS share nas did not answer",
		});
		expect(start).toHaveBeenCalledWith(
			"vm.backup.folder",
			expect.objectContaining({
				rel: "neo-backups/vms/win11-desktop-6f1d1c52",
			}),
		);
		expect(cancel).toHaveBeenCalledWith("stuckjob0001");
	});
});

describe("failures", () => {
	test("a failed copy removes the scratch file and the partial folder and marks the row failed", async () => {
		rig.vm.downloadVolume = async () => {
			throw new NeoError("UNAVAILABLE", "the share went away");
		};
		const started = await rig.backups.run({ name: WIN, target: TARGET });
		const view = await finished(rig.jobs, started.jobId);
		expect(view.state).toBe("failed");
		const row = rig.backups.get(started.backupId);
		expect(row.state).toBe("failed");
		expect(row.message).toMatch(/share went away/);
		const machineDir = folderOf("neo-backups/vms/win11-desktop-6f1d1c52");
		expect(readdirSync(machineDir)).toEqual([]);
		expect(
			(await rig.vm.volumes("neo-vms")).filter((v) =>
				v.name.startsWith("neo-backup-"),
			),
		).toEqual([]);
	});

	test("a share that does not answer refuses before anything is held or written", async () => {
		rig.helper.setMountState("nas", "stalled", "no answer");
		await expect(
			rig.backups.run({ name: WIN, target: TARGET }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(rig.machines.list().find((m) => m.name === WIN)?.busy).toBeNull();
		expect(rig.backups.list()).toEqual([]);
	});

	test("a share without the backups purpose, an unknown share and no target are refused", async () => {
		await rig.storage.update("nas", { purposes: ["iso"] });
		await expect(
			rig.backups.run({ name: WIN, target: TARGET }),
		).rejects.toThrow(/not set up for backups/);
		await expect(
			rig.backups.run({ name: WIN, target: { mount: "ghost", folder: "x" } }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(rig.backups.run({ name: WIN })).rejects.toThrow(
			/Choose a NAS share/,
		);
	});

	test("a share is in use while a backup runs, so it cannot be unmounted", async () => {
		let release: () => void = () => {};
		rig.gate.wait = new Promise((resolve) => {
			release = resolve;
		});
		const started = await rig.backups.run({ name: WIN, target: TARGET });
		await expect(rig.storage.unmount("nas")).rejects.toThrow(
			/backup is running/,
		);
		release();
		await finished(rig.jobs, started.jobId);
		await vi.waitFor(async () =>
			expect(await rig.storage.inUse("nas")).toEqual([]),
		);
	});

	test("hostile target folders are refused", async () => {
		for (const folder of ["../x", "/etc", "a/../../b", "", "a//b"])
			await expect(
				rig.backups.run({ name: WIN, target: { mount: "nas", folder } }),
			).rejects.toThrow();
	});
});

describe("disks left out", () => {
	test("an excluded disk is not copied and is listed in manifest.excluded with its pool", async () => {
		const extra = await rig.vm.addDisk(HAOS, 2 ** 30, "virtio");
		const { dir } = await backup(HAOS, { excludeDisks: [extra] });
		const manifest = BackupManifest.parse(
			JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")),
		);
		expect(manifest.disks.map((d) => d.target)).toEqual(["vda"]);
		expect(manifest.excluded).toEqual([
			{ target: extra, pool: "neo-vms", virtualSize: 2 ** 30 },
		]);
		expect(existsSync(join(dir, `${extra}.qcow2`))).toBe(false);
	});

	test("leaving out every disk is refused", async () => {
		await expect(
			rig.backups.run({ name: HAOS, target: TARGET, excludeDisks: ["vda"] }),
		).rejects.toThrow(/nothing to back up/);
	});

	test("the scratch copy of a running machine goes to the disk's own pool directory", async () => {
		const dirs: string[] = [];
		const backupDisk = rig.vm.backupDisk.bind(rig.vm);
		rig.vm.backupDisk = async (name, target, opts) => {
			dirs.push(opts.scratchDir);
			return backupDisk(name, target, opts);
		};
		await backup();
		expect(dirs).toEqual(["/var/lib/libvirt/images/neo-vms"]);
	});
});

describe("sealed firmware state", () => {
	test("is stored as .enc files that open only with this backup's key and file name; the key is not on the share", async () => {
		const { id, dir } = await backup(WIN, { encryptFirmware: true });
		// The key arrives in a file of the job directory, read once and removed.
		expect(
			existsSync(
				join(
					rig.jobs.dirOf(rig.backups.get(id).jobId as string),
					"firmware.key",
				),
			),
		).toBe(false);
		const manifest = BackupManifest.parse(
			JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")),
		);
		expect(manifest.firmwareEncrypted).toBe(true);
		expect(manifest.keyFingerprint).toBe(keyFingerprint(dataKey));
		expect(manifest.nvram?.file).toBe("nvram.qcow2.enc");
		expect(existsSync(join(dir, "nvram.qcow2"))).toBe(false);
		const blob = readFileSync(join(dir, "tpm/tpm2-00.permall.enc"), "utf8");
		const key = backupFirmwareKey(dataKey, id);
		expect(
			openFirmware(key, id, "tpm/tpm2-00.permall.enc", blob).toString(),
		).toBe("SEALED-KEYS");
		expect(() => openFirmware(key, id, "tpm/other.enc", blob)).toThrow();
		expect(() =>
			openFirmware(
				backupFirmwareKey(dataKey, "aaaaaaaaaaaa"),
				id,
				"tpm/tpm2-00.permall.enc",
				blob,
			),
		).toThrow();
		// No plain TPM bytes and no key material anywhere in the backup.
		for (const name of ["manifest.json", "domain.xml", "SHA256SUMS"]) {
			const text = readFileSync(join(dir, name), "utf8");
			expect(text).not.toContain("SEALED-KEYS");
			expect(text).not.toContain(dataKey.toString("base64"));
			expect(text).not.toContain(dataKey.toString("hex"));
		}
		expect(
			(await finished(rig.jobs, (await rig.backups.verify(id)).jobId)).state,
		).toBe("succeeded");
	});

	test("without a data key sealing is refused", async () => {
		rig.dispose();
		rig = await makeRig();
		await expect(
			rig.backups.run({ name: WIN, target: TARGET, encryptFirmware: true }),
		).rejects.toThrow(/data key/);
	});
});

describe("scratch volumes a crash left behind", () => {
	const scratchOf = async () =>
		(await rig.vm.volumes("neo-vms"))
			.filter((v) => v.name.startsWith("neo-backup-"))
			.map((v) => v.name);
	/** The job store knows these ids as ended backup jobs (and no others). */
	const known = (...ids: string[]) =>
		vi
			.spyOn(rig.jobs, "get")
			.mockImplementation((id) =>
				ids.includes(id)
					? ({ id, kind: "vm.backup", state: "failed" } as never)
					: null,
			);

	test("the sweep removes neo-backup volumes no active job owns and keeps the ones a job owns", async () => {
		const orphan = await rig.vm.backupDisk(WIN, "vda", {
			id: "orphanorphan",
			quiesce: false,
			scratchDir: "/var/lib/libvirt/images/neo-vms",
		});
		const owned = await rig.vm.backupDisk(WIN, "vda", {
			id: "ownedownedow",
			quiesce: false,
			scratchDir: "/var/lib/libvirt/images/neo-vms",
		});
		expect(await scratchOf()).toHaveLength(2);
		known("orphanorphan", "ownedownedow");
		vi.spyOn(rig.jobs, "list").mockReturnValue([
			{ id: "ownedownedow" } as never,
		]);
		const removed = await rig.backups.sweepScratch();
		expect(removed).toEqual([orphan.file.split("/").pop()]);
		expect(await scratchOf()).toEqual([owned.file.split("/").pop()]);
	});

	test("start() sweeps once the jobs are known", async () => {
		await rig.vm.backupDisk(WIN, "vda", {
			id: "orphanorphan",
			quiesce: false,
			scratchDir: "/var/lib/libvirt/images/neo-vms",
		});
		known("orphanorphan");
		await rig.backups.start();
		// the first sweep runs behind the start (the server is ready without it)
		await vi.waitFor(async () => expect(await scratchOf()).toEqual([]));
	});

	test("start() does not wait for the first sweep: a box that never answers does not hold the server back (review I-A, alert 96)", async () => {
		const sweep = vi
			.spyOn(rig.backups, "sweepScratch")
			.mockImplementation(() => new Promise(() => {}));
		await rig.backups.start();
		expect(sweep).toHaveBeenCalledTimes(1);
	});

	test("a first sweep that fails is logged, not thrown at the start", async () => {
		vi.spyOn(rig.backups, "sweepScratch").mockRejectedValue(
			new Error("the box exploded"),
		);
		await expect(rig.backups.start()).resolves.toBeUndefined();
		await vi.waitFor(() =>
			expect(
				rig.errors.some((e) => e.what === "backup scratch sweep failed"),
			).toBe(true),
		);
	});

	test("a volume whose id is no job the store knows is never removed, even when no machine lists it (I-7)", async () => {
		await rig.vm.backupDisk(WIN, "vda", {
			id: "orphanorphan",
			quiesce: false,
			scratchDir: "/var/lib/libvirt/images/neo-vms",
		});
		known();
		expect(await rig.backups.sweepScratch()).toEqual([]);
		expect(await scratchOf()).toHaveLength(1);
	});

	test("a job that became active after the active list was taken keeps its scratch volume (I7-a)", async () => {
		await rig.vm.backupDisk(WIN, "vda", {
			id: "racerracerra",
			quiesce: false,
			scratchDir: "/var/lib/libvirt/images/neo-vms",
		});
		// The list of active jobs was empty, but the store knows the job as running by the time of the delete.
		vi.spyOn(rig.jobs, "get").mockImplementation(
			(id) =>
				({
					id,
					kind: "disk.export",
					state: "running",
				}) as never,
		);
		expect(await rig.backups.sweepScratch()).toEqual([]);
		expect(await scratchOf()).toHaveLength(1);
	});

	test("an older machine named neo-backup-* with a snapshot keeps its base disk and its overlay (I-7)", async () => {
		// Only the overlay is the machine's current disk; the base disk has the scratch name and nobody lists it.
		const base = "neo-backup-veeamserver1-vda.qcow2";
		const overlay = "neo-backup-veeamserver1-vda.snap1.qcow2";
		const second = "neo-backup-veeamserver1-vdb.qcow2";
		for (const name of [base, overlay, second])
			await rig.vm.createVolume("neo-vms", name, 2 ** 20, "qcow2");
		const get = rig.vm.get.bind(rig.vm);
		vi.spyOn(rig.vm, "get").mockImplementation(async (name) => {
			const detail = await get(name);
			if (!detail || name !== WIN) return detail;
			return {
				...detail,
				disks: [
					...detail.disks,
					{ ...detail.disks[0], volume: overlay } as never,
				],
			};
		});
		// A real orphan of a real job is still swept in the same pass.
		await rig.vm.backupDisk(WIN, "vda", {
			id: "orphanorphan",
			quiesce: false,
			scratchDir: "/var/lib/libvirt/images/neo-vms",
		});
		known("orphanorphan");
		expect(await rig.backups.sweepScratch()).toEqual([
			"neo-backup-orphanorphan-vda.qcow2",
		]);
		const names = (await rig.vm.volumes("neo-vms")).map((v) => v.name);
		expect(names).toEqual(expect.arrayContaining([base, overlay, second]));
	});

	test("a disk of a machine that is named like a scratch volume is never removed (I-3)", async () => {
		// A machine called neo-backup-veeamserver1 (made before the name was reserved) has this disk.
		const disk = "neo-backup-veeamserver1-vda.qcow2";
		await rig.vm.createVolume("neo-vms", disk, 2 ** 20, "qcow2");
		const get = rig.vm.get.bind(rig.vm);
		vi.spyOn(rig.vm, "get").mockImplementation(async (name) => {
			const detail = await get(name);
			if (!detail || name !== WIN) return detail;
			return {
				...detail,
				disks: [...detail.disks, { ...detail.disks[0], volume: disk } as never],
			};
		});
		expect(await rig.backups.sweepScratch()).toEqual([]);
		expect((await rig.vm.volumes("neo-vms")).map((v) => v.name)).toContain(
			disk,
		);
	});

	test("only the exact scratch name is swept: job id and device, nothing longer", async () => {
		for (const name of [
			"neo-backup-orphanorphan-vda.qcow2.keep",
			"neo-backup-orphanorphan-notes.qcow2",
			"neo-backup-orphanorphan-vda.raw",
			"neo-backup-short-vda.qcow2",
		])
			await rig.vm.createVolume("neo-vms", name, 2 ** 20, "qcow2");
		expect(await rig.backups.sweepScratch()).toEqual([]);
	});

	test("without the list of machine disks nothing is removed", async () => {
		await rig.vm.backupDisk(WIN, "vda", {
			id: "orphanorphan",
			quiesce: false,
			scratchDir: "/var/lib/libvirt/images/neo-vms",
		});
		vi.spyOn(rig.vm, "list").mockRejectedValue(new Error("libvirt is down"));
		expect(await rig.backups.sweepScratch()).toEqual([]);
		expect(await scratchOf()).toHaveLength(1);
	});

	test("other volumes of the pool are never touched", async () => {
		const before = (await rig.vm.volumes("neo-vms")).map((v) => v.name).sort();
		await rig.backups.sweepScratch();
		expect((await rig.vm.volumes("neo-vms")).map((v) => v.name).sort()).toEqual(
			before,
		);
	});
});

describe("rows that outlive their job", () => {
	test("a running row whose job is gone is failed at start", async () => {
		rig.backups.store.insert({
			id: "rowrowrowrow",
			machineUuid: WIN_UUID,
			machineName: WIN,
			mount: "nas",
			path: "neo-backups/vms/win11-desktop-6f1d1c52/20261105-033000",
			kind: "manual",
			state: "running",
			startedAt: 1,
			finishedAt: null,
			bytes: null,
			jobId: "gonegonegone",
			verifiedAt: null,
			message: null,
			consistent: null,
			firmwareEncrypted: false,
		});
		await rig.backups.reconcile();
		expect(rig.backups.get("rowrowrowrow")).toMatchObject({ state: "failed" });
	});
});

test("an unused mock vm option compiles", () => {
	expect(typeof createMockVm).toBe("function");
});

const consistencyOf = (dir: string) =>
	BackupManifest.parse(
		JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")),
	).consistent;

describe("what the consistency label says (I-5, m-4)", () => {
	test("a running machine whose freeze did not happen is crash-consistent, whatever the agent info says", async () => {
		const real = rig.vm.backupDisk.bind(rig.vm);
		rig.vm.backupDisk = async (...args) => ({
			...(await real(...args)),
			quiesced: false,
		});
		// The agent answers a plain query, yet no freeze happened for the copy.
		expect(await rig.vm.agentInfo(WIN)).not.toBeNull();
		const { dir } = await backup();
		expect(consistencyOf(dir)).toBe("crash-consistent");
	});

	test("a copy that reports a freeze is labelled agent-frozen (the label follows what backupDisk reports)", async () => {
		const real = rig.vm.backupDisk.bind(rig.vm);
		rig.vm.backupDisk = async (...args) => ({
			...(await real(...args)),
			quiesced: true,
		});
		const { dir } = await backup();
		expect(consistencyOf(dir)).toBe("agent-frozen");
	});

	test("a running machine with several included disks is labelled per-disk", async () => {
		await rig.vm.addDisk(WIN, 2 ** 30, "virtio");
		const { dir, view } = await backup();
		expect(view.state).toBe("succeeded");
		expect(consistencyOf(dir)).toBe("per-disk");
	});

	test("leaving the other disks out makes it a one-disk backup again", async () => {
		const extra = await rig.vm.addDisk(WIN, 2 ** 30, "virtio");
		const { dir } = await backup(WIN, { excludeDisks: [extra] });
		expect(consistencyOf(dir)).toBe("crash-consistent");
	});

	test("a running machine is never labelled agent-frozen: the copy is not quiesced, the agent answering or not", async () => {
		expect(await rig.vm.agentInfo(WIN)).not.toBeNull();
		const { dir } = await backup();
		expect(consistencyOf(dir)).not.toBe("agent-frozen");
	});

	test("a stopped machine is stopped, with any number of disks", async () => {
		await rig.vm.addDisk(HAOS, 2 ** 30, "virtio");
		const { dir } = await backup(HAOS);
		expect(consistencyOf(dir)).toBe("stopped");
	});

	test("the UEFI and TPM state is read at the copy point of the first disk, not after the copy", async () => {
		const events: string[] = [];
		const real = rig.vm.backupDisk.bind(rig.vm);
		rig.vm.backupDisk = async (name, target, opts) => {
			const made = await real(name, target, {
				...opts,
				onBegun: async () => {
					events.push("copy point");
					await opts.onBegun?.();
					events.push("copy point handled");
				},
			});
			events.push("copy finished");
			return made;
		};
		const call = rig.helper.call.bind(rig.helper);
		rig.helper.call = (async (op: string, args: unknown) => {
			if (op.startsWith("vm.")) events.push(op);
			return call(op as never, args as never);
		}) as never;
		await backup();
		expect(events.slice(0, 4)).toEqual([
			"copy point",
			"vm.firmware.read",
			"copy point handled",
			"copy finished",
		]);
	});
});

describe("verify finds what changed on the share", () => {
	test("a planted file, a swapped-in symlink and a missing file fail it", async () => {
		const { id, dir } = await backup(HAOS);
		writeFileSync(join(dir, "extra.bin"), "x");
		let view = await finished(rig.jobs, (await rig.backups.verify(id)).jobId);
		expect(view.message).toMatch(/extra\.bin: not listed/);
		rmSync(join(dir, "extra.bin"));
		rmSync(join(dir, "vda.qcow2"));
		symlinkSync("/etc/hostname", join(dir, "vda.qcow2"));
		view = await finished(rig.jobs, (await rig.backups.verify(id)).jobId);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/vda\.qcow2: not a regular file/);
		rmSync(join(dir, "vda.qcow2"));
		view = await finished(rig.jobs, (await rig.backups.verify(id)).jobId);
		expect(view.message).toMatch(/vda\.qcow2: missing/);
	});
});

describe("the target offered before one is chosen", () => {
	test("without a storage layout it is the folder from before the storage rule", () => {
		const settings = rig.backups.settingsOf(WIN);
		expect(settings.targetChosen).toBe(false);
		expect(settings.schedule.target).toEqual({
			mount: "nas",
			folder: "neo-backups/vms",
		});
	});

	test("with a neo share and a box folder it is the box's folder on that share", () => {
		writeLayout(
			rig.db,
			{
				v: 1,
				neoShare: "nas",
				homeShare: null,
				labels: {},
				boxFolders: { local: "neo-host" },
			},
			["nas"],
			1,
		);
		const settings = rig.backups.settingsOf(WIN);
		expect(settings.targetChosen).toBe(false);
		expect(settings.schedule.target).toEqual({
			mount: "nas",
			folder: "neo-host/backups/vms",
		});
	});

	test("a target the owner saved is never changed by the layout", () => {
		rig.backups.store.saveSchedule(
			WIN_UUID,
			{
				enabled: true,
				at: "03:00",
				days: [],
				target: TARGET,
				encryptFirmware: false,
				excludeDisks: [],
			},
			rig.backups.store.settings(WIN_UUID).retention,
			1,
		);
		writeLayout(
			rig.db,
			{
				v: 1,
				neoShare: "nas",
				homeShare: null,
				labels: {},
				boxFolders: { local: "neo-host" },
			},
			["nas"],
			2,
		);
		expect(rig.backups.settingsOf(WIN).schedule.target).toEqual(TARGET);
	});
});

describe("a backup of your own and the schedule (plain folders)", () => {
	test("a manual backup at 18:00 does not remove the scheduled one of 02:00", async () => {
		const run = async (at: number, kind: "scheduled" | "manual") => {
			rig.now.value = at;
			const started = await rig.backups.run(
				{ name: WIN, target: TARGET },
				kind,
			);
			await finished(rig.jobs, started.jobId);
			await rig.backups.pruned();
			return started.backupId;
		};
		await run(Date.UTC(2027, 0, 19, 2, 0), "scheduled");
		const night = await run(Date.UTC(2027, 0, 20, 2, 0), "scheduled");
		await run(Date.UTC(2027, 0, 20, 18, 0), "manual");
		await rig.backups.prune(WIN_UUID, "nas");
		await rig.backups.pruned();
		await vi.waitFor(() =>
			expect(
				rig.jobs
					.list({ active: true })
					.filter((j) => j.kind === "vm.backup.prune"),
			).toHaveLength(0),
		);
		expect(rig.backups.list(WIN_UUID, 10).map((b) => b.id)).toContain(night);
	});
});

describe("folder backups the clean-up deletes", () => {
	test("take no choice from the pick until the job that deletes them ends", async () => {
		const run = async (at: number) => {
			rig.now.value = at;
			const started = await rig.backups.run(
				{ name: WIN, target: TARGET },
				"scheduled",
			);
			await finished(rig.jobs, started.jobId);
			await rig.backups.pruned();
			return started.backupId;
		};
		const first = await run(Date.UTC(2027, 0, 19, 2, 0));
		const start = rig.jobs.start.bind(rig.jobs);
		const seen: boolean[] = [];
		rig.jobs.start = (async (kind: string, params: unknown) => {
			if (kind === "vm.backup.prune")
				seen.push(rig.backups.isBeingRemoved(first));
			return start(kind as never, params as never);
		}) as typeof rig.jobs.start;
		await rig.backups.setSchedule(
			WIN,
			{
				enabled: false,
				at: "03:30",
				days: [],
				target: TARGET,
				encryptFirmware: false,
				excludeDisks: [],
			},
			{ daily: 1, weekly: 0, monthly: 0 },
		);
		await run(Date.UTC(2027, 0, 20, 2, 0));
		await vi.waitFor(() =>
			expect(rig.backups.list(WIN_UUID, 10).map((b) => b.id)).not.toContain(
				first,
			),
		);
		expect(seen).toEqual([true]);
		expect(rig.backups.isBeingRemoved(first)).toBe(false);
	});
});
