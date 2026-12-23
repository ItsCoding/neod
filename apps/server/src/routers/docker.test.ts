import { randomBytes } from "node:crypto";
import { createHost, createMockDocker, type HostDrivers } from "@neo/host";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { DockerServices } from "../docker/services.js";
import { enabledJobKinds } from "../jobs/kinds/index.js";
import { JobService } from "../jobs/service.js";
import { SecretStore } from "../secrets/store.js";
import { appRouter } from "./index.js";

const OP = "00000000-0000-4000-8000-000000000001";
const PASS = "neo-t-registry-password-1";

let db: Db;
let host: HostDrivers;
let jobs: JobService;
let services: DockerServices;
let csrfOk = true;
let sessionActive = true;

beforeEach(() => {
	sessionActive = true;
	csrfOk = true;
	db = openDb(":memory:");
	runMigrations(db);
	host = createHost({ NEO_HOST: "mock" });
	const secrets = new SecretStore(db, randomBytes(32));
	jobs = new JobService({
		db,
		root: `/tmp/neo-docker-router-${process.pid}-${Math.random().toString(36).slice(2)}`,
		clock: () => 1_800_000_000_000,
		mode: "in-process",
		host,
	});
	for (const impl of enabledJobKinds()) jobs.register(impl);
	services = new DockerServices({
		db,
		docker: host.docker,
		jobs,
		secrets,
		clock: () => 1_800_000_000_000,
		proxySubnet: "172.30.0.0/16",
		redeploy: async () => {},
	});
});
afterEach(async () => {
	services.stop();
	await jobs.stop();
	db.$client.close();
});

const signedOut = {
	session: null,
	services: {},
	deps: { auth: { isActive: () => false } },
	csrf: { valid: () => false },
	csrfHeader: undefined,
} as unknown as Context;

const signedIn = (withServices = true): Context =>
	({
		session: { id: "s1", ownerId: "owner" },
		ip: "127.0.0.1",
		network: "lan",
		peer: "127.0.0.1",
		services: withServices ? { dockerServices: services, jobs } : {},
		deps: {
			db,
			clock: () => 1_800_000_000_000,
			auth: {
				isActive: () => sessionActive,
			},
		},
		csrf: { valid: () => csrfOk },
		csrfHeader: "csrf",
	}) as unknown as Context;

const caller = (ctx: Context = signedIn()) => appRouter.createCaller(ctx);
const audits = () =>
	db.$client.prepare("select action, target from audit").all() as {
		action: string;
		target: string;
	}[];

describe("docker router (3.9)", () => {
	test("every call needs a session, every mutation the CSRF token, and without the services every call is UNAVAILABLE", async () => {
		const out = caller(signedOut);
		for (const call of [
			() => out.docker.info(),
			() => out.docker.images.list(),
			() => out.docker.volumes.list(),
			() => out.docker.networks.list(),
			() => out.docker.registries.list(),
			() => out.docker.containers.list({ all: true }),
		])
			await expect(call()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		csrfOk = false;
		await expect(
			caller().docker.images.prune({ all: false }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			caller().docker.registries.add({
				host: "ghcr.io",
				username: "u",
				password: PASS,
				note: "",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		csrfOk = true;
		await expect(
			caller(signedIn(false)).docker.images.list(),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
	});

	test("the lists answer from the services", async () => {
		const c = caller();
		expect((await c.docker.images.list()).length).toBeGreaterThan(10);
		expect((await c.docker.volumes.list()).length).toBeGreaterThan(5);
		expect(
			(await c.docker.networks.list()).some((n) => n.name === "neo-proxy"),
		).toBe(true);
		expect(
			(await c.docker.containers.list({ all: true })).length,
		).toBeGreaterThan(10);
		expect(await c.docker.info()).toMatchObject({ available: true });
	});

	test("registry add never returns the password, audits the host only, and test/remove work by id", async () => {
		const c = caller();
		const added = await c.docker.registries.add({
			host: "ghcr.io",
			username: "neo-t",
			password: PASS,
			note: "n",
		});
		expect(JSON.stringify(added)).not.toContain(PASS);
		expect(JSON.stringify(await c.docker.registries.list())).not.toContain(
			PASS,
		);
		const log = JSON.stringify(audits());
		expect(log).toContain("registry.add");
		expect(log).toContain("ghcr.io");
		expect(log).not.toContain(PASS);
		expect(log).not.toContain("neo-t");
		await expect(
			c.docker.registries.test({ id: "nope" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await c.docker.registries.remove({ id: added.id });
		expect(await c.docker.registries.list()).toEqual([]);
	});

	test("hostile names and references are refused by the schemas before any service runs", async () => {
		const c = caller();
		await expect(
			c.docker.images.pull({ ref: "--rm", opId: OP }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			c.docker.images.pull({ ref: "a b", opId: OP }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(c.docker.images.remove({ id: "-f" })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		await expect(
			c.docker.volumes.create({ name: "-v", driver: "local" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			c.docker.volumes.remove({ name: "a b", confirm: "a b" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			c.docker.networks.create({
				name: "n",
				subnet: "172.30.0.0/24",
				internal: false,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			c.docker.networks.remove({ name: "$(id)" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			c.docker.containers.action({ id: "-rf", action: "stop" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			c.docker.registries.add({
				host: "ghcr.io/evil",
				username: "u",
				password: "p",
				note: "",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(audits()).toEqual([]);
	});

	test("prune, volume and network changes are audited; a volume needs its name typed", async () => {
		const c = caller();
		await c.docker.volumes.create({ name: "neo-t-v", driver: "local" });
		await expect(
			c.docker.volumes.remove({ name: "neo-t-v", confirm: "x" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await c.docker.volumes.remove({ name: "neo-t-v", confirm: "neo-t-v" });
		await c.docker.networks.create({
			name: "neo-t-n",
			subnet: "192.168.60.0/24",
			internal: false,
		});
		await c.docker.networks.remove({ name: "neo-t-n" });
		await c.docker.images.prune({ all: true });
		expect(audits().map((a) => a.action)).toEqual([
			"volume.create",
			"volume.remove",
			"network.create",
			"network.remove",
			"image.prune-all",
		]);
	});

	test("a prune with a list removes what is in it and nothing else", async () => {
		const c = caller();
		const before = await c.docker.images.list();
		const unused = before.filter((i) => i.containers === 0);
		const one = unused[0]?.id as string;
		const result = await c.docker.images.prune({ all: true, only: [one] });
		expect(result.removed).toEqual([one]);
		expect((await c.docker.images.list()).map((i) => i.id)).toContain(
			unused.find((i) => i.id !== one)?.id,
		);
	});

	test("logs.stream needs a session and the services, starts with a snapshot, and ends for a revoked session", async () => {
		await expect(
			caller(signedOut).docker.logs.stream({ tail: 10 }),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		await expect(
			caller(signedIn(false)).docker.logs.stream({ tail: 10 }),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		await expect(
			caller().docker.logs.stream({ tail: 0 }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			caller().docker.logs.stream({ containers: ["-rf"], tail: 10 }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		const stack = (await host.docker.containers({ all: true })).find(
			(c) => c.project,
		)?.project as string;
		const stream = (await caller().docker.logs.stream({
			stack,
			tail: 50,
		})) as AsyncIterable<{ kind: string }>;
		const it = stream[Symbol.asyncIterator]();
		expect((await it.next()).value).toMatchObject({ kind: "snapshot" });
		sessionActive = false;
		// the check runs before the next event, also when none is due
		await expect(it.next()).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
	});

	test("pull and update return a job id", async () => {
		const c = caller();
		const pull = await c.docker.images.pull({ ref: "busybox:1.36", opId: OP });
		expect(pull.jobId).toMatch(/^[A-Za-z0-9_-]+$/);
		const update = await c.docker.images.update({
			ref: "busybox:1.36",
			redeploy: false,
			opId: "00000000-0000-4000-8000-000000000009",
		});
		expect(update.jobId).not.toBe(pull.jobId);
	});
});

describe("docker router with a second box", () => {
	const BOX = "box-00000b02";

	test("the lists carry the other box only when asked, and an action that names it is audited with it", async () => {
		const far = createMockDocker({ seed: "box-2" });
		host.dockers.attach(BOX, far, {
			name: "box-2",
			onChange: () => () => {},
		});
		services = new DockerServices({
			db,
			docker: host.docker,
			boxes: host.dockers,
			jobs,
			secrets: new SecretStore(db, randomBytes(32)),
			clock: () => 1_800_000_000_000,
			proxySubnet: "172.30.0.0/16",
			redeploy: async () => {},
		});
		const c = caller();
		for (const list of [
			await c.docker.containers.list({ all: true }),
			await c.docker.images.list(),
			await c.docker.volumes.list(),
			await c.docker.networks.list(),
		])
			expect(list.filter((entry) => entry.box !== undefined)).toEqual([]);
		const containers = await c.docker.containers.list({
			all: true,
			boxes: true,
		});
		const web = containers.find((x) => x.name === "uptime-web-1");
		expect(web?.box).toBe(BOX);
		for (const list of [
			await c.docker.images.list({ boxes: true }),
			await c.docker.volumes.list({ boxes: true }),
			await c.docker.networks.list({ boxes: true }),
		])
			expect(list.some((entry) => entry.box === BOX)).toBe(true);
		await c.docker.containers.action({
			id: web?.id as string,
			action: "stop",
			box: BOX,
		});
		expect((await far.container(web?.id as string))?.state).not.toBe("running");
		expect(audits()).toContainEqual({
			action: "container.stop",
			target: `${web?.id} on ${BOX}`,
		});
		host.dockers.detach(BOX);
	});
});
