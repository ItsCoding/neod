import {
	existsSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { opId } from "../../stacks/test-support.js";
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

describe("settings and the repository", () => {
	test("backups start switched off with no password and no repository", async () => {
		const s = await rig.service.settings();
		expect(s).toMatchObject({
			enabled: false,
			target: null,
			passwordSet: false,
			repository: { initialised: false, path: null },
		});
	});

	test("the target must be a share set up for backups", async () => {
		await expect(
			rig.service.update({ target: { mount: "nope", folder: "x" } }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await rig.storage.add(
			{
				name: "media",
				server: "nas.lan",
				export: "/volume1/media",
				version: "3",
				readOnly: false,
			},
			["docker"],
		);
		await expect(
			rig.service.update({ target: { mount: "media", folder: "x" } }),
		).rejects.toThrow(/not set up for backups/);
		await rig.storage.add(
			{
				name: "ro",
				server: "nas.lan",
				export: "/volume1/ro",
				version: "3",
				readOnly: true,
			},
			["backups"],
		);
		await expect(
			rig.service.update({ target: { mount: "ro", folder: "x" } }),
		).rejects.toThrow(/read only/);
	});

	test("backups cannot be switched on before the repository exists", async () => {
		await rig.service.update({
			target: { mount: "nas", folder: "neo-backups/docker" },
		});
		await expect(
			rig.service.update({ enabled: true, schedule: { enabled: true } }),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("init makes a password, a repository, and keeps the password in the vault only", async () => {
		const { password } = await rig.setUp();
		expect(password).toMatch(/^[A-Za-z0-9_-]{32,}$/);
		expect(rig.restic.repo?.password).toBe(password);
		expect(rig.h.secrets.get("backups/docker/password")?.reveal()).toBe(
			password,
		);
		const s = await rig.service.settings();
		expect(s.passwordSet).toBe(true);
		expect(s.repository.initialised).toBe(true);
		expect(s.repository.path).toBe(join(rig.shareDir, "neo-backups/docker"));
		// the repository folder is private
		expect(existsSync(join(rig.shareDir, "neo-backups/docker"))).toBe(true);
		// the password reached restic through an env file, never an argument, and the file is gone
		for (const call of rig.restic.calls) {
			expect(JSON.stringify(call.args)).not.toContain(password);
			expect(call.password).toBe(password);
			expect(call.spec.network).toBe("none");
			expect(call.spec.env).toBeUndefined();
		}
		expect(readdirSync(rig.h.dirs.tmp)).toEqual([]);
	});

	test("the repository folder is made by a container as neod's user, never by neod (its namespace may hold the share read-only)", async () => {
		await rig.setUp();
		const [made] = rig.restic.folderMakes;
		expect(rig.restic.folderMakes).toHaveLength(1);
		expect(made).toMatchObject({
			entrypoint: "sh",
			network: "none",
			user: `${process.getuid?.()}:${process.getgid?.()}`,
			args: [
				"-c",
				'umask 077 && mkdir -p -- "$1"',
				"sh",
				"/share/neo-backups/docker",
			],
		});
		// the share's root is bound read-write; the folder itself is not (it may not exist yet)
		expect(made?.mounts).toEqual([
			{
				source: rig.shareDir,
				target: "/share",
				readOnly: false,
				type: "bind",
			},
		]);
		expect(
			statSync(join(rig.shareDir, "neo-backups/docker")).mode & 0o777,
		).toBe(0o700);
	});

	test("when the container does not make the folder, neod does not make it either", async () => {
		await rig.service.update({
			target: { mount: "nas", folder: "neo-backups/docker" },
		});
		rig.restic.makeFolders = false;
		await expect(rig.service.initRepository()).rejects.toThrow();
		expect(existsSync(join(rig.shareDir, "neo-backups"))).toBe(false);
		expect(rig.h.secrets.has("backups/docker/password")).toBe(false);
	});

	test("a container that cannot make the folder fails the init with its words", async () => {
		await rig.service.update({
			target: { mount: "nas", folder: "neo-backups/docker" },
		});
		rig.restic.folderCode = 1;
		await expect(rig.service.initRepository()).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringMatching(
				/could not be made.*Read-only file system/,
			),
		});
		expect(rig.restic.calledWith("init")).toHaveLength(0);
		expect(rig.h.secrets.has("backups/docker/password")).toBe(false);
	});

	test("init twice keeps the password and does not make a second repository", async () => {
		const first = await rig.setUp();
		const second = await rig.service.initRepository();
		expect(second.password).toBe(first.password);
		expect(rig.restic.calledWith("init")).toHaveLength(1);
	});

	test("init adopts a repository that the password already opens", async () => {
		const { password } = await rig.setUp();
		// the target is moved and back: the repository is the same, found again, not made again
		await rig.service.update({
			target: { mount: "nas", folder: "other/place" },
		});
		expect((await rig.service.settings()).repository.initialised).toBe(false);
		await rig.service.update({
			target: { mount: "nas", folder: "neo-backups/docker" },
		});
		const again = await rig.service.initRepository();
		expect(again.password).toBe(password);
		expect(rig.restic.calledWith("init")).toHaveLength(1);
	});

	test("a failed init throws away a password nobody has seen", async () => {
		await rig.service.update({
			target: { mount: "nas", folder: "neo-backups/docker" },
		});
		rig.restic.fail.init = "no space left on device";
		await expect(rig.service.initRepository()).rejects.toThrow(/no space left/);
		expect(rig.h.secrets.has("backups/docker/password")).toBe(false);
		expect((await rig.service.settings()).repository.initialised).toBe(false);
	});

	test("a repository with another password is refused and the stored password stays", async () => {
		await rig.service.update({
			target: { mount: "nas", folder: "neo-backups/docker" },
		});
		rig.restic.repo = {
			password: "someone-elses-password-0123456789ab",
			snapshots: [],
		};
		rig.h.secrets.put("backups/docker/password", "x".repeat(40));
		await expect(rig.service.initRepository()).rejects.toThrow(
			/password does not open/,
		);
		expect(rig.h.secrets.get("backups/docker/password")?.reveal()).toBe(
			"x".repeat(40),
		);
	});

	test("reveal returns the sealed password, and refuses without one", async () => {
		expect(() => rig.service.revealPassword()).toThrow(/no password yet/);
		const { password } = await rig.setUp();
		expect(rig.service.revealPassword()).toEqual({ password });
	});

	test("init needs the restic image the installer pins", async () => {
		await rig.close();
		rig = await dockerBackupRig({ image: undefined });
		await rig.service.update({
			target: { mount: "nas", folder: "neo-backups/docker" },
		});
		await expect(rig.service.initRepository()).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});
});

describe("backing up a stack", () => {
	test("a backup snapshots the volume and the project folder read-only, tagged for the stack", async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		writeFileSync(join(rig.h.dirs.projects, "app", "note.txt"), "hello");
		const { jobId } = await rig.service.runNow("app");
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		const [call] = rig.restic.calledWith("backup");
		expect(call).toBeDefined();
		const mounts = call?.spec.mounts ?? [];
		const data = mounts.find((m) => m.target === "/data/app_data");
		expect(data).toMatchObject({
			source: "app_data",
			readOnly: true,
			type: "volume",
		});
		const project = mounts.find((m) => m.target === "/data/_project");
		expect(project).toMatchObject({
			source: join(rig.h.dirs.projects, "app"),
			readOnly: true,
			type: "bind",
		});
		const [run] = rig.service.runs({ limit: 5 });
		expect(rig.restic.repo?.snapshots[0]).toMatchObject({
			tags: [
				"neo",
				"stack:app",
				// the clean-up finds the run's row, and its note and own time, by this
				`run:${run?.id}`,
				"volume:app_data",
				"project",
				expect.stringMatching(/^item:stack-[a-z0-9]{12}$/),
			],
			paths: ["/data/app_data", "/data/_project"],
		});
		expect(run).toMatchObject({
			stack: "app",
			result: "succeeded",
			bytesAdded: 4096,
		});
		expect(run?.snapshotId).toBe(rig.restic.repo?.snapshots[0]?.id);
	});

	test("the repository password is not in the job's parameters, log or any argument", async () => {
		const { password } = await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		const { jobId } = await rig.service.runNow("app");
		await rig.done(jobId);
		const view = JSON.stringify(rig.h.jobs.get(jobId));
		expect(view).not.toContain(password);
		for (const call of rig.restic.calls)
			expect(JSON.stringify([call.args, call.spec.mounts])).not.toContain(
				password,
			);
		const log = join(rig.h.dirs.jobs, jobId, "log");
		expect(existsSync(log)).toBe(true);
		expect(readFileSync(log, "utf8")).not.toContain(password);
	});

	test("a database stack is stopped during the backup and started again", async () => {
		await rig.setUp();
		await rig.deploy("pg", DB_COMPOSE);
		expect((await rig.service.stackConfig("pg")).stopDuringBackup).toBe(true);
		let during: string[] = [];
		rig.restic.onBackup = async () => {
			during = (
				await rig.h.host.docker.containers({ project: "pg", all: true })
			).map((c) => c.state);
		};
		const { jobId } = await rig.service.runNow("pg");
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		expect(during).toEqual(["exited"]);
		const after = await rig.h.host.docker.containers({ project: "pg" });
		expect(after.map((c) => c.state)).toEqual(["running"]);
		expect(rig.h.jobs.get(jobId)?.steps.map((s) => s.label)).toEqual([
			"Check target",
			"Stop stack",
			"Back up",
			"Start stack",
			"Retention",
		]);
	});

	test("a failed backup still starts the stack again, and the run shows the reason", async () => {
		await rig.setUp();
		await rig.deploy("pg", DB_COMPOSE);
		rig.restic.fail.backup = "disk quota exceeded";
		const { jobId } = await rig.service.runNow("pg");
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("failed");
		const after = await rig.h.host.docker.containers({ project: "pg" });
		expect(after.map((c) => c.state)).toEqual(["running"]);
		const [run] = rig.service.runs({ limit: 5 });
		expect(run).toMatchObject({ result: "failed" });
		expect(run?.error).toMatch(/disk quota exceeded/);
	});

	test("a stack that was stopped stays stopped", async () => {
		await rig.setUp();
		await rig.deploy("pg", DB_COMPOSE);
		const containers = await rig.h.host.docker.containers({ project: "pg" });
		for (const c of containers)
			await rig.h.host.docker.containerAction(c.id, "stop");
		const { jobId } = await rig.service.runNow("pg");
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		const after = await rig.h.host.docker.containers({
			project: "pg",
			all: true,
		});
		expect(after.map((c) => c.state)).toEqual(["exited"]);
	});

	test("a volume that is turned off is not mounted into the backup", async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		const config = await rig.service.stackConfig("app");
		await rig.service.setStackConfig({
			...config,
			volumes: config.volumes.map((v) => ({ ...v, enabled: false })),
		});
		const { jobId } = await rig.service.runNow("app");
		await rig.done(jobId);
		const [call] = rig.restic.calledWith("backup");
		expect(call?.spec.mounts.map((m) => m.target)).not.toContain(
			"/data/app_data",
		);
		expect(call?.spec.mounts.map((m) => m.target)).toContain("/data/_project");
	});

	test("a stack with nothing to back up is refused", async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		const config = await rig.service.stackConfig("app");
		await rig.service.setStackConfig({
			...config,
			projectDir: false,
			volumes: config.volumes.map((v) => ({ ...v, enabled: false })),
		});
		await expect(rig.service.runNow("app")).rejects.toMatchObject({
			code: "INVALID",
		});
	});

	test("setting a volume that is not the stack's is refused", async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		const config = await rig.service.stackConfig("app");
		await expect(
			rig.service.setStackConfig({
				...config,
				volumes: [{ name: "foreign" as never, enabled: true, nfs: false }],
			}),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("a volume on the NAS is listed, never backed up", async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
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
		const config = await rig.service.stackConfig("app");
		const media = config.volumes.find((v) => v.name === "app_media");
		expect(media).toMatchObject({ nfs: true, enabled: false });
		const { jobId } = await rig.service.runNow("app");
		await rig.done(jobId);
		const [call] = rig.restic.calledWith("backup");
		expect(call?.spec.mounts.map((m) => m.target)).not.toContain(
			"/data/app_media",
		);
		expect(readFileSync(join(rig.h.dirs.jobs, jobId, "log"), "utf8")).toContain(
			"skipping app_media",
		);
	});

	test("nothing starts while the share is away", async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		rig.helper.setMountState("nas", "stalled");
		await expect(rig.service.runNow("app")).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringMatching(/^nas-down: .*not answering/),
		});
		expect(rig.restic.calledWith("backup")).toHaveLength(0);
		expect(rig.service.runs({ limit: 5 })).toEqual([]);
	});

	test("a stack folder on a NAS share that is away stops the backup before it starts", async () => {
		await rig.close();
		rig = await dockerBackupRig({
			gate: async () => "nas-down: media is not mounted",
		});
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		await expect(rig.service.runNow("app")).rejects.toThrow(/nas-down/);
		expect(rig.restic.calledWith("backup")).toHaveLength(0);
	});

	test("a second backup of the same stack is refused while one runs", async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		rig.restic.onBackup = () => held;
		const { jobId } = await rig.service.runNow("app");
		await expect(rig.service.runNow("app")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await expect(rig.service.verify()).rejects.toMatchObject({
			code: "CONFLICT",
		});
		release();
		await rig.done(jobId);
	});

	test("a deploy, an action or a delete waits while the stack is being backed up", async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		rig.restic.onBackup = () => held;
		const { jobId } = await rig.service.runNow("app");
		expect(rig.h.service.busyByName().get("app")).toMatchObject({
			op: "backup",
			jobId,
		});
		await expect(
			rig.h.service.deploy({
				name: "app",
				opId: opId(),
				acknowledge: [],
			} as never),
		).rejects.toThrow(/busy \(backup\)/);
		release();
		await rig.done(jobId);
		expect(rig.h.service.busyByName().has("app")).toBe(false);
	});

	test("a backup without a repository is refused", async () => {
		await rig.deploy("app", APP_COMPOSE);
		await expect(rig.service.runNow("app")).rejects.toMatchObject({
			code: "INVALID",
		});
	});

	test("an unknown stack is NOT_FOUND", async () => {
		await rig.setUp();
		await expect(rig.service.runNow("ghost")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	test("a repository that the password no longer opens fails the backup with a plain sentence", async () => {
		await rig.setUp();
		await rig.deploy("app", APP_COMPOSE);
		if (rig.restic.repo)
			rig.restic.repo.password = "different-password-0123456789abcdef";
		const { jobId } = await rig.service.runNow("app");
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("failed");
		expect(rig.service.runs({ limit: 1 })[0]?.error).toBe(
			"The repository password does not open this repository",
		);
	});
});
