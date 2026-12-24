import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	APP_COMPOSE,
	DB_COMPOSE,
	type DockerBackupRig,
	dockerBackupRig,
} from "./test-support.js";

// The pre-update backup of auto-update: a backup that leaves the stack stopped, is tagged for its run, and is never
// pruned by the normal retention.

let rig: DockerBackupRig;
beforeEach(async () => {
	rig = await dockerBackupRig();
});
afterEach(async () => {
	await rig.close();
});

const DAY = 86_400_000;

const statesOf = async (project: string) =>
	(await rig.h.host.docker.containers({ project, all: true })).map(
		(c) => c.state,
	);

describe("ready()", () => {
	test("says why when there is no target", () => {
		expect(rig.service.ready()).toEqual({
			ok: false,
			reason: "No backup target is set up (Settings > Backups)",
		});
	});

	test("says why when the repository is not made yet", async () => {
		await rig.service.update({
			target: { mount: "nas", folder: "neo-backups/docker" },
		});
		expect(rig.service.ready()).toEqual({
			ok: false,
			reason: "The backup repository is not set up yet (Settings > Backups)",
		});
	});

	test("is ok with a target and a repository", async () => {
		await rig.setUp();
		expect(rig.service.ready()).toEqual({ ok: true });
	});
});

describe("mountsOf", () => {
	test("lists the volumes and the project folder with the stack's own selection", async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		const config = await rig.service.stackConfig("app");
		await rig.service.setStackConfig({ ...config, projectDir: false });
		const mounts = await rig.service.mountsOf("app");
		expect(mounts).toEqual([
			{
				id: "project",
				label: "Project folder",
				backupable: true,
				inSelection: false,
			},
			{
				id: "volume:app_data",
				label: "app_data",
				backupable: true,
				inSelection: true,
			},
		]);
	});

	test("a bind mount outside the project folder cannot be backed up", async () => {
		await rig.setUp();
		await rig.deploy(
			"media",
			"services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    volumes:\n      - /srv/media:/media\n",
		);
		const mounts = await rig.service.mountsOf("media");
		expect(mounts.find((m) => m.id === "bind:/srv/media")).toEqual({
			id: "bind:/srv/media",
			label: "/srv/media",
			backupable: false,
			inSelection: false,
		});
	});
});

describe("backupBeforeUpdate", () => {
	test("leaves the stack stopped after success", async () => {
		await rig.setUp();
		await rig.deploy("pg", DB_COMPOSE);
		const { jobId } = await rig.service.backupBeforeUpdate("pg", {
			mounts: ["volume:pg_pg", "project"],
			runId: "11111111-1111-4111-8111-111111111111",
		});
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		expect(await statesOf("pg")).toEqual(["exited"]);
		expect(rig.h.jobs.get(jobId)?.result?.snapshotId).toEqual(
			rig.restic.repo?.snapshots[0]?.id,
		);
	});

	test("starts the stack again after a failure", async () => {
		await rig.setUp();
		await rig.deploy("pg", DB_COMPOSE);
		rig.restic.fail.backup = "disk quota exceeded";
		const { jobId } = await rig.service.backupBeforeUpdate("pg", {
			mounts: ["volume:pg_pg"],
			runId: "11111111-1111-4111-8111-111111111111",
		});
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("failed");
		expect(await statesOf("pg")).toEqual(["running"]);
	});

	test("tags the snapshot with pre-update and the run", async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		const runId = "22222222-2222-4222-8222-222222222222";
		const { jobId } = await rig.service.backupBeforeUpdate("app", {
			mounts: ["volume:app_data"],
			runId,
		});
		await rig.done(jobId);
		const snapshot = rig.restic.repo?.snapshots[0];
		expect(snapshot?.tags).toEqual(
			expect.arrayContaining([
				"neo",
				"stack:app",
				"volume:app_data",
				"pre-update",
				`autoupdate:${runId}`,
			]),
		);
		expect(snapshot?.paths).toEqual(["/data/app_data"]);
	});

	test("backs up only the chosen mounts", async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		const { jobId } = await rig.service.backupBeforeUpdate("app", {
			mounts: ["project"],
			runId: "33333333-3333-4333-8333-333333333333",
		});
		await rig.done(jobId);
		expect(rig.restic.repo?.snapshots[0]?.paths).toEqual(["/data/_project"]);
	});

	test("a pre-update run does no retention of its own", async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		await rig.service.update({
			retention: { daily: 1, weekly: 0, monthly: 0 },
		});
		for (const d of [1, 2, 3])
			rig.restic.seed({
				time: rig.h.now.value - d * DAY,
				tags: ["neo", "stack:app"],
				paths: ["/data/app_data"],
			});
		const { jobId } = await rig.service.backupBeforeUpdate("app", {
			mounts: ["volume:app_data"],
			runId: "44444444-4444-4444-8444-444444444444",
		});
		await rig.done(jobId);
		expect(rig.restic.calledWith("forget")).toHaveLength(0);
		expect(rig.restic.repo?.snapshots).toHaveLength(4);
	});

	test("nothing to back up is INVALID", async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		await expect(
			rig.service.backupBeforeUpdate("app", {
				mounts: [],
				runId: "55555555-5555-4555-8555-555555555555",
			}),
		).rejects.toMatchObject({ code: "INVALID" });
	});
});

describe("normal retention and pre-update snapshots", () => {
	test("a normal backup drops no snapshot tagged pre-update", async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		await rig.service.update({
			retention: { daily: 2, weekly: 0, monthly: 0 },
		});
		const plains = [1, 2, 3].map((d) =>
			rig.history({
				time: rig.h.now.value - d * DAY,
				tags: ["neo", "stack:app"],
				paths: ["/data/app_data"],
			}),
		);
		const plain = plains[2] as { id: string };
		const old = rig.restic.seed({
			time: rig.h.now.value - 4 * DAY,
			tags: ["neo", "stack:app", "pre-update"],
			paths: ["/data/app_data"],
		});
		const { jobId } = await rig.service.runNow("app");
		await rig.done(jobId);
		const ids = rig.restic.repo?.snapshots.map((s) => s.id) ?? [];
		expect(ids).toContain(old.id);
		expect(ids).not.toContain(plain.id);
	});
});

describe("how long a stack's copy before an update stays", () => {
	const copy = async (digit: string) => {
		const { jobId } = await rig.service.backupBeforeUpdate("app", {
			mounts: ["volume:app_data"],
			runId: `${digit.repeat(8)}-3333-4333-8333-333333333333`,
		});
		await rig.done(jobId);
		return rig.restic.repo?.snapshots.at(-1)?.id as string;
	};
	const ids = () => (rig.restic.repo?.snapshots ?? []).map((s) => s.id);

	beforeEach(async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
	});

	test("the newest one is still there after more than 30 days and a backup's clean-up", async () => {
		const first = await copy("1");
		rig.h.now.value += 45 * DAY;
		const { jobId } = await rig.service.runNow("app");
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		expect(ids()).toContain(first);
	});

	test("a later update replaces it, however young it is", async () => {
		const first = await copy("1");
		rig.h.now.value += DAY;
		const second = await copy("2");
		expect(await rig.service.forgetPreUpdate("app", [second])).toBe(1);
		expect(ids()).not.toContain(first);
		expect(ids()).toContain(second);
	});
});

describe("forgetPreUpdate", () => {
	test("forgets only the pre-update snapshots of that stack that are not kept", async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		const mk = (tags: string[]) =>
			rig.restic.seed({ time: rig.h.now.value, tags, paths: ["/data/x"] });
		const keep = mk(["neo", "stack:app", "pre-update"]);
		const drop = mk(["neo", "stack:app", "pre-update"]);
		const plain = mk(["neo", "stack:app"]);
		const other = mk(["neo", "stack:other", "pre-update"]);
		const forgotten = await rig.service.forgetPreUpdate("app", [keep.id]);
		expect(forgotten).toBe(1);
		const ids = rig.restic.repo?.snapshots.map((s) => s.id) ?? [];
		expect(ids).toEqual(expect.arrayContaining([keep.id, plain.id, other.id]));
		expect(ids).not.toContain(drop.id);
	});

	test("with fifty safety copies it forgets the ones that are not kept, and a list that cannot be read forgets none", async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		const copies = Array.from({ length: 50 }, (_, i) =>
			rig.restic.seed({
				time: rig.h.now.value - i * 3_600_000,
				tags: ["neo", "stack:app", "pre-update"],
				paths: ["/data/x"],
			}),
		);
		const plain = rig.restic.seed({
			time: rig.h.now.value,
			tags: ["neo", "stack:app"],
			paths: ["/data/x"],
		});
		const kept = copies.slice(0, 2).map((s) => s.id);
		rig.restic.cutList = 1500;
		await expect(
			rig.service.forgetPreUpdate("app", kept),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(rig.restic.calledWith("forget")).toHaveLength(0);
		expect(rig.restic.repo?.snapshots).toHaveLength(51);

		rig.restic.cutList = undefined;
		expect(await rig.service.forgetPreUpdate("app", kept)).toBe(48);
		const ids = rig.restic.repo?.snapshots.map((s) => s.id) ?? [];
		expect(ids).toHaveLength(3);
		expect(ids).toEqual(expect.arrayContaining([...kept, plain.id]));
	});

	test("does nothing and forgets nothing when there is nothing to forget", async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		expect(await rig.service.forgetPreUpdate("app", [])).toBe(0);
		expect(rig.restic.calledWith("forget")).toHaveLength(0);
	});

	test("is refused while a backup of the stack runs", async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		rig.restic.onBackup = () => held;
		const { jobId } = await rig.service.runNow("app");
		await expect(rig.service.forgetPreUpdate("app", [])).rejects.toMatchObject({
			code: "CONFLICT",
		});
		release();
		await rig.done(jobId);
	});
});
