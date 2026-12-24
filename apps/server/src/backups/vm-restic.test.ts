import { randomBytes } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { RestoreInput } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { safetyBackups } from "../autoupdate/vm-safety-backups.js";
import { BackupService } from "./engine.js";
import { BackupNotes } from "./notes.js";
import { startRestore } from "./restore.js";
import { finished, makeRig, type Rig } from "./test-rig.js";

// VM backups as snapshots of the restic repository (state encryption, E2 task 7).

const WIN = "win11-desktop";
const WIN_UUID = "6f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0a02";
const b64 = (text: string) => Buffer.from(text).toString("base64");
const TPM = [{ name: "tpm2-00.permall", data: b64("SEALED-KEYS") }];
const NVRAM = b64("NVRAM-VARS");
const dataKey = randomBytes(32);
const op = () => crypto.randomUUID();

let rig: Rig;

beforeEach(async () => {
	rig = await makeRig({ dataKey, restic: true });
	rig.helper.setFirmware(WIN_UUID, { nvram: NVRAM, tpm: TPM });
});
afterEach(() => rig.dispose());

async function backup(over: Record<string, unknown> = {}) {
	const started = await rig.backups.run({ name: WIN, ...over });
	const view = await finished(rig.jobs, started.jobId);
	return { id: started.backupId, view, jobId: started.jobId };
}

/** Waits until the machine's backup rows are these ones (the retention runs in the background and ends by removing rows). */
async function rowsAre(ids: string[]): Promise<void> {
	for (let i = 0; i < 500; i++) {
		const now = rig.backups.list(WIN_UUID).map((b) => b.id);
		if (now.length === ids.length && ids.every((id) => now.includes(id)))
			return;
		await new Promise((r) => setTimeout(r, 10));
	}
}

describe("a backup into the repository", () => {
	test("is one snapshot with the machine and backup tags, and nothing is written to the share by neod", async () => {
		const { id, view } = await backup();
		expect(view.state).toBe("succeeded");
		const row = rig.backups.get(id);
		expect(row.format).toBe("restic");
		expect(row.state).toBe("succeeded");
		const snapshots = rig.restic?.repo?.snapshots ?? [];
		expect(snapshots).toHaveLength(1);
		expect(snapshots[0]?.tags).toEqual(
			expect.arrayContaining(["neo", `vm:${WIN_UUID}`, `backup:${id}`]),
		);
		expect(snapshots[0]?.paths).toEqual(["/vm"]);
		// The snapshot holds the files of a folder backup: the disks, the definition, the manifest, the checksums, the sealed firmware.
		const files = [...(snapshots[0]?.files?.keys() ?? [])].sort();
		expect(files).toEqual(
			expect.arrayContaining([
				"/vm/SHA256SUMS",
				"/vm/domain.xml",
				"/vm/manifest.json",
				"/vm/vda.qcow2",
			]),
		);
		// No folder of a machine, no qcow2 on the share next to the repository.
		const shareRoot = join(rig.base, "mnt", "nas");
		expect(readdirSync(shareRoot)).toEqual(["neo-backups"]);
		expect(readdirSync(join(shareRoot, "neo-backups"))).toEqual(["repo"]);
		expect(readdirSync(rig.repoDir)).toEqual([]);
		// The staging folder of the job is gone.
		expect(
			existsSync(rig.stagingDir) ? readdirSync(rig.stagingDir) : [],
		).toEqual([]);
	});

	test("the repository password is never in an argument, a parameter or the log", async () => {
		const { jobId } = await backup();
		const password = "r".repeat(43);
		for (const call of rig.restic?.calls ?? []) {
			expect(JSON.stringify(call.args)).not.toContain(password);
			expect(call.password).toBe(password);
		}
		const params = rig.db.$client
			.prepare("select params from job where id = ?")
			.pluck()
			.get(jobId) as string;
		const job = rig.jobs.get(jobId);
		expect(JSON.stringify(job)).not.toContain(password);
		expect(params).not.toContain("assword");
		expect(JSON.parse(params)).toMatchObject({
			restic: { repoDir: rig.repoDir },
		});
		expect(JSON.parse(params)).not.toHaveProperty("machineDir");
	});

	test("the sealed firmware goes in the same snapshot and the staged copy is read back as before", async () => {
		const { id } = await backup({ encryptFirmware: true });
		const snapshot = rig.restic?.repo?.snapshots[0];
		const names = [...(snapshot?.files?.keys() ?? [])];
		expect(names).toEqual(
			expect.arrayContaining([
				"/vm/nvram.qcow2.enc",
				"/vm/tpm/tpm2-00.permall.enc",
			]),
		);
		expect(rig.backups.get(id).firmwareEncrypted).toBe(true);
	});

	test("a repository that is set up but not usable refuses the backup with the reason, and no row is made", async () => {
		const closed = await makeRig({ dataKey });
		// a port whose repository was set up but cannot be used now (a host where it was never set up keeps the folder, see destination.test.ts)
		(closed.backups.deps as { restic?: unknown }).restic = {
			repo: async () => ({
				ok: false,
				configured: true,
				reason: "Set up the backup repository first",
			}),
		};
		await expect(closed.backups.run({ name: WIN })).rejects.toThrow(
			"Set up the backup repository first",
		);
		expect(closed.backups.list()).toEqual([]);
		closed.dispose();
	});

	test("a failed restic run is a failed backup that leaves no staging folder", async () => {
		(rig.restic as NonNullable<typeof rig.restic>).fail.backup =
			"the repository is full";
		const { id, view } = await backup();
		expect(view.state).toBe("failed");
		expect(rig.backups.get(id).state).toBe("failed");
		expect(rig.restic?.repo?.snapshots).toEqual([]);
		expect(
			existsSync(rig.stagingDir) ? readdirSync(rig.stagingDir) : [],
		).toEqual([]);
	});
});

describe("verify, restore and delete of a snapshot", () => {
	test("verify reads the snapshot back (restic --verify) and checks the manifest's checksums", async () => {
		const { id } = await backup();
		const { jobId } = await rig.backups.verify(id);
		const view = await finished(rig.jobs, jobId);
		expect(view.state).toBe("succeeded");
		const restore = rig.restic?.calledWith("restore").at(-1);
		expect(restore?.args).toContain("--verify");
		expect(rig.backups.get(id).verifiedAt).not.toBeNull();
		expect(
			existsSync(rig.stagingDir) ? readdirSync(rig.stagingDir) : [],
		).toEqual([]);
	});

	test("a snapshot whose file changed fails the verification", async () => {
		const { id } = await backup();
		const snapshot = rig.restic?.repo?.snapshots[0];
		snapshot?.files?.set("/vm/vda.qcow2", Buffer.from("not the disk"));
		const { jobId } = await rig.backups.verify(id);
		const view = await finished(rig.jobs, jobId);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/damaged/);
	});

	test("restore as a new machine works from the snapshot, firmware included", async () => {
		const { id } = await backup({ encryptFirmware: true });
		const started = await startRestore(rig.backups, {
			backupId: id,
			mode: "new",
			name: "restored",
			startAfter: false,
			opId: op(),
		} as RestoreInput);
		const view = await finished(rig.jobs, started.jobId);
		expect(view.state).toBe("succeeded");
		const made = await rig.vm.get("restored");
		expect(made?.disks.map((d) => d.volume)).toEqual(["restored-vda.qcow2"]);
		expect(rig.helper.firmware(made?.id as string)).toEqual({
			nvram: NVRAM,
			tpm: TPM,
		});
		expect(started.firmware).toBe("restore");
		// the snapshot was brought back as the job's own user, and the folder it used is gone
		expect(
			rig.restic?.shells.some((s) => s.args.join(" ").includes("chown")),
		).toBe(true);
		// restic restored as root: before the folder is handed to neo, whatever is not a plain file or folder (a device node, a
		// link, a pipe) is deleted and the setuid and setgid bits are cleared, and the owner is set without following links (m6)
		const give = rig.restic?.shells.find((s) =>
			s.args.join(" ").includes("chown"),
		);
		const script = give?.args[1] ?? "";
		expect(script).toContain("find /out ! -type f ! -type d -delete");
		expect(script).toContain("chmod -R u-s,g-s /out");
		expect(script).toContain("chown -R -h");
		expect(script.indexOf("-delete")).toBeLessThan(script.indexOf("chown"));
		expect(script.indexOf("u-s,g-s")).toBeLessThan(script.indexOf("chown"));
		expect(
			existsSync(rig.stagingDir) ? readdirSync(rig.stagingDir) : [],
		).toEqual([]);
	});

	test("an old plaintext folder backup is still restorable beside the snapshots", async () => {
		// a backup made before the repository existed: the same rig without the port
		const folderRig = await makeRig({ dataKey });
		folderRig.helper.setFirmware(WIN_UUID, { nvram: NVRAM, tpm: TPM });
		const started = await folderRig.backups.run({
			name: WIN,
			target: { mount: "nas", folder: "neo-backups/vms" },
		});
		await finished(folderRig.jobs, started.jobId);
		expect(folderRig.backups.get(started.backupId).format).toBe("folder");
		const restored = await startRestore(folderRig.backups, {
			backupId: started.backupId,
			mode: "new",
			name: "old-restored",
			startAfter: false,
			opId: op(),
		} as RestoreInput);
		expect((await finished(folderRig.jobs, restored.jobId)).state).toBe(
			"succeeded",
		);
		folderRig.dispose();
	});

	test("delete forgets the snapshot and drops the row", async () => {
		const { id } = await backup();
		await rig.backups.delete(id);
		expect(rig.restic?.repo?.snapshots).toEqual([]);
		expect(rig.restic?.calledWith("forget")).toHaveLength(1);
		expect(() => rig.backups.get(id)).toThrow();
	});
});

describe("a snapshot stays tied to the repository it was made in (review 5, m8)", () => {
	const paramsOf = (jobId: string) =>
		JSON.parse(
			rig.db.$client
				.prepare("select params from job where id = ?")
				.pluck()
				.get(jobId) as string,
		);

	test("when the Docker backups move to another folder the old snapshot is still found where it is", async () => {
		const { id } = await backup();
		expect(rig.backups.store.get(id)?.repoDir).toBe(rig.repoDir);
		// the owner points the Docker backups at another folder
		rig.world.repoDir = `${rig.repoDir}-new`;
		const verify = await rig.backups.verify(id);
		expect(paramsOf(verify.jobId).restic.repoDir).toBe(rig.repoDir);
		await finished(rig.jobs, verify.jobId);
		// a backup made now goes to the new place, and carries it
		rig.now.value += 60_000;
		const second = await backup();
		expect(rig.backups.store.get(second.id)?.repoDir).toBe(
			`${rig.repoDir}-new`,
		);
	});

	test("a row from before the column existed has no folder of its own and uses the repository as it is now", async () => {
		const { id } = await backup();
		rig.backups.store.update(id, { repoDir: null });
		rig.world.repoDir = `${rig.repoDir}-new`;
		const verify = await rig.backups.verify(id);
		expect(paramsOf(verify.jobId).restic.repoDir).toBe(`${rig.repoDir}-new`);
		await finished(rig.jobs, verify.jobId);
	});

	test("retention forgets a snapshot in the repository that holds it, not in the one that is current now", async () => {
		await rig.backups.setSchedule(
			WIN,
			{
				enabled: false,
				at: "03:30",
				days: [],
				target: { mount: "nas", folder: "neo-backups/vms" },
				encryptFirmware: false,
				excludeDisks: [],
			},
			{ daily: 1, weekly: 0, monthly: 0 },
		);
		const old = await backup();
		rig.world.repoDir = `${rig.repoDir}-new`;
		rig.now.value += 24 * 3_600_000;
		const fresh = await backup();
		await rowsAre([fresh.id]);
		const forgot = rig.restic?.calledWith("forget") ?? [];
		// the old snapshot is in the old repository: it is forgotten there, not through the new one
		expect(forgot.length).toBeGreaterThan(0);
		for (const call of forgot)
			expect(call.spec.mounts.find((m) => m.target === "/repo")?.source).toBe(
				rig.repoDir,
			);
		expect(old.id).not.toBe(fresh.id);
	});
});

describe("retention", () => {
	test("forgets the snapshots the policy no longer keeps, never the newest", async () => {
		await rig.backups.setSchedule(
			WIN,
			{
				enabled: false,
				at: "03:30",
				days: [],
				target: { mount: "nas", folder: "neo-backups/vms" },
				encryptFirmware: false,
				excludeDisks: [],
			},
			{ daily: 1, weekly: 0, monthly: 0 },
		);
		const ids: string[] = [];
		for (let i = 0; i < 3; i++) {
			rig.now.value += 24 * 3_600_000;
			ids.push((await backup()).id);
		}
		// finish() prunes in the background: the rows go when the forget is over
		await rowsAre([ids[2] as string]);
		expect(rig.backups.list(WIN_UUID).map((b) => b.id)).toEqual([ids[2]]);
		expect(rig.restic?.repo?.snapshots).toHaveLength(1);
		// every snapshot the policy forgets is logged with the backup it belonged to, and is an audit entry (review 8, N3-m3; review 7, N2-m7)
		const policy = rig.info.filter(
			(i) =>
				i.message ===
				"backup retention forgot a snapshot the policy no longer keeps",
		);
		expect(policy.map((i) => i.detail.backup).sort()).toEqual(
			[ids[0], ids[1]].sort(),
		);
		for (const i of policy) {
			expect(i.detail.machine).toBe(WIN_UUID);
			expect(i.detail.snapshot).toEqual(expect.any(String));
		}
		const audited = rig.audit.filter(
			(a) => a.action === "backup retention forgot a VM backup snapshot",
		);
		expect(audited).toHaveLength(2);
		expect(audited[0]).toMatchObject({
			target: `vm:${WIN_UUID}`,
			detail: { reason: "policy", machine: WIN_UUID },
		});
		expect(audited.map((a) => a.detail?.backup).sort()).toEqual(
			[ids[0], ids[1]].sort(),
		);
	});
});

const KEEP_ALL = { daily: 30, weekly: 0, monthly: 0 };
const SCHEDULE: Parameters<typeof rig.backups.setSchedule>[1] = {
	enabled: false,
	at: "03:30",
	days: [],
	target: { mount: "nas", folder: "neo-backups/vms" },
	encryptFirmware: false,
	excludeDisks: [],
};

describe("snapshots that no backup owns, and prunes that overlap (review 6, N-I1, N-m6)", () => {
	const hour = 3_600_000;
	const tags = (id: string) => ["neo", `vm:${WIN_UUID}`, `backup:${id}`];
	const row = (id: string, state: "failed" | "running", at: number) =>
		rig.backups.store.insert({
			id,
			machineUuid: WIN_UUID,
			machineName: WIN,
			mount: "nas",
			path: "x",
			state,
			kind: "manual",
			startedAt: at,
			finishedAt: state === "failed" ? at : null,
			bytes: 0,
			consistent: null,
			firmwareEncrypted: false,
			message: state === "failed" ? "Cancelled" : null,
		} as never);
	const left = () => (rig.restic?.repo?.snapshots ?? []).map((s) => s.id);

	test("a snapshot a cancelled backup left behind (its row is failed) is forgotten by the next retention after the grace, and the forget is logged; young ones and the ones of rows that are fine stay", async () => {
		await rig.backups.setSchedule(WIN, { ...SCHEDULE }, KEEP_ALL);
		const kept = await backup();
		const old = rig.now.value - hour;
		const failedId = "failed00000";
		row(failedId, "failed", old);
		const failed = rig.restic?.seed({
			time: old,
			tags: tags(failedId),
			paths: ["/vm"],
		});
		const youngId = "young000000";
		row(youngId, "failed", rig.now.value);
		const young = rig.restic?.seed({
			time: rig.now.value,
			tags: tags(youngId),
			paths: ["/vm"],
		});
		// someone else's snapshot (another machine, no backup tag) is never touched
		const other = rig.restic?.seed({
			time: old,
			tags: ["neo", "vm:other"],
			paths: ["/vm"],
		});
		rig.now.value += 10 * 60_000;
		await rig.backups.prune(WIN_UUID, "nas");
		expect(left()).not.toContain(failed?.id);
		expect(left()).toContain(young?.id);
		expect(left()).toContain(other?.id);
		expect(left()).toContain(rig.backups.store.get(kept.id)?.snapshotId);
		expect(rig.backups.list(WIN_UUID).map((b) => b.id)).toContain(kept.id);
		// every snapshot neo forgets on its own is logged, with the backup it belonged to
		expect(rig.info).toContainEqual(
			expect.objectContaining({
				detail: expect.objectContaining({
					snapshot: failed?.id,
					backup: failedId,
					machine: WIN_UUID,
				}),
			}),
		);
		// and it is an audit entry: retention is the one place where neo deletes backups without the owner clicking
		expect(rig.audit).toContainEqual({
			action: "backup retention forgot a VM backup snapshot",
			target: `vm:${WIN_UUID}`,
			detail: {
				machine: WIN_UUID,
				backup: failedId,
				snapshot: failed?.id,
				reason: "failed backup",
			},
		});
	});

	test("a row that startup marked failed is not evidence: its snapshot stays and is counted on Home (review 8, N3-m1)", async () => {
		await rig.backups.setSchedule(WIN, { ...SCHEDULE }, KEEP_ALL);
		await backup();
		// the database was rolled back to a copy taken while a backup ran: the row is `running` again, its job is gone
		const at = rig.now.value - 2 * hour;
		const lostId = "lost0000000";
		rig.backups.store.insert({
			id: lostId,
			machineUuid: WIN_UUID,
			machineName: WIN,
			mount: "nas",
			path: "x",
			state: "running",
			kind: "manual",
			startedAt: at,
			finishedAt: null,
			bytes: 0,
			consistent: null,
			firmwareEncrypted: false,
			message: null,
			jobId: null,
		} as never);
		const good = rig.restic?.seed({
			time: at,
			tags: tags(lostId),
			paths: ["/vm"],
		});
		// a backup that failed while neo watched: its snapshot is a leftover
		const failedId = "failed00001";
		row(failedId, "failed", at);
		const leftover = rig.restic?.seed({
			time: at,
			tags: tags(failedId),
			paths: ["/vm"],
		});
		await rig.backups.reconcile();
		expect(rig.backups.store.get(lostId)?.state).toBe("failed");
		await rig.backups.prune(WIN_UUID, "nas");
		expect(left()).toContain(good?.id);
		expect(left()).not.toContain(leftover?.id);
		const item = rig.backups
			.attention()
			.find((i) => i.id === "vm-backup-snapshots-unowned");
		expect(item?.title).toContain("1 VM backup snapshot");
		// and after another day, still
		rig.now.value += 24 * hour;
		await rig.backups.prune(WIN_UUID, "nas");
		expect(left()).toContain(good?.id);
	});

	test("a job that was interrupted is not evidence either (review 8, N3-m1)", async () => {
		await rig.backups.setSchedule(WIN, { ...SCHEDULE }, KEEP_ALL);
		await backup();
		const at = rig.now.value - 2 * hour;
		const id = "interrupt00";
		rig.backups.store.insert({
			id,
			machineUuid: WIN_UUID,
			machineName: WIN,
			mount: "nas",
			path: "x",
			state: "running",
			kind: "manual",
			startedAt: at,
			finishedAt: null,
			bytes: 0,
			consistent: null,
			firmwareEncrypted: false,
			message: null,
			jobId: "job-interrupted",
		} as never);
		const snap = rig.restic?.seed({ time: at, tags: tags(id), paths: ["/vm"] });
		const realGet = rig.jobs.get.bind(rig.jobs);
		rig.jobs.get = ((jobId: string) =>
			jobId === "job-interrupted"
				? ({ id: jobId, state: "interrupted", message: "x" } as never)
				: realGet(jobId)) as typeof rig.jobs.get;
		await rig.backups.reconcile();
		await rig.backups.prune(WIN_UUID, "nas");
		expect(rig.backups.store.get(id)?.state).toBe("failed");
		expect(left()).toContain(snap?.id);
	});

	test("fifty snapshots of the machine: the leftovers go, everything else stays, and the owned ones are counted from the whole list", async () => {
		await rig.backups.setSchedule(WIN, { ...SCHEDULE }, KEEP_ALL);
		const kept = await backup();
		const at = rig.now.value - 2 * hour;
		const leftovers: string[] = [];
		const others: string[] = [];
		for (let i = 0; i < 49; i++) {
			const id = `many${String(i).padStart(7, "0")}`;
			if (i % 7 === 0) {
				row(id, "failed", at - i * hour);
				const s = rig.restic?.seed({
					time: at - i * hour,
					tags: tags(id),
					paths: ["/vm"],
				});
				leftovers.push(s?.id as string);
			} else {
				// no row: not evidence, kept
				const s = rig.restic?.seed({
					time: at - i * hour,
					tags: tags(id),
					paths: ["/vm"],
				});
				others.push(s?.id as string);
			}
		}
		await rig.backups.prune(WIN_UUID, "nas");
		for (const id of leftovers) expect(left()).not.toContain(id);
		for (const id of others) expect(left()).toContain(id);
		expect(left()).toContain(rig.backups.store.get(kept.id)?.snapshotId);
		const item = rig.backups
			.attention()
			.find((i) => i.id === "vm-backup-snapshots-unowned");
		expect(item?.title).toContain(`${others.length} VM backup snapshots`);
	});

	test("a list that cannot be read forgets nothing, and the snapshots counted as unowned stay counted", async () => {
		await rig.backups.setSchedule(WIN, { ...SCHEDULE }, KEEP_ALL);
		await backup();
		const at = rig.now.value - 2 * hour;
		for (let i = 0; i < 6; i++)
			rig.restic?.seed({
				time: at - i * hour,
				tags: tags(`gone${i}`),
				paths: ["/vm"],
			});
		const failedId = "failed00002";
		row(failedId, "failed", at);
		const leftover = rig.restic?.seed({
			time: at,
			tags: tags(failedId),
			paths: ["/vm"],
		});
		await rig.backups.prune(WIN_UUID, "nas");
		expect(left()).not.toContain(leftover?.id);
		const counted = () =>
			rig.backups
				.attention()
				.find((i) => i.id === "vm-backup-snapshots-unowned")?.title;
		expect(counted()).toContain("6 VM backup snapshots");

		// the same again with a list that is cut: nothing is forgotten, nothing is called gone, the Home item stays
		const another = "failed00003";
		row(another, "failed", at);
		const second = rig.restic?.seed({
			time: at,
			tags: tags(another),
			paths: ["/vm"],
		});
		if (rig.restic) rig.restic.cutList = 1500;
		const before = rig.errors.length;
		const forgets = rig.restic?.calledWith("forget").length;
		await rig.backups.prune(WIN_UUID, "nas");
		expect(left()).toContain(second?.id);
		expect(rig.errors.length).toBeGreaterThan(before);
		expect(rig.restic?.calledWith("forget").length).toBe(forgets);
		expect(counted()).toContain("6 VM backup snapshots");
	});

	test("a crash between the failed row and the lost note leaves neither (review 9, m16)", async () => {
		await rig.backups.setSchedule(WIN, { ...SCHEDULE }, KEEP_ALL);
		const id = "crash000000";
		rig.backups.store.insert({
			id,
			machineUuid: WIN_UUID,
			machineName: WIN,
			mount: "nas",
			path: "x",
			state: "running",
			kind: "manual",
			startedAt: rig.now.value - 2 * hour,
			finishedAt: null,
			bytes: 0,
			consistent: null,
			firmwareEncrypted: false,
			message: null,
			jobId: null,
		} as never);
		const real = (rig.backups as unknown as { markLost: (id: string) => void })
			.markLost;
		(rig.backups as unknown as { markLost: (id: string) => void }).markLost =
			() => {
				throw new Error("power cut");
			};
		await expect(rig.backups.reconcile()).rejects.toThrow("power cut");
		// the row is still running: the failed state was rolled back with the note that never came
		expect(rig.backups.store.get(id)?.state).toBe("running");
		(rig.backups as unknown as { markLost: (id: string) => void }).markLost =
			real;
		await rig.backups.reconcile();
		expect(rig.backups.store.get(id)?.state).toBe("failed");
	});

	test("the list of snapshots no row owns survives a restart of neod (review 8, N3-m2), and goes when the snapshot does", async () => {
		await rig.backups.setSchedule(WIN, { ...SCHEDULE }, KEEP_ALL);
		await backup();
		const noRow = rig.restic?.seed({
			time: rig.now.value - hour,
			tags: tags("noRow00000b"),
			paths: ["/vm"],
		});
		rig.now.value += 10 * 60_000;
		await rig.backups.prune(WIN_UUID, "nas");
		const restarted = new BackupService(rig.backups.deps);
		// before any backup of that machine has finished again: the item is there
		expect(
			restarted.attention().find((i) => i.id === "vm-backup-snapshots-unowned")
				?.title,
		).toBe("1 VM backup snapshot in the repository has no entry in neod");
		// the owner removes the snapshot with restic: the next look clears the item, also after another restart
		if (rig.restic?.repo)
			rig.restic.repo.snapshots = rig.restic.repo.snapshots.filter(
				(s) => s.id !== noRow?.id,
			);
		await restarted.prune(WIN_UUID, "nas");
		expect(
			restarted.attention().some((i) => i.id === "vm-backup-snapshots-unowned"),
		).toBe(false);
		expect(
			new BackupService(rig.backups.deps)
				.attention()
				.some((i) => i.id === "vm-backup-snapshots-unowned"),
		).toBe(false);
		restarted.stop();
	});

	test("an older repository that is down is reported once a day, not after every finished backup (review 7, N2-m6)", async () => {
		await rig.backups.setSchedule(
			WIN,
			{ ...SCHEDULE },
			{ daily: 1, weekly: 0, monthly: 0 },
		);
		await backup();
		rig.world.repoDir = `${rig.repoDir}-new`;
		rig.now.value += 24 * hour;
		if (rig.restic) rig.restic.fail = { forget: "the share is gone" };
		await backup();
		await rig.backups.pruned();
		const older = () =>
			rig.errors.filter(
				(e) =>
					e.what === "backup retention could not forget in an older repository",
			);
		expect(older()).toHaveLength(1);
		await rig.backups.prune(WIN_UUID, "nas");
		await rig.backups.prune(WIN_UUID, "nas");
		expect(older()).toHaveLength(1);
		rig.now.value += 25 * hour;
		await rig.backups.prune(WIN_UUID, "nas");
		expect(older()).toHaveLength(2);
	});

	test("a snapshot that has no row at all is kept, logged and reported on Home, never forgotten (review 7, N2-I1)", async () => {
		await rig.backups.setSchedule(WIN, { ...SCHEDULE }, KEEP_ALL);
		await backup();
		const noRow = rig.restic?.seed({
			time: rig.now.value - hour,
			tags: tags("noRow00000a"),
			paths: ["/vm"],
		});
		rig.now.value += 10 * 60_000;
		await rig.backups.prune(WIN_UUID, "nas");
		expect(left()).toContain(noRow?.id);
		expect(rig.restic?.calledWith("forget") ?? []).toHaveLength(0);
		expect(rig.info).toContainEqual(
			expect.objectContaining({
				detail: expect.objectContaining({
					machine: WIN_UUID,
					snapshots: [noRow?.id],
				}),
			}),
		);
		const item = rig.backups
			.attention()
			.find((i) => i.id === "vm-backup-snapshots-unowned");
		expect(item?.title).toBe(
			"1 VM backup snapshot in the repository has no entry in neod",
		);
		expect(item?.detail).toContain("kept");
		expect(item?.detail).toContain(WIN);
		// another prune does not log the same snapshot again
		const lines = rig.info.length;
		await rig.backups.prune(WIN_UUID, "nas");
		expect(rig.info).toHaveLength(lines);
		expect(left()).toContain(noRow?.id);
	});

	test("the snapshot of a backup that still runs stays, however long ago restic started it (review 7, N2-m5)", async () => {
		await rig.backups.setSchedule(WIN, { ...SCHEDULE }, KEEP_ALL);
		await backup();
		const startedAt = rig.now.value - 5 * hour;
		row("running0000", "running", startedAt);
		const running = rig.restic?.seed({
			time: startedAt,
			tags: tags("running0000"),
			paths: ["/vm"],
		});
		await rig.backups.prune(WIN_UUID, "nas");
		expect(left()).toContain(running?.id);
		expect(
			rig.backups
				.attention()
				.some((i) => i.id === "vm-backup-snapshots-unowned"),
		).toBe(false);
	});

	test("after a rollback with the database copy the rows of the newest backups are gone, and every one of their snapshots stays (review 7, N2-I1)", async () => {
		await rig.backups.setSchedule(WIN, { ...SCHEDULE }, KEEP_ALL);
		const made: string[] = [];
		const rows: string[] = [];
		for (let i = 0; i < 3; i++) {
			rig.now.value += 24 * hour;
			const { id } = await backup();
			rows.push(id);
			made.push(rig.backups.store.get(id)?.snapshotId as string);
		}
		// the database copy was taken after the first backup: the rows of the two newer ones are gone, their snapshots are not
		for (const id of rows.slice(1)) rig.backups.store.remove(id);
		// days later: the next backup finishes and its retention runs
		rig.now.value += 24 * hour;
		const next = await backup();
		await rowsAre([rows[0] as string, next.id]);
		await rig.backups.prune(WIN_UUID, "nas");
		for (const id of made) expect(left()).toContain(id);
		expect(left()).toHaveLength(4);
		expect(
			rig.backups
				.attention()
				.find((i) => i.id === "vm-backup-snapshots-unowned")?.title,
		).toBe("2 VM backup snapshots in the repository have no entry in neod");
	});

	test("a cancelled restic backup stops restic first, leaves no staging folder, and its row says Cancelled", async () => {
		const events: string[] = [];
		if (rig.restic)
			rig.restic.onBackup = (spec) =>
				new Promise((_, reject) =>
					spec.signal?.addEventListener("abort", () => {
						events.push("restic stopped");
						reject(new Error("docker was cancelled"));
					}),
				);
		const started = await rig.backups.run({ name: WIN });
		for (let i = 0; i < 500 && !rig.restic?.calledWith("backup").length; i++)
			await new Promise((r) => setTimeout(r, 10));
		expect(existsSync(join(rig.stagingDir, started.jobId))).toBe(true);
		await rig.jobs.cancel(started.jobId);
		await finished(rig.jobs, started.jobId);
		events.push(
			existsSync(join(rig.stagingDir, started.jobId))
				? "staging still there"
				: "staging gone",
		);
		expect(events).toEqual(["restic stopped", "staging gone"]);
		expect(rig.backups.get(started.backupId).state).toBe("failed");
		expect(rig.backups.get(started.backupId).message).toBe("Cancelled");
	});

	test("the policy is the machine's: a snapshot made when the target was another share is pruned too (N-m7)", async () => {
		await rig.backups.setSchedule(
			WIN,
			{ ...SCHEDULE },
			{ daily: 1, weekly: 0, monthly: 0 },
		);
		const old = await backup();
		rig.backups.store.update(old.id, { mount: "oldshare" });
		rig.now.value += 24 * 3_600_000;
		const fresh = await backup();
		await rowsAre([fresh.id]);
		expect(rig.restic?.repo?.snapshots).toHaveLength(1);
	});

	test("two prunes of one machine never run together: the second starts from the rows the first left", async () => {
		await rig.backups.setSchedule(WIN, { ...SCHEDULE }, KEEP_ALL);
		for (let i = 0; i < 3; i++) {
			rig.now.value += 24 * 3_600_000;
			await backup();
		}
		// the rows are applied (and each one's retention started) a moment after the job ends
		for (
			let i = 0;
			i < 500 &&
			rig.backups.list(WIN_UUID).filter((b) => b.state === "succeeded").length <
				3;
			i++
		)
			await new Promise((r) => setTimeout(r, 10));
		await rig.backups.pruned();
		await rig.backups.setSchedule(
			WIN,
			{ ...SCHEDULE },
			{ daily: 1, weekly: 0, monthly: 0 },
		);
		let active = 0;
		let most = 0;
		if (rig.restic)
			rig.restic.onForget = async () => {
				active += 1;
				most = Math.max(most, active);
				await new Promise((r) => setTimeout(r, 30));
				active -= 1;
			};
		const before = rig.restic?.calledWith("forget").length ?? 0;
		const [a, b] = await Promise.all([
			rig.backups.prune(WIN_UUID, "nas"),
			rig.backups.prune(WIN_UUID, "nas"),
		]);
		expect(most).toBe(1);
		// the second one found nothing left to forget, instead of forgetting the same snapshots again
		expect(a).toHaveLength(2);
		expect(b).toEqual([]);
		expect((rig.restic?.calledWith("forget").length ?? 0) - before).toBe(1);
	});
});

// keeps the reader honest about what the fake stands for
test("the fake repository content is what the job staged", async () => {
	const { id } = await backup();
	const manifest =
		rig.restic?.repo?.snapshots[0]?.files?.get("/vm/manifest.json");
	expect(JSON.parse((manifest as Buffer).toString("utf8")).machine.uuid).toBe(
		WIN_UUID,
	);
	expect(id).toMatch(/^[a-z0-9]{12}$/);
});

describe("a backup of your own and the schedule (snapshots)", () => {
	test("a manual backup at 18:00 does not remove the scheduled one of 02:00", async () => {
		const run = async (at: number, kind: "scheduled" | "manual") => {
			rig.now.value = at;
			const started = await rig.backups.run({ name: WIN }, kind);
			await finished(rig.jobs, started.jobId);
			await rig.backups.pruned();
			return started.backupId;
		};
		await run(Date.UTC(2027, 0, 19, 2, 0), "scheduled");
		const night = await run(Date.UTC(2027, 0, 20, 2, 0), "scheduled");
		await run(Date.UTC(2027, 0, 20, 18, 0), "manual");
		await rig.backups.prune(WIN_UUID, "nas");
		expect(rig.backups.list(WIN_UUID).map((b) => b.id)).toContain(night);
	});
});

describe("the safety copy an update takes, as the server wires it", () => {
	test("is the backup that stays 30 days", async () => {
		const copy = await safetyBackups(rig.backups).runBeforeUpdate({
			name: WIN,
		});
		await finished(rig.jobs, copy.jobId);
		expect(new BackupNotes(rig.db).all().get(copy.backupId)?.keep).toBe("30d");
	});
});

describe("notes of machine backups", () => {
	const nightly = async (kind: "scheduled" | "manual" = "scheduled") => {
		rig.now.value += 24 * 3_600_000;
		const started = await rig.backups.run({ name: WIN }, kind);
		await finished(rig.jobs, started.jobId);
		await rig.backups.pruned();
		return started.backupId;
	};
	const ONE_DAY = () =>
		rig.backups.setSchedule(WIN, SCHEDULE, {
			daily: 1,
			weekly: 0,
			monthly: 0,
		});
	const noted = () => new BackupNotes(rig.db);
	const ids = () => rig.backups.list(WIN_UUID).map((b) => b.id);

	test("a kept backup stays and takes no place; a deleted one takes its note along", async () => {
		await ONE_DAY();
		const kept = await nightly();
		noted().set(kept, `vm-${WIN_UUID}`, { note: "v4", keep: "forever" }, 1);
		await nightly();
		const last = await nightly();
		await rig.backups.prune(WIN_UUID, "nas");
		expect(ids().sort()).toEqual([kept, last].sort());
		await rig.backups.delete(kept);
		expect(noted().all().size).toBe(0);
	});

	test("the copy before an automatic update stays 30 days and then goes", async () => {
		await ONE_DAY();
		rig.now.value += 24 * 3_600_000;
		const copy = await rig.backups.runBeforeUpdate({ name: WIN });
		await finished(rig.jobs, copy.jobId);
		await rig.backups.pruned();
		expect(noted().all().get(copy.backupId)?.keep).toBe("30d");
		rig.now.value += 27 * 24 * 3_600_000;
		const within = await nightly();
		await rig.backups.prune(WIN_UUID, "nas");
		expect(ids().sort()).toEqual([copy.backupId, within].sort());
		rig.now.value += 2 * 24 * 3_600_000;
		const after = await nightly();
		await rig.backups.prune(WIN_UUID, "nas");
		expect(ids()).toEqual([after]);
	});

	test("a copy an older version made before an update is thinned as before, a backup of your own is not", async () => {
		rig.db.$client.exec(
			`update setting set value = '${Date.UTC(2100, 0, 1)}' where key = 'backup.keep-since'`,
		);
		await rig.backups.setSchedule(WIN, SCHEDULE, {
			daily: 1,
			weekly: 0,
			monthly: 3,
		});
		rig.now.value = Date.UTC(2027, 0, 4, 1, 0);
		const night = async () => nightly();
		await night();
		rig.now.value -= 23 * 3_600_000;
		const safety = await nightly("manual");
		rig.now.value -= 23 * 3_600_000;
		const own = await nightly("manual");
		rig.db.$client
			.prepare(
				"insert into auto_update_item (id, kind, ref, name, created_at, updated_at) values ('i1', 'vm', ?, 'w', 0, 0)",
			)
			.run(WIN_UUID);
		rig.db.$client
			.prepare(
				"insert into auto_update_run (id, item_id, started_at, steps, held, safety) values ('r1', 'i1', 0, '[]', '[]', ?)",
			)
			.run(JSON.stringify({ kind: "vm-backup", backupId: safety }));
		await night();
		await rig.backups.prune(WIN_UUID, "nas");
		expect(ids()).toContain(own);
		expect(ids()).not.toContain(safety);
	});

	test("a backup the clean-up is removing says so while it does", async () => {
		await ONE_DAY();
		const first = await nightly();
		const seen: boolean[] = [];
		(rig.restic as NonNullable<typeof rig.restic>).onForget = () => {
			seen.push(rig.backups.isBeingRemoved(first));
		};
		await nightly();
		await rig.backups.prune(WIN_UUID, "nas");
		expect(seen).toEqual([true]);
		expect(rig.backups.isBeingRemoved(first)).toBe(false);
	});

	test("every backup the clean-up picked takes no choice, in the second repository too", async () => {
		await rig.backups.setSchedule(WIN, SCHEDULE, KEEP_ALL);
		const first = await nightly();
		rig.world.repoDir = `${rig.repoDir}-new`;
		const second = await nightly();
		await nightly();
		const seen: boolean[][] = [];
		(rig.restic as NonNullable<typeof rig.restic>).onForget = () => {
			seen.push([first, second].map((id) => rig.backups.isBeingRemoved(id)));
		};
		await ONE_DAY();
		await rig.backups.prune(WIN_UUID, "nas");
		expect(seen.length).toBeGreaterThan(1);
		expect(seen[0]).toEqual([true, true]);
	});

	test("folder backups are out of reach unless they are on the share the clean-up works on: the repository's", async () => {
		await rig.backups.setSchedule(WIN, SCHEDULE, KEEP_ALL);
		const onRepositoryShare = await nightly();
		const onScheduleShare = await nightly();
		const asFolder = (id: string, mount: string) =>
			rig.db.$client
				.prepare(
					"update vm_backup set format = 'folder', mount = ? where id = ?",
				)
				.run(mount, id);
		asFolder(onRepositoryShare, "nas");
		asFolder(onScheduleShare, "other");
		rig.db.$client.exec(
			"update backup_schedule set target = json_set(target, '$.mount', 'other')",
		);
		expect([...rig.backups.outOfReach(WIN_UUID)]).toEqual([onScheduleShare]);
		// after a start, before the repository is looked at: the newest backup says where it is
		const restart = () => {
			(rig.backups as unknown as { dest: null }).dest = null;
		};
		restart();
		expect([...rig.backups.outOfReach(WIN_UUID)]).toEqual([onRepositoryShare]);
		await nightly();
		restart();
		expect([...rig.backups.outOfReach(WIN_UUID)]).toEqual([onScheduleShare]);
	});

	test("nothing is removed while the notes cannot be read", async () => {
		await ONE_DAY();
		const first = await nightly();
		rig.db.$client.exec("drop table backup_note");
		const second = await nightly();
		await rig.backups.prune(WIN_UUID, "nas");
		expect(ids().sort()).toEqual([first, second].sort());
		expect(rig.restic?.repo?.snapshots).toHaveLength(2);
	});
});
