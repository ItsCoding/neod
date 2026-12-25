import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { OwnerStep, qcow2Header } from "@neo/host";
import { BackupManifest, NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { IMAGE } from "../../backups/docker/mock-restic.js";
import { finished, makeRig, type Rig, T0 } from "../../backups/test-rig.js";
import { newJobId } from "../service.js";
import { createVmBackupJob } from "./vm-backup.js";

// The stream route of the `vm.backup` job on the mock host: the disks go from the pool straight into the (fake) repository, one
// snapshot each, then a head with the manifest.

const WIN = "win11-desktop";
const HAOS = "haos";
const GIB = 2 ** 30;
const nvramState = Buffer.from("NVRAM-VARS").toString("base64");

let rig: Rig;
afterEach(() => {
	vi.restoreAllMocks();
	// the first test needs no rig
	rig?.dispose();
});

async function setup(opts: Parameters<typeof makeRig>[0] = {}) {
	rig = await makeRig({ restic: true, ...opts });
	// the seeded win11 has a snapshot of its own, which keeps a machine on the copy route
	for (const s of await rig.vm.snapshots(WIN))
		await rig.vm.deleteSnapshot(WIN, s.name);
	for (const name of [WIN, HAOS]) {
		const detail = await rig.vm.get(name);
		rig.helper.setFirmware(detail?.id ?? "", { nvram: nvramState, tpm: [] });
	}
}

/** What a disk of a machine holds: a qcow2 header and some bytes of its own. */
async function fill(volume: string): Promise<Buffer> {
	const data = Buffer.concat([
		qcow2Header({ sizeBytes: GIB }),
		randomBytes(300_000),
	]);
	await rig.vm.writeVolume(
		"neo-vms",
		volume,
		data.length,
		Readable.from([data]),
	);
	return data;
}

const volumesOf = async (name: string) =>
	(await rig.vm.get(name))?.disks
		.filter((d) => !d.readonly)
		.map((d) => ({ target: d.target, volume: d.volume as string })) ?? [];

/** The win machine with a second disk, running again, with known content on both. */
async function twoDisks() {
	await rig.vm.power(WIN, "forceOff");
	await rig.vm.addDisk(WIN, GIB, "virtio");
	await rig.vm.power(WIN, "start");
	const disks = await volumesOf(WIN);
	expect(disks).toHaveLength(2);
	const content: Buffer[] = [];
	for (const d of disks) content.push(await fill(d.volume));
	return { disks, content };
}

async function start(name: string, over: Record<string, unknown> = {}) {
	const detail = await rig.vm.get(name);
	const backupId = newJobId();
	const job = await rig.jobs.start("vm.backup", {
		machine: name,
		uuid: detail?.id,
		backupId,
		kind: "manual",
		restic: { repoDir: rig.repoDir, image: IMAGE },
		stagingDir: rig.stagingDir,
		excludeDisks: [],
		encryptFirmware: false,
		keyFingerprint: null,
		createdAt: T0,
		neoVersion: "0.0.0-test",
		route: "stream",
		budgetBytes: 2 * GIB,
		...over,
	});
	await rig.backups.givePassword(job.id);
	return { id: job.id, backupId };
}

async function run(name: string) {
	const started = await start(name);
	const view = await finished(rig.jobs, started.id);
	return { ...started, view };
}

const snapshots = () => rig.restic?.repo?.snapshots ?? [];
const heads = () => snapshots().filter((s) => s.tags.includes("part:head"));
const partsOfRepo = () =>
	snapshots().filter((s) => s.tags.includes("part:disk"));
const manifestOf = () =>
	BackupManifest.parse(
		JSON.parse(heads()[0]?.files?.get("/vm/manifest.json")?.toString() ?? "{}"),
	);
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const onLayer = async (name: string) =>
	(await volumesOf(name)).filter((d) => d.volume.includes(".neo-bk-"));

/** The `nth` read of a volume from now on delivers nothing and never ends. */
function hang(nth: number) {
	const real = rig.vm.readVolume.bind(rig.vm);
	let calls = 0;
	let hanging = false;
	vi.spyOn(rig.vm, "readVolume").mockImplementation(
		async (pool, name, opts) => {
			calls += 1;
			// each disk is read twice: once for its header, then as a whole
			if (calls !== nth * 2) return real(pool, name, opts);
			hanging = true;
			const stream = new PassThrough();
			opts?.signal?.addEventListener("abort", () =>
				stream.destroy(opts.signal?.reason),
			);
			return { bytes: 1_000_000, stream };
		},
	);
	return () => hanging;
}

// a cancel of a unit sends SIGTERM to every process of it: the virsh that switches or merges the disks must not get one
test("a stop signals only the job itself when disks are read in place", () => {
	const job = createVmBackupJob();
	expect(job.signalMainOnly?.({ route: "stream" } as never)).toBe(true);
	expect(job.signalMainOnly?.({ route: "copy" } as never)).toBe(false);
});

describe("a running machine", () => {
	beforeEach(() => setup());

	test("two disks become two parts and a head, nothing is copied, and the machine is back on its disks", async () => {
		const { disks, content } = await twoDisks();
		const download = vi.spyOn(rig.vm, "downloadVolume");
		const copy = vi.spyOn(rig.vm, "backupDisk");
		const { id, backupId, view } = await run(WIN);
		expect(view.state).toBe("succeeded");
		const detail = await rig.vm.get(WIN);
		const vmTag = `vm:${detail?.id}`;
		expect(partsOfRepo().map((s) => s.tags.slice(1))).toEqual(
			disks.map((d) => [
				vmTag,
				`backup:${backupId}`,
				`item:vm-${detail?.id}`,
				"part:disk",
				`disk:${d.target}`,
			]),
		);
		expect(heads()).toHaveLength(1);
		expect(heads()[0]?.tags).toEqual(
			expect.arrayContaining([vmTag, `backup:${backupId}`, "part:head"]),
		);
		const manifest = manifestOf();
		expect(manifest.v).toBe(2);
		expect(manifest.consistent).toBe("crash-consistent");
		expect(manifest.disks.map((d) => [d.target, d.sha256, d.snapshot])).toEqual(
			disks.map((d, i) => [
				d.target,
				sha(content[i] as Buffer),
				partsOfRepo()[i]?.id,
			]),
		);
		expect(view.result).toMatchObject({
			dir: "restic",
			snapshotId: heads()[0]?.id,
			parts: partsOfRepo().map((s) => s.id),
			consistent: "crash-consistent",
		});
		// the head holds the folder's files only, and its checksums name no disk
		const sums = heads()[0]?.files?.get("/vm/SHA256SUMS")?.toString() ?? "";
		expect(sums).toContain("domain.xml");
		expect(sums).not.toContain("vda.qcow2");
		expect([...(heads()[0]?.files?.keys() ?? [])]).not.toContain(
			"/vm/vda.qcow2",
		);
		expect(detail?.state).toBe("running");
		expect(await onLayer(WIN)).toEqual([]);
		expect(await rig.vm.backupOverlays()).toEqual([]);
		expect(download).not.toHaveBeenCalled();
		expect(copy).not.toHaveBeenCalled();
		expect(existsSync(join(rig.stagingDir, id))).toBe(false);
	});

	test("the firmware is read after the snapshot and before a disk, and the definition names the disks, not the layers", async () => {
		const { disks } = await twoDisks();
		const order: string[] = [];
		const begin = rig.vm.beginBackupSnapshot.bind(rig.vm);
		vi.spyOn(rig.vm, "beginBackupSnapshot").mockImplementation(async (...a) => {
			const made = await begin(...a);
			order.push("begun");
			return made;
		});
		const read = rig.vm.readVolume.bind(rig.vm);
		vi.spyOn(rig.vm, "readVolume").mockImplementation(async (...a) => {
			order.push("read");
			return read(...a);
		});
		const call = rig.helper.call.bind(rig.helper);
		vi.spyOn(rig.helper, "call").mockImplementation((async (
			op: never,
			args: never,
		) => {
			if (op === "vm.firmware.read") order.push("firmware");
			return call(op, args);
		}) as never);
		expect((await run(WIN)).view.state).toBe("succeeded");
		expect(order.slice(0, 3)).toEqual(["begun", "firmware", "read"]);
		const xml = heads()[0]?.files?.get("/vm/domain.xml")?.toString() ?? "";
		for (const d of disks) expect(xml).toContain(d.volume);
		expect(xml).not.toContain(".neo-bk-");
	});

	// merged by hand, or by a recovery that did not know of the job: the file moved while it was read
	test("a layer that something else merged while the disks were read makes no head", async () => {
		await twoDisks();
		vi.spyOn(rig.vm, "endBackupSnapshot").mockResolvedValue("nothing");
		const { view } = await run(WIN);
		expect(view.state).toBe("failed");
		expect(view.message).toContain("merged by something else");
		expect(heads()).toEqual([]);
	});

	// one of two disks merged by hand: the job says which disks it switched, and the driver answers for each
	test("a disk that is no longer on its layer at the end makes no head", async () => {
		await twoDisks();
		const end = rig.vm.endBackupSnapshot.bind(rig.vm);
		const told: (string[] | undefined)[] = [];
		vi.spyOn(rig.vm, "endBackupSnapshot").mockImplementation(
			async (name, id, targets) => {
				told.push(targets);
				await end(name, id);
				return "part";
			},
		);
		const { view } = await run(WIN);
		expect(told).toEqual([["vda", "vdb"]]);
		expect(view.state).toBe("failed");
		expect(view.message).toContain("merged by something else");
		expect(heads()).toEqual([]);
	});

	test("a machine that cannot be read in place fails with the reason; nothing is snapshotted or sent", async () => {
		await twoDisks();
		await rig.vm.power(WIN, "forceOff");
		await rig.vm.createSnapshot(WIN, {
			snapshot: "mine1",
			description: "",
			memory: false,
		});
		await rig.vm.power(WIN, "start");
		const begin = vi.spyOn(rig.vm, "beginBackupSnapshot");
		const { view } = await run(WIN);
		expect(view.state).toBe("failed");
		expect(view.message).toContain("snapshots");
		expect(begin).not.toHaveBeenCalled();
		expect(snapshots()).toEqual([]);
	});

	test("a disk outside neod's machine storage: refused by name before anything is snapshotted or sent", async () => {
		await twoDisks();
		const real = rig.vm.get.bind(rig.vm);
		vi.spyOn(rig.vm, "get").mockImplementation(async (name) => {
			const detail = await real(name);
			return detail
				? {
						...detail,
						disks: detail.disks.map((d, i) =>
							i === 1
								? { ...d, pool: null, volume: null, path: "/mnt/ssd/x.qcow2" }
								: d,
						),
					}
				: detail;
		});
		const begin = vi.spyOn(rig.vm, "beginBackupSnapshot");
		const { view } = await run(WIN);
		expect(view.state).toBe("failed");
		expect(view.message).toContain(
			"cannot be backed up: it lies at /mnt/ssd/x.qcow2, outside neod's machine storage.",
		);
		expect(begin).not.toHaveBeenCalled();
		expect(snapshots()).toEqual([]);
	});

	test("a disk that cannot be read: merged, no head, the staging folder gone, the first part stays", async () => {
		await twoDisks();
		const real = rig.vm.readVolume.bind(rig.vm);
		let calls = 0;
		vi.spyOn(rig.vm, "readVolume").mockImplementation(async (...a) => {
			calls += 1;
			if (calls === 4) throw new Error("cannot receive data from volume x");
			return real(...a);
		});
		const end = vi.spyOn(rig.vm, "endBackupSnapshot");
		const { id, view } = await run(WIN);
		expect(view.state).toBe("failed");
		expect(view.message).toContain("cannot receive data");
		expect(end).toHaveBeenCalledOnce();
		expect(await onLayer(WIN)).toEqual([]);
		expect(heads()).toEqual([]);
		expect(partsOfRepo()).toHaveLength(1);
		expect(view.result).toBeFalsy();
		expect(existsSync(join(rig.stagingDir, id))).toBe(false);
	});

	test("a disk that leans on another file is not backed up as if it were whole", async () => {
		await twoDisks();
		const [first] = await volumesOf(WIN);
		const data = qcow2Header({ backing: "base.qcow2", backingFormat: "qcow2" });
		await rig.vm.writeVolume(
			"neo-vms",
			first?.volume ?? "",
			data.length,
			Readable.from([data]),
		);
		const { view } = await run(WIN);
		expect(view.state).toBe("failed");
		expect(view.message).toContain("needs a backing file");
		expect(snapshots()).toEqual([]);
		expect(await onLayer(WIN)).toEqual([]);
	});

	test("cancel while a disk is read: merged, staging gone, nothing kept of that disk", async () => {
		await twoDisks();
		const hanging = hang(2);
		const started = await start(WIN);
		await vi.waitFor(() => expect(hanging()).toBe(true), { timeout: 10_000 });
		await rig.jobs.cancel(started.id);
		const view = await finished(rig.jobs, started.id);
		expect(view.state).toBe("cancelled");
		expect(await onLayer(WIN)).toEqual([]);
		expect(heads()).toEqual([]);
		expect(partsOfRepo()).toHaveLength(1);
		expect(existsSync(join(rig.stagingDir, started.id))).toBe(false);
	});

	test("a merge that fails after the disks were read fails the backup and makes no head", async () => {
		await twoDisks();
		vi.spyOn(rig.vm, "endBackupSnapshot").mockRejectedValue(
			new Error("block job failed"),
		);
		const { view } = await run(WIN);
		expect(view.state).toBe("failed");
		expect(view.message).toBe(
			"This backup was not kept. The next one starts from the beginning. The backup was read, but merging the machine's disks failed: block job failed. neod tries again within the hour",
		);
		expect(partsOfRepo()).toHaveLength(2);
		expect(heads()).toEqual([]);
	});

	// a job's message is cut at 500 characters, and half a command does harm: the way out is Home's to tell
	test("a merge that needs the owner leaves the commands to Home", async () => {
		await twoDisks();
		vi.spyOn(rig.vm, "endBackupSnapshot").mockRejectedValue(
			new OwnerStep('"sudo virsh -c qemu:///system start x"'),
		);
		const { view } = await run(WIN);
		expect(view.state).toBe("failed");
		expect(view.message).toBe(
			"The backup was read, but the machine's disks could not be merged. Home says why and what to do. This backup was not kept. The next one starts from the beginning",
		);
		expect(heads()).toEqual([]);
	});

	// Home may show nothing of one that passes (the recovery merges right away): the reason stays in the job
	test("a refusal without commands keeps its reason in the job", async () => {
		await twoDisks();
		vi.spyOn(rig.vm, "endBackupSnapshot").mockRejectedValue(
			new NeoError("CONFLICT", "cannot acquire state change lock"),
		);
		const { view } = await run(WIN);
		expect(view.message).toBe(
			"This backup was not kept. The next one starts from the beginning. The backup was read, but merging the machine's disks failed: cannot acquire state change lock. neod tries again within the hour",
		);
	});

	// a job's message is cut at 500 characters: what became of the backup stands before the reason
	test("a long reason does not push out that the backup was not kept", async () => {
		await twoDisks();
		vi.spyOn(rig.vm, "endBackupSnapshot").mockRejectedValue(
			new Error("block job failed ".repeat(50)),
		);
		const { view } = await run(WIN);
		expect(view.message).toContain("This backup was not kept.");
		expect(view.message).toContain("block job failed");
	});

	test("a snapshot whose answer never came is ended like any other", async () => {
		await twoDisks();
		const begin = rig.vm.beginBackupSnapshot.bind(rig.vm);
		vi.spyOn(rig.vm, "beginBackupSnapshot").mockImplementation(async (...a) => {
			await begin(...a);
			throw new Error("timeout");
		});
		const { view } = await run(WIN);
		expect(view.state).toBe("failed");
		expect(await onLayer(WIN)).toEqual([]);
		expect(snapshots()).toEqual([]);
	});
});

describe("the watchdog", () => {
	beforeEach(() => setup({ watch: { everyMs: 10, freeBytes: async () => 0 } }));

	test("a pool that gets full stops the reading, merges, and makes no head", async () => {
		await twoDisks();
		hang(1);
		const { view } = await run(WIN);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(
			/^The machine wrote 0\.0 GiB while it was being backed up and the disk that holds the VM pool got too full \(0\.0 GiB free\); neod stopped the backup and merged the machine's disks again\. This backup was not kept\. The next one starts from the beginning\. Free up space, or back it up while it is shut down$/,
		);
		expect(await onLayer(WIN)).toEqual([]);
		expect(snapshots()).toEqual([]);
	});

	test("and says so when the merge then fails too", async () => {
		await twoDisks();
		hang(1);
		vi.spyOn(rig.vm, "endBackupSnapshot").mockRejectedValue(new Error("no"));
		const { view } = await run(WIN);
		expect(view.message).toContain("could not merge the machine's disks yet");
	});
});

test("the watchdog's reason is kept when what it stopped fails with words of its own", async () => {
	let free = 100 * GIB;
	await setup({ watch: { everyMs: 10, freeBytes: async () => free } });
	await twoDisks();
	const real = rig.vm.readVolume.bind(rig.vm);
	let calls = 0;
	vi.spyOn(rig.vm, "readVolume").mockImplementation(async (...a) => {
		// the header of the second disk: the pool fills meanwhile, and the read then fails by itself
		if (++calls === 3) {
			free = 0;
			await new Promise((r) => setTimeout(r, 80));
			throw new Error("cannot receive data from volume x");
		}
		return real(...a);
	});
	const { view } = await run(WIN);
	expect(calls).toBe(3);
	expect(view.message).toMatch(/^The machine wrote .* got too full/);
});

describe("a stopped machine", () => {
	beforeEach(() => setup());

	test("is read from its volume, with no snapshot", async () => {
		const [disk] = await volumesOf(HAOS);
		const content = await fill(disk?.volume ?? "");
		const begin = vi.spyOn(rig.vm, "beginBackupSnapshot");
		const end = vi.spyOn(rig.vm, "endBackupSnapshot");
		const { view } = await run(HAOS);
		expect(view.state).toBe("succeeded");
		expect(begin).not.toHaveBeenCalled();
		expect(end).not.toHaveBeenCalled();
		expect(manifestOf().consistent).toBe("stopped");
		expect(manifestOf().disks[0]?.sha256).toBe(sha(content));
	});

	test("that was started while its disk was read makes no head", async () => {
		const real = rig.vm.get.bind(rig.vm);
		let reads = 0;
		const read = rig.vm.readVolume.bind(rig.vm);
		vi.spyOn(rig.vm, "readVolume").mockImplementation(async (...a) => {
			reads += 1;
			return read(...a);
		});
		vi.spyOn(rig.vm, "get").mockImplementation(async (name) => {
			const detail = await real(name);
			return detail && reads > 0 ? { ...detail, state: "running" } : detail;
		});
		const { view } = await run(HAOS);
		expect(view.state).toBe("failed");
		expect(view.message).toContain("was started while its disk was copied");
		expect(heads()).toEqual([]);
	});
});
