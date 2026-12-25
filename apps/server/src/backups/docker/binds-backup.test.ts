import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { bindKey, UNREAD_DEPLOYED } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { type DockerBackupRig, dockerBackupRig } from "./test-support.js";

let rig: DockerBackupRig;
beforeEach(async () => {
	rig = await dockerBackupRig();
});
afterEach(async () => {
	await rig.close();
});

const put = (path: string, text: string) => {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
};

/** A stack with one service that binds the given host paths. */
const composeWith = (...binds: string[]) =>
	`services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    volumes:\n${binds
		.map((b) => `      - ${b}\n`)
		.join("")}`;

async function stackWithBind(source: string, target = "/media") {
	await rig.setUp();
	await rig.deploy("app", composeWith(`${source}:${target}`), [
		"bind_outside_roots",
	]);
}

describe("bind mounts are listed with what a backup would do", () => {
	test("a bind mount of a folder: its key, off until the owner switches it on", async () => {
		const media = join(rig.bindsDir, "media");
		put(join(media, "a.txt"), "a");
		await stackWithBind(media);
		expect(await rig.service.bindsOf("app")).toEqual([
			{
				source: media,
				key: bindKey(media),
				enabled: false,
				problem: null,
				file: false,
				nas: false,
			},
		]);
	});

	test("what a backup may not take is listed with the reason, and cannot be switched on", async () => {
		const outside = join(rig.h.dirs.base, "outside");
		mkdirSync(outside, { recursive: true });
		await stackWithBind(outside);
		const [bind] = await rig.service.bindsOf("app");
		expect(bind?.problem).toMatch(/outside the folders/);
		await expect(
			rig.service.setBinds("app", [{ source: outside, enabled: true }]),
		).rejects.toThrow(/outside the folders/);
		// off is fine
		await rig.service.setBinds("app", [{ source: outside, enabled: false }]);
	});

	test("a switch for a folder the stack does not bind is refused", async () => {
		const media = join(rig.bindsDir, "media");
		put(join(media, "a.txt"), "a");
		await stackWithBind(media);
		await expect(
			rig.service.setBinds("app", [
				{ source: join(rig.bindsDir, "other"), enabled: true },
			]),
		).rejects.toThrow(/is not a bind mount of app/);
	});
});

describe("backing up bind mounts", () => {
	test("a switched-on bind mount goes into the same snapshot, read-only, tagged with its key", async () => {
		const media = join(rig.bindsDir, "media");
		put(join(media, "photos", "a.txt"), "hello");
		await stackWithBind(media);
		await rig.service.setBinds("app", [{ source: media, enabled: true }]);
		const { jobId } = await rig.service.runNow("app");
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		const key = bindKey(media);
		const [call] = rig.restic.calledWith("backup");
		expect(
			call?.spec.mounts.find((m) => m.target === `/data/_bind/${key}`),
		).toEqual({
			source: media,
			target: `/data/_bind/${key}`,
			readOnly: true,
			type: "bind",
		});
		expect(call?.args).toContain("--one-file-system");
		expect(call?.args).toContain("--exclude=.neo-before-restore-*");
		const snap = rig.restic.repo?.snapshots[0];
		expect(snap?.tags).toContain(`bind:${key}`);
		expect(snap?.tags).toContain("stack:app");
		expect(snap?.paths).toContain(`/data/_bind/${key}`);
		expect([...(snap?.files?.keys() ?? [])]).toContain(
			`/data/_bind/${key}/photos/a.txt`,
		);
	});

	test("a bind mount that is off is not in the backup", async () => {
		const media = join(rig.bindsDir, "media");
		put(join(media, "a.txt"), "a");
		await stackWithBind(media);
		const { jobId } = await rig.service.runNow("app");
		await rig.done(jobId);
		const [call] = rig.restic.calledWith("backup");
		expect(call?.spec.mounts.map((m) => m.target)).not.toContain(
			`/data/_bind/${bindKey(media)}`,
		);
		expect(call?.args).not.toContain("--one-file-system");
	});

	test("a bind mount of one file is backed up as that file", async () => {
		const file = join(rig.bindsDir, "conf", "app.toml");
		put(file, "x = 1\n");
		await stackWithBind(file, "/etc/app.toml");
		const [bind] = await rig.service.bindsOf("app");
		expect(bind).toMatchObject({ file: true, problem: null });
		await rig.service.setBinds("app", [{ source: file, enabled: true }]);
		const { jobId } = await rig.service.runNow("app");
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		const key = bindKey(file);
		const snap = rig.restic.repo?.snapshots[0];
		expect(snap?.files?.get(`/data/_bind/${key}`)?.toString()).toBe("x = 1\n");
	});

	test("a stack that is stopped for its backup is stopped for the bind mount too", async () => {
		const media = join(rig.bindsDir, "media");
		put(join(media, "a.txt"), "a");
		await stackWithBind(media);
		await rig.service.setBinds("app", [{ source: media, enabled: true }]);
		const config = await rig.service.stackConfig("app");
		await rig.service.setStackConfig({ ...config, stopDuringBackup: true });
		let during: string[] = [];
		rig.restic.onBackup = async () => {
			during = (
				await rig.h.host.docker.containers({ project: "app", all: true })
			).map((c) => c.state);
		};
		const { jobId } = await rig.service.runNow("app");
		await rig.done(jobId);
		expect(during).toEqual(["exited"]);
		expect(
			(await rig.h.host.docker.containers({ project: "app" })).map(
				(c) => c.state,
			),
		).toEqual(["running"]);
	});

	test("only a bind mount alone is something to back up", async () => {
		const media = join(rig.bindsDir, "media");
		put(join(media, "a.txt"), "a");
		await stackWithBind(media);
		const config = await rig.service.stackConfig("app");
		await rig.service.setStackConfig({
			...config,
			projectDir: false,
			volumes: config.volumes.map((v) => ({ ...v, enabled: false })),
		});
		await expect(rig.service.runNow("app")).rejects.toMatchObject({
			code: "INVALID",
		});
		await rig.service.setBinds("app", [{ source: media, enabled: true }]);
		const { jobId } = await rig.service.runNow("app");
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("succeeded");
	});

	test("a folder that became forbidden after the switch was set stops the run, and a switch for a folder the stack does not bind is never mounted", async () => {
		const media = join(rig.bindsDir, "media");
		put(join(media, "a.txt"), "a");
		await stackWithBind(media);
		const id = (rig.h.service.store.byName("app") as { id: string }).id;
		// the stored switches are changed behind the service's back (the rule is the server's, at every run)
		const forged = join(rig.h.dirs.base, "elsewhere");
		mkdirSync(forged, { recursive: true });
		rig.service.setBindMounts(id, [
			{ source: forged, enabled: true },
			{ source: media, enabled: false },
		]);
		const { jobId } = await rig.service.runNow("app");
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		const [call] = rig.restic.calledWith("backup");
		expect(JSON.stringify(call?.spec.mounts)).not.toContain(forged);
		// the stale switch is forgotten
		expect(
			(await rig.service.bindsOf("app")).map((b) => [b.source, b.enabled]),
		).toEqual([[media, false]]);
		// a folder that the stack binds but a backup may not take any more
		const outside = join(rig.h.dirs.base, "outside");
		mkdirSync(outside, { recursive: true });
		rig.service.setBindMounts(id, [{ source: media, enabled: true }]);
		rig.service.setBindMounts(id, [{ source: media, enabled: true }]);
		const rules = rig as unknown as {
			service: { d: { bindRoots?: string[] } };
		};
		rules.service.d.bindRoots = [outside];
		// the bind mount is not backed up and the run says so; what else the stack has is backed up (RB3 I2)
		const refused = await rig.service.runNow("app");
		await rig.done(refused.jobId);
		expect(rig.h.jobs.get(refused.jobId)?.state).toBe("failed");
		expect(rig.h.jobs.get(refused.jobId)?.message).toMatch(
			/bind mount .*media was not backed up: .*outside the folders/,
		);
		expect(rig.restic.calledWith("backup")).toHaveLength(2);
		const [, again] = rig.restic.calledWith("backup");
		expect(JSON.stringify(again?.spec.mounts)).not.toContain(media);
	});

	test("the job checks again: a job started with a path outside the roots does nothing", async () => {
		const media = join(rig.bindsDir, "media");
		put(join(media, "a.txt"), "a");
		await stackWithBind(media);
		const row = rig.h.service.store.byName("app") as { id: string };
		const start = async (source: string) => {
			const job = await rig.h.jobs.start("volume.backup", {
				stack: "app",
				stackId: row.id,
				runId: "r1",
				repoDir: join(rig.shareDir, "neo-backups", "docker"),
				image: "restic@sha256:0",
				volumes: [],
				projectDir: null,
				binds: [{ key: bindKey(source), source, file: false }],
				stopDuringBackup: false,
				retention: { daily: 1, weekly: 0, monthly: 0 },
				zone: "UTC",
			});
			await rig.h.jobs.ended(job.id);
			return rig.h.jobs.get(job.id);
		};
		// not switched on for the stack: nothing is mounted
		const first = await start("/etc");
		expect(first?.state).toBe("failed");
		expect(first?.message).toMatch(/not switched on/);
		// switched on in the database, but a place the rule never allows
		rig.service.setBindMounts(row.id, [{ source: "/etc", enabled: true }]);
		const second = await start("/etc");
		expect(second?.state).toBe("failed");
		expect(second?.message).toMatch(/outside the folders/);
		expect(rig.restic.calledWith("backup")).toHaveLength(0);
	});
});

describe("a switched-on bind mount that went bad does not hold the stack back (RB3 I2)", () => {
	const gone = async () => {
		const media = join(rig.bindsDir, "media");
		put(join(media, "a.txt"), "a");
		await stackWithBind(media);
		await rig.service.setBinds("app", [{ source: media, enabled: true }]);
		rmSync(media, { recursive: true, force: true });
		return media;
	};

	test("the run backs up the rest and ends failed, naming the folder and why", async () => {
		const media = await gone();
		const { jobId } = await rig.service.runNow("app");
		await rig.done(jobId);
		const job = rig.h.jobs.get(jobId);
		expect(job?.state).toBe("failed");
		expect(job?.message).toBe(
			`The bind mount ${media} was not backed up: The folder does not exist on this host`,
		);
		// the project folder is in a snapshot, the folder that is gone is not
		const [call] = rig.restic.calledWith("backup");
		expect(call?.spec.mounts.map((m) => m.target)).toContain("/data/_project");
		expect(JSON.stringify(call?.spec.mounts)).not.toContain("_bind");
		expect(rig.restic.repo?.snapshots).toHaveLength(1);
		expect(rig.restic.repo?.snapshots[0]?.tags).not.toContainEqual(
			expect.stringMatching(/^bind:/),
		);
	});

	test("with nothing else to back up, the run is refused with the same words", async () => {
		const media = await gone();
		const config = await rig.service.stackConfig("app");
		await rig.service.setStackConfig({
			...config,
			projectDir: false,
			volumes: config.volumes.map((v) => ({ ...v, enabled: false })),
		});
		await expect(rig.service.runNow("app")).rejects.toThrow(
			`${media}: The folder does not exist on this host`,
		);
	});

	test("the switch can be turned off, and saving it as it is stored (on) is accepted; turning a bad one on is not", async () => {
		const media = await gone();
		const [bind] = await rig.service.bindsOf("app");
		expect(bind).toMatchObject({
			enabled: true,
			problem: "The folder does not exist on this host",
		});
		// saved again as it is (other settings of the tab were changed)
		await rig.service.setBinds("app", [{ source: media, enabled: true }]);
		await rig.service.setBinds("app", [{ source: media, enabled: false }]);
		await expect(
			rig.service.setBinds("app", [{ source: media, enabled: true }]),
		).rejects.toThrow(/does not exist/);
		// off, the run is clean again
		await rig.service.setBinds("app", [{ source: media, enabled: false }]);
		const { jobId } = await rig.service.runNow("app");
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("succeeded");
	});

	test("a link that leads into a place a backup never reads shows as a problem in the list, not only at the run", async () => {
		const state = join(rig.h.dirs.base, "state-dir");
		mkdirSync(state, { recursive: true });
		const link = join(rig.bindsDir, "to-state");
		symlinkSync(state, link);
		await stackWithBind(link);
		const old = process.env.NEO_NOTES_DIR;
		process.env.NEO_NOTES_DIR = state;
		try {
			const [bind] = await rig.service.bindsOf("app");
			expect(bind?.problem).toMatch(/leads into/);
		} finally {
			if (old === undefined) delete process.env.NEO_NOTES_DIR;
			else process.env.NEO_NOTES_DIR = old;
		}
	});
});

describe("a compose file that cannot be read is not a stack without bind mounts", () => {
	const switchedOn = async () => {
		const media = join(rig.bindsDir, "media");
		put(join(media, "a.txt"), "a");
		await rig.setUp();
		await rig.deploy(
			"app",
			`services:\n  db:\n    image: postgres:16\n    volumes:\n      - pg:/var/lib/postgresql/data\n      - ${media}:/media\nvolumes:\n  pg: {}\n`,
			["bind_outside_roots"],
		);
		await rig.service.setBinds("app", [{ source: media, enabled: true }]);
		return media;
	};
	const stack = () => {
		const row = rig.h.service.store.byName("app");
		if (!row) throw new Error("no stack");
		return row;
	};

	test("a broken draft and a run: the switch stays, the volumes are taken, the run is not green and says why", async () => {
		const media = await switchedOn();
		const { sha256 } = await rig.h.service.composeGet("app");
		await rig.h.service.composeSave({
			name: "app" as never,
			text: "services: [",
			baseSha256: sha256,
		});
		// the settings page, then a save of it: neither forgets the switch
		expect(await rig.service.bindsOfHealed("app")).toMatchObject([
			{ source: media, enabled: true },
		]);
		await rig.service.setBinds("app", [{ source: media, enabled: true }]);
		// no list of services, so the containers say that a database is stopped for the copy
		expect((await rig.service.stackConfig("app")).stopDuringBackup).toBe(true);

		const { jobId } = await rig.service.runNow("app");
		await rig.done(jobId);
		const job = rig.h.jobs.get(jobId);
		expect(job?.state).toBe("failed");
		expect(job?.message).toBe(
			`The bind mount ${media} was not backed up: The saved compose file of the stack cannot be read`,
		);
		expect(rig.restic.repo?.snapshots[0]?.tags).toContain("volume:app_pg");
		expect(await rig.service.bindsOf("app")).toMatchObject([
			{ source: media, enabled: true },
		]);
		await rig.service.refreshParts("app");
		expect(rig.service.missingParts(stack().id)).toContain(media);
	});

	test("what an editor checks and has not saved forgets nothing", async () => {
		const media = await switchedOn();
		await rig.h.service.validate({
			name: "app" as never,
			text: composeWith(),
		});
		expect(await rig.service.bindsOfHealed("app")).toMatchObject([
			{ source: media, enabled: true },
		]);
	});
});

describe("a saved draft that is not deployed does not end a switch", () => {
	const draft = async (...binds: string[]) => {
		const { sha256 } = await rig.h.service.composeGet("app");
		await rig.h.service.composeSave({
			name: "app" as never,
			text: composeWith(...binds),
			baseSha256: sha256,
		});
	};

	for (const [what, renamed] of [
		["drops", false],
		["renames", true],
	] as const)
		test(`a draft that ${what} a bind mount: the run still takes the folder the app runs with, until it is deployed`, async () => {
			const media = join(rig.bindsDir, "media");
			const other = join(rig.bindsDir, "other");
			put(join(media, "a.txt"), "a");
			put(join(other, "b.txt"), "b");
			await stackWithBind(media);
			await rig.service.setBinds("app", [{ source: media, enabled: true }]);
			const binds = renamed ? [`${other}:/media`] : [];
			await draft(...binds);

			const { jobId } = await rig.service.runNow("app");
			await rig.done(jobId);
			expect(rig.h.jobs.get(jobId)?.state).toBe("succeeded");
			expect(rig.restic.repo?.snapshots[0]?.tags).toContain(
				`bind:${bindKey(media)}`,
			);
			expect(await rig.service.bindsOf("app")).toContainEqual(
				expect.objectContaining({ source: media, enabled: true }),
			);

			// deployed: the app does not bind it any more, so the switch is forgotten
			await rig.redeploy("app", ["bind_outside_roots"]);
			expect(
				(await rig.service.bindsOfHealed("app")).map((b) => b.source),
			).toEqual(renamed ? [other] : []);
		});

	for (const [what, spoil] of [
		["is missing", (path: string) => rmSync(path)],
		["is damaged", (path: string) => writeFileSync(path, '{"services":')],
	] as const)
		test(`a draft without a bind mount while the deployed model ${what}: the switch stays and the run is not green`, async () => {
			const media = join(rig.bindsDir, "media");
			put(join(media, "a.txt"), "a");
			await stackWithBind(media);
			await rig.service.setBinds("app", [{ source: media, enabled: true }]);
			await draft();
			const row = rig.h.service.store.byName("app");
			if (!row) throw new Error("no stack");
			spoil(rig.h.service.layoutOf(row).frozen);

			expect(await rig.service.bindsOfHealed("app")).toMatchObject([
				{ source: media, enabled: true, problem: UNREAD_DEPLOYED },
			]);
			const { jobId } = await rig.service.runNow("app");
			await rig.done(jobId);
			const job = rig.h.jobs.get(jobId);
			expect(job?.state).toBe("failed");
			expect(job?.message).toBe(
				`The bind mount ${media} was not backed up: ${UNREAD_DEPLOYED}`,
			);
			expect(await rig.service.bindsOf("app")).toMatchObject([
				{ source: media, enabled: true },
			]);

			// a deploy writes the model again: the app does not bind the folder any more
			await rig.redeploy("app", ["bind_outside_roots"]);
			expect(await rig.service.bindsOfHealed("app")).toEqual([]);
		});
});
