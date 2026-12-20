import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	APP_COMPOSE,
	type DockerBackupRig,
	dockerBackupRig,
} from "../backups/docker/test-support.js";
import type { Context } from "../context.js";
import { audit } from "../db/schema.js";
import { appRouter } from "./index.js";

let rig: DockerBackupRig;
beforeEach(async () => {
	rig = await dockerBackupRig();
});
afterEach(async () => {
	await rig.close();
});

const ctx = (features = ["docker", "docker.backups"], withService = true) =>
	({
		session: { id: "s1", ownerId: "owner" },
		ip: "127.0.0.1",
		network: "lan",
		peer: "127.0.0.1",
		services: withService ? { dockerBackups: rig.service } : {},
		deps: {
			db: rig.h.db,
			clock: () => rig.h.now.value,
			config: { features },
			auth: {
				isActive: () => true,
			},
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
	}) as unknown as Context;

const caller = (c: Context = ctx()) => appRouter.createCaller(c).backups.docker;

describe("backups.docker router (4.4)", () => {
	test("is unavailable when the feature or the service is missing", async () => {
		await expect(caller(ctx(["docker"])).get()).rejects.toMatchObject({
			cause: { code: "UNAVAILABLE" },
		});
		await expect(
			caller(ctx(["docker", "docker.backups"], false)).get(),
		).rejects.toMatchObject({ cause: { code: "UNAVAILABLE" } });
	});

	test("making the repository and showing the password need only a session", async () => {
		await caller().update({
			target: { mount: "nas", folder: "neo-backups/docker" },
		});
		expect(rig.h.secrets.has("backups/docker/password")).toBe(false);
		const made = await caller().initRepository();
		expect(made.password).toMatch(/^[A-Za-z0-9_-]{32,}$/);
		expect(await caller().revealPassword({})).toEqual(made);
	});

	test("the password is in no setting, no run and no audit row", async () => {
		await caller().update({
			target: { mount: "nas", folder: "neo-backups/docker" },
		});
		const { password } = await caller().initRepository();
		await caller().revealPassword({});
		await rig.deploy("app", APP_COMPOSE);
		const { jobId } = await caller().runNow({
			stack: "app",
			opId: crypto.randomUUID(),
		} as never);
		await rig.done(jobId);
		const everything = JSON.stringify([
			await caller().get(),
			await caller().runs({ limit: 20 }),
			await caller().stack.get({ name: "app" }),
			rig.h.db.select().from(audit).all(),
		]);
		expect(everything).not.toContain(password);
		const actions = rig.h.db
			.select()
			.from(audit)
			.all()
			.map((a) => a.action);
		expect(actions).toEqual(
			expect.arrayContaining([
				"backup.docker.settings",
				"backup.docker.init",
				"backup.docker.reveal",
				"backup.docker.run",
			]),
		);
	});

	test("a restore over the machine needs the stack's name", async () => {
		await caller().update({
			target: { mount: "nas", folder: "neo-backups/docker" },
		});
		await caller().initRepository();
		await rig.deploy("app", APP_COMPOSE);
		const { jobId } = await caller().runNow({
			stack: "app",
			opId: crypto.randomUUID(),
		} as never);
		await rig.done(jobId);
		const [point] = await caller().restorePoints({ stack: "app" });
		await expect(
			caller().restore({
				snapshotId: point?.snapshotId ?? "",
				stack: "app",
				item: { kind: "projectDir" },
				target: "in-place",
				confirm: "nope",
				opId: crypto.randomUUID(),
			}),
		).rejects.toMatchObject({ cause: { code: "INVALID" } });
		expect(rig.restic.calledWith("restore")).toHaveLength(0);
	});

	test("settings, stack config and verify answer through the router", async () => {
		const set = await caller().update({
			target: { mount: "nas", folder: "neo-backups/docker" },
			retention: { daily: 3 },
		});
		expect(set.retention).toEqual({ daily: 3, weekly: 4, monthly: 6 });
		expect(set.target).toEqual({ mount: "nas", folder: "neo-backups/docker" });
		await caller().initRepository();
		await rig.deploy("app", APP_COMPOSE);
		const config = await caller().stack.get({ name: "app" });
		expect(config.volumes.map((v) => v.name)).toEqual(["app_data"]);
		await caller().stack.set({
			config: { ...config, stopDuringBackup: true },
		} as never);
		expect((await caller().stack.get({ name: "app" })).stopDuringBackup).toBe(
			true,
		);
		const { jobId } = await caller().verify();
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("succeeded");
	});
});
