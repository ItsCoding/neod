import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	asideScript,
	STAMP,
	VolumeRestoreParams,
} from "../../jobs/kinds/volume-restore.js";
import { selectToKeep } from "../retention.js";
import { stampOf } from "./service.js";
import {
	APP_COMPOSE,
	DB_COMPOSE,
	type DockerBackupRig,
	dockerBackupRig,
} from "./test-support.js";

let rig: DockerBackupRig;
beforeEach(async () => {
	rig = await dockerBackupRig();
});
afterEach(async () => {
	await rig.close();
});

const DAY = 24 * 3_600_000;
const opId = () => crypto.randomUUID();

/** A backed-up stack `app` with one snapshot; returns its id. */
async function backedUp(compose = APP_COMPOSE, stack = "app"): Promise<string> {
	await rig.setUp();
	await rig.deploy(stack, compose);
	const { jobId } = await rig.service.runNow(stack);
	await rig.done(jobId);
	const id = rig.restic.repo?.snapshots.at(-1)?.id;
	if (!id) throw new Error("no snapshot");
	return id;
}

describe("retention", () => {
	test("old snapshots of the stack go by the policy, in one forget, and other stacks keep theirs", async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		await rig.service.update({
			retention: { daily: 2, weekly: 0, monthly: 0 },
		});
		const now = rig.h.now.value;
		const old = [1, 2, 3, 4].map((d) =>
			rig.history({
				time: now - d * DAY,
				tags: ["neo", "stack:app"],
				paths: ["/data/app_data"],
			}),
		);
		const other = rig.restic.seed({
			time: now - 5 * DAY,
			tags: ["neo", "stack:other"],
			paths: ["/data/x"],
		});
		const stack = rig.h.service.store.byName("app") as { id: string };
		const jobId = await rig.service
			.subjectKind()
			.start({ kind: "stack", stackId: stack.id });
		await rig.done(jobId as string);
		expect(rig.h.jobs.get(jobId as string)?.state).toBe("succeeded");
		const left = rig.restic.repo?.snapshots.map((s) => s.id) ?? [];
		expect(left).toContain(old[0]?.id);
		expect(left).toContain(other.id);
		for (const gone of old.slice(1)) expect(left).not.toContain(gone.id);
		const forgets = rig.restic.calledWith("forget");
		expect(forgets).toHaveLength(1);
		// restic's own --keep-* counts days in UTC: the host-zone policy decides, restic only deletes the ids
		expect(forgets[0]?.args.some((a) => a.startsWith("--keep"))).toBe(false);
		expect(rig.h.jobs.get(jobId as string)?.result).toMatchObject({
			forgotten: 3,
		});
	});

	test("sixty snapshots of a stack: exactly what the keep rules say goes, never the newest or a pre-update one", async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		const policy = { daily: 7, weekly: 4, monthly: 6 };
		await rig.service.update({ retention: policy });
		const now = rig.h.now.value;
		const old = Array.from({ length: 60 }, (_, i) =>
			rig.history({
				time: now - (i + 1) * DAY,
				tags: ["neo", "stack:app"],
				paths: ["/data/app_data"],
			}),
		);
		const safety = [3, 40].map((d) =>
			rig.restic.seed({
				time: now - d * DAY - 3_600_000,
				tags: ["neo", "stack:app", "pre-update"],
				paths: ["/data/app_data"],
			}),
		);
		const other = rig.restic.seed({
			time: now - 70 * DAY,
			tags: ["neo", "stack:other"],
			paths: ["/data/x"],
		});
		const { jobId } = await rig.service.runNow("app");
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		const made = rig.restic.repo?.snapshots.find(
			(s) =>
				s.tags.includes("stack:app") &&
				!s.tags.includes("pre-update") &&
				!old.some((o) => o.id === s.id),
		);
		expect(made).toBeDefined();
		const series = [
			...old.map((s) => ({ id: s.id, createdAt: s.time })),
			{ id: made?.id as string, createdAt: made?.time as number },
		];
		// the rule picks among the scheduled ones; the one the owner started now stays on its own time
		const keep = selectToKeep(
			series.slice(0, old.length),
			policy,
			rig.zone.value,
		);
		keep.add(made?.id as string);
		expect(keep.size).toBeLessThan(series.length);
		const left = new Set(rig.restic.repo?.snapshots.map((s) => s.id));
		for (const s of series) expect(left.has(s.id), s.id).toBe(keep.has(s.id));
		expect(left.has(made?.id as string)).toBe(true);
		for (const s of safety) expect(left.has(s.id)).toBe(true);
		expect(left.has(other.id)).toBe(true);
		expect(rig.h.jobs.get(jobId)?.result).toMatchObject({
			forgotten: series.length - keep.size,
			note: null,
		});
	});

	test("a list of snapshots that cannot be read forgets nothing, and the run carries the retention note", async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		await rig.service.update({
			retention: { daily: 1, weekly: 0, monthly: 0 },
		});
		for (let i = 1; i <= 10; i++)
			rig.history({
				time: rig.h.now.value - i * DAY,
				tags: ["neo", "stack:app"],
				paths: ["/data/app_data"],
			});
		rig.restic.cutList = 1500;
		const { jobId } = await rig.service.runNow("app");
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		expect(rig.restic.calledWith("forget")).toHaveLength(0);
		expect(rig.restic.repo?.snapshots).toHaveLength(11);
		const [run] = rig.service.runs({ limit: 1 });
		expect(run?.result).toBe("succeeded");
		expect(run?.error).toMatch(/retention did not finish/);
	});

	test("a retention that fails is a note on a good backup, not a failed backup", async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		rig.restic.fail.forget = "repository is already locked";
		for (const days of [40, 41])
			rig.history({
				time: rig.h.now.value - days * DAY,
				tags: ["neo", "stack:app"],
				paths: ["/data/app_data"],
			});
		await rig.service.update({
			retention: { daily: 1, weekly: 0, monthly: 0 },
		});
		const { jobId } = await rig.service.runNow("app");
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		const [run] = rig.service.runs({ limit: 1 });
		expect(run?.result).toBe("succeeded");
		expect(run?.error).toMatch(/retention did not finish/);
	});

	test("the newest snapshot is never forgotten, even with an empty policy", async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		await rig.service.update({
			retention: { daily: 0, weekly: 0, monthly: 0 },
		});
		const { jobId } = await rig.service.runNow("app");
		await rig.done(jobId);
		expect(rig.restic.repo?.snapshots).toHaveLength(1);
	});
});

describe("restore points", () => {
	test("lists the stack's snapshots newest first", async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		const a = rig.restic.seed({
			time: rig.h.now.value - 2 * DAY,
			tags: ["neo", "stack:app"],
			paths: ["/data/app_data"],
		});
		const b = rig.restic.seed({
			time: rig.h.now.value - DAY,
			tags: ["neo", "stack:app"],
			paths: ["/data/app_data", "/data/_project"],
		});
		rig.restic.seed({
			time: rig.h.now.value,
			tags: ["neo", "stack:other"],
			paths: ["/data/o"],
		});
		const points = await rig.service.restorePoints("app");
		expect(points.map((p) => p.snapshotId)).toEqual([b.id, a.id]);
		expect(points[0]?.paths).toEqual(["/data/app_data", "/data/_project"]);
	});

	test("is empty before the repository exists", async () => {
		await rig.deploy("app", APP_COMPOSE);
		expect(await rig.service.restorePoints("app")).toEqual([]);
	});
});

describe("restore as a copy", () => {
	test("a volume is restored into a new volume and nothing else is touched", async () => {
		const snapshotId = await backedUp();
		const before = (await rig.h.host.docker.volumes()).map((v) => v.name);
		const { jobId } = await rig.service.restore({
			snapshotId,
			stack: "app" as never,
			item: { kind: "volume", name: "app_data" as never },
			target: "copy",
			confirm: "",
			opId: opId(),
		});
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		const stamp = stampOf(rig.h.now.value, "UTC");
		expect(stamp).toMatch(STAMP);
		const copy = `app_data-restored-${stamp}`;
		const after = await rig.h.host.docker.volumes();
		expect(after.map((v) => v.name).sort()).toEqual([...before, copy].sort());
		expect(after.find((v) => v.name === copy)?.labels).toMatchObject({
			"dev.neo.restored-from": "app_data",
		});
		const [call] = rig.restic.calledWith("restore");
		expect(call?.args).toEqual(
			expect.arrayContaining([
				snapshotId,
				"--target",
				"/restore",
				"--include",
				"/data/app_data",
			]),
		);
		const target = call?.spec.mounts.find(
			(m) => m.target === "/restore/data/app_data",
		);
		expect(target).toMatchObject({ source: copy, readOnly: false });
		// the repository is only read
		expect(call?.spec.mounts.find((m) => m.target === "/repo")?.readOnly).toBe(
			true,
		);
		expect(rig.restic.shells).toEqual([]);
		expect(rig.h.jobs.get(jobId)?.result).toMatchObject({
			restoredTo: copy,
			keptAside: null,
		});
		// no stack was stopped
		expect(
			(await rig.h.host.docker.containers({ project: "app" })).map(
				(c) => c.state,
			),
		).toEqual(["running"]);
	});

	test("the project folder is restored next to the project folder", async () => {
		const snapshotId = await backedUp();
		const { jobId } = await rig.service.restore({
			snapshotId,
			stack: "app" as never,
			item: { kind: "projectDir" },
			target: "copy",
			confirm: "",
			opId: opId(),
		});
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		const stamp = stampOf(rig.h.now.value, "UTC");
		const dir = join(rig.h.dirs.projects, `app.restored-${stamp}`);
		expect(existsSync(dir)).toBe(true);
		const [call] = rig.restic.calledWith("restore");
		expect(
			call?.spec.mounts.find((m) => m.target === "/restore/data/_project"),
		).toMatchObject({
			source: dir,
			type: "bind",
			readOnly: false,
		});
	});

	test("a snapshot that does not hold the item fails before anything changes", async () => {
		const snapshotId = await backedUp();
		const { jobId } = await rig.service.restore({
			snapshotId,
			stack: "app" as never,
			item: { kind: "volume", name: "other_vol" as never },
			target: "copy",
			confirm: "",
			opId: opId(),
		});
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("failed");
		expect(rig.h.jobs.get(jobId)?.message).toMatch(/holds nothing/);
		expect(rig.restic.calledWith("restore")).toHaveLength(0);
		expect(
			(await rig.h.host.docker.volumes()).some((v) =>
				v.name.includes("restored"),
			),
		).toBe(false);
	});

	// the backup was taken before the volume moved to the NAS: what it holds can still be got back, beside it
	test("a volume that is on the NAS now comes back as a copy from a backup that holds it, not in place", async () => {
		const snapshotId = await backedUp();
		const { jobId: down } = await rig.h.service.action({
			name: "app" as never,
			action: "down",
			opId: opId(),
		});
		await rig.h.jobs.ended(down);
		await vi.waitFor(() =>
			expect(rig.h.service.busyByName().has("app")).toBe(false),
		);
		await rig.h.host.docker.removeVolume("app_data");
		await rig.h.host.docker.createVolume({
			name: "app_data",
			driver: "local",
			options: {},
			labels: {
				"com.docker.compose.project": "app",
				"dev.neo.nas": "nas",
				"dev.neo.nas-subdir": "data",
			},
		});
		const ask = {
			snapshotId,
			stack: "app" as never,
			item: { kind: "volume" as const, name: "app_data" as never },
		};
		await expect(
			rig.service.restore({
				...ask,
				target: "in-place",
				confirm: "app",
				opId: opId(),
			}),
		).rejects.toThrow(
			"The volume app_data is on the NAS now; restore it as a copy",
		);
		const copy = () =>
			rig.service.restore({
				...ask,
				target: "copy",
				confirm: "",
				opId: opId(),
			});
		// the copy goes to this computer's disk, not to the NAS: it must fit there, and that is asked before anything starts
		const room = rig.jobDeps.statfs;
		rig.jobDeps.statfs = () => ({
			capacityBytes: 2 ** 40,
			availableBytes: 2 ** 30,
		});
		const jobs = rig.h.jobs.list({ kind: "volume.restore" }).length;
		await expect(copy()).rejects.toThrow(
			/Not enough free disk space: [\d.]+ GB needed, 1\.0 GB free.*on the NAS now is written to this computer's disk/,
		);
		expect(rig.h.jobs.list({ kind: "volume.restore" })).toHaveLength(jobs);
		rig.jobDeps.statfs = room;
		const { jobId } = await copy();
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("succeeded");
	});

	test("a volume on the NAS is not in the backups", async () => {
		const snapshotId = await backedUp();
		await rig.h.host.docker.createVolume({
			name: "app_media",
			driver: "local",
			options: {},
			labels: {
				"com.docker.compose.project": "app",
				"dev.neo.nas": "nas",
				"dev.neo.nas-subdir": "media",
			},
		});
		await expect(
			rig.service.restore({
				snapshotId,
				stack: "app" as never,
				item: { kind: "volume", name: "app_media" as never },
				target: "copy",
				confirm: "",
				opId: opId(),
			}),
		).rejects.toMatchObject({ code: "INVALID" });
	});
});

describe("restore over the machine", () => {
	const inPlace = (snapshotId: string, confirm = "app") => ({
		snapshotId,
		stack: "app" as never,
		item: { kind: "volume" as const, name: "app_data" as never },
		target: "in-place" as const,
		confirm,
		opId: opId(),
	});

	test("needs the stack's name typed", async () => {
		const snapshotId = await backedUp();
		for (const confirm of ["", "App", "app ", "other"])
			await expect(
				rig.service.restore(inPlace(snapshotId, confirm)),
			).rejects.toMatchObject({ code: "INVALID" });
		expect(rig.restic.calledWith("restore")).toHaveLength(0);
		expect(rig.restic.shells).toEqual([]);
	});

	test("stops the stack, keeps the old content aside, restores and starts again", async () => {
		const snapshotId = await backedUp();
		const states: Record<string, string[]> = {};
		const look = async (at: string) => {
			states[at] = (
				await rig.h.host.docker.containers({ project: "app", all: true })
			).map((c) => c.state);
		};
		rig.restic.onRestore = () => look("restore");
		const { jobId } = await rig.service.restore(inPlace(snapshotId));
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		expect(states.restore).toEqual(["exited"]);
		expect(
			(await rig.h.host.docker.containers({ project: "app" })).map(
				(c) => c.state,
			),
		).toEqual(["running"]);
		const stamp = stampOf(rig.h.now.value, "UTC");
		const [shell] = rig.restic.shells;
		expect(shell).toMatchObject({
			entrypoint: "sh",
			network: "none",
			mounts: [{ source: "app_data", target: "/v", readOnly: false }],
		});
		expect(shell?.args).toEqual(["-c", asideScript(stamp)]);
		expect(shell?.args[1]).toContain(`.neo-before-restore-${stamp}`);
		// the restore writes into the volume itself
		const [call] = rig.restic.calledWith("restore");
		expect(
			call?.spec.mounts.find((m) => m.target === "/restore/data/app_data"),
		).toMatchObject({ source: "app_data", type: "volume", readOnly: false });
		expect(rig.h.jobs.get(jobId)?.result).toMatchObject({
			restoredTo: "app_data",
			keptAside: `.neo-before-restore-${stamp}`,
		});
		expect(rig.h.jobs.get(jobId)?.steps.map((s) => s.label)).toEqual([
			"Check target",
			"Stop stack",
			"Move the current content aside",
			"Restore",
			"Start stack",
		]);
	});

	test("a restore that fails still starts the stack again", async () => {
		const snapshotId = await backedUp();
		rig.restic.fail.restore = "unable to create file: permission denied";
		const { jobId } = await rig.service.restore(inPlace(snapshotId));
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("failed");
		expect(rig.h.jobs.get(jobId)?.message).toMatch(/permission denied/);
		// the old content was moved aside before the restore failed: the message says where it is
		expect(rig.h.jobs.get(jobId)?.message).toMatch(
			/previous content is kept in \.neo-before-restore-[0-9]{8}-[0-9]{4} inside app_data/,
		);
		expect(
			(await rig.h.host.docker.containers({ project: "app" })).map(
				(c) => c.state,
			),
		).toEqual(["running"]);
		const [run] = rig.service.runs({ limit: 1 });
		expect(run?.result).toBe("failed");
	});

	test("when the old content cannot be moved aside nothing is restored", async () => {
		const snapshotId = await backedUp();
		rig.restic.shellCode = 1;
		const { jobId } = await rig.service.restore(inPlace(snapshotId));
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("failed");
		expect(rig.h.jobs.get(jobId)?.message).toMatch(/moved aside/);
		expect(rig.restic.calledWith("restore")).toHaveLength(0);
		expect(
			(await rig.h.host.docker.containers({ project: "app" })).map(
				(c) => c.state,
			),
		).toEqual(["running"]);
	});

	test("a missing volume cannot be restored over; restore it as a copy", async () => {
		const snapshotId = await backedUp();
		await expect(
			rig.service.restore({
				...inPlace(snapshotId),
				item: { kind: "volume", name: "gone" as never },
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("the project folder is restored over its own folder", async () => {
		const snapshotId = await backedUp();
		const { jobId } = await rig.service.restore({
			...inPlace(snapshotId),
			item: { kind: "projectDir" },
		});
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		const [shell] = rig.restic.shells;
		expect(shell?.mounts[0]).toMatchObject({
			source: join(rig.h.dirs.projects, "app"),
			type: "bind",
		});
	});

	test("a backup running for the stack blocks the restore", async () => {
		const snapshotId = await backedUp();
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		rig.restic.onBackup = () => held;
		const running = await rig.service.runNow("app");
		await expect(
			rig.service.restore(inPlace(snapshotId)),
		).rejects.toMatchObject({ code: "CONFLICT" });
		release();
		await rig.done(running.jobId);
	});
});

describe("what the jobs refuse", () => {
	test("the stamp and the aside line take only digits", () => {
		const base = {
			stack: "app",
			stackId: "abc123def456",
			runId: "r1",
			repoDir: "/mnt/neo/nas/x",
			image: "restic/restic@sha256:aa",
			snapshotId: "abcdef12",
			item: { kind: "projectDir" },
			target: "copy",
			projectDir: "/srv/stacks/app",
		};
		expect(
			VolumeRestoreParams.safeParse({ ...base, stamp: "20270116-0830" })
				.success,
		).toBe(true);
		for (const stamp of [
			"x; rm -rf /",
			"20270116-0830;",
			"2027-01-16",
			"$(id)",
		])
			expect(VolumeRestoreParams.safeParse({ ...base, stamp }).success).toBe(
				false,
			);
		expect(asideScript("20270116-0830")).toBe(
			`set -e; d=/v/.neo-before-restore-20270116-0830; mkdir "$d"; find /v -mindepth 1 -maxdepth 1 ! -name '.neo-before-restore-*' -exec mv {} "$d"/ \\;`,
		);
	});

	test("a snapshot id that is not hex is refused at the door", async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		const { DockerRestoreInput } = await import("@neo/shared");
		expect(
			DockerRestoreInput.safeParse({
				snapshotId: "--password-file=/etc/shadow",
				stack: "app",
				item: { kind: "projectDir" },
				target: "copy",
				confirm: "",
				opId: opId(),
			}).success,
		).toBe(false);
	});
});

describe("neod's own state", () => {
	test("is never in a backup: not the state folder, not the secrets", async () => {
		await backedUp();
		const [call] = rig.restic.calledWith("backup");
		for (const m of call?.spec.mounts ?? []) {
			expect(m.source.startsWith(rig.h.dirs.state)).toBe(false);
			expect(m.source).not.toMatch(/secrets\.env|tunnel\.token|secret\.key/);
		}
		for (const path of rig.restic.repo?.snapshots.flatMap((s) => s.paths) ?? [])
			expect(path).toMatch(/^\/data\//);
	});

	test("the job refuses a project folder inside neod's state", async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		const row = rig.h.service.store.byName("app");
		if (!row) throw new Error("no stack");
		for (const dir of [
			"/var/lib/neo/stacks/app",
			"/var/lib/neo",
			"/etc/neo/x",
			"/var/lib/neo-cloudflared",
		]) {
			const job = await rig.h.jobs.start("volume.backup", {
				stack: "app",
				stackId: row.id,
				runId: "r1",
				repoDir: join(rig.shareDir, "neo-backups/docker"),
				image: "restic/restic@sha256:aa",
				volumes: [],
				projectDir: dir,
				stopDuringBackup: false,
				retention: { daily: 7, weekly: 4, monthly: 6 },
				zone: "UTC",
			});
			await rig.h.jobs.ended(job.id);
			expect(rig.h.jobs.get(job.id)?.state).toBe("failed");
			expect(rig.h.jobs.get(job.id)?.message).toMatch(/never backed up/);
		}
		expect(rig.restic.calledWith("backup")).toHaveLength(0);
	});

	test("a database stack backs up through the same path", async () => {
		const snapshotId = await backedUp(DB_COMPOSE, "pg");
		expect(snapshotId).toMatch(/^[a-f0-9]+$/);
		expect(rig.restic.repo?.snapshots[0]?.tags).toContain("volume:pg_pg");
	});
});

describe("a backup of a stack of your own and the schedule", () => {
	test("a manual backup at 18:00 does not remove the scheduled one of 02:00", async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		const stack = rig.h.service.store.byName("app") as { id: string };
		const run = async (at: number, trigger: "scheduled" | "manual") => {
			rig.h.now.value = at;
			const jobId =
				trigger === "manual"
					? (await rig.service.runNow("app")).jobId
					: await rig.service
							.subjectKind()
							.start({ kind: "stack", stackId: stack.id });
			await rig.done(jobId as string);
			rig.service.settle();
			return rig.restic.repo?.snapshots.at(-1)?.id as string;
		};
		await run(Date.UTC(2027, 0, 19, 2, 0), "scheduled");
		const night = await run(Date.UTC(2027, 0, 20, 2, 0), "scheduled");
		await run(Date.UTC(2027, 0, 20, 18, 0), "manual");
		expect(rig.restic.repo?.snapshots.map((s) => s.id)).toContain(night);
	});
});
