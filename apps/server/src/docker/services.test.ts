import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createHost,
	createMockDocker,
	type DockerDriver,
	type HostDrivers,
	type ImageRecord,
	type MockDocker,
} from "@neo/host";
import { DockerNetwork, DockerVolume, ImageInfo, NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { imageUpdate, registry } from "../db/schema.js";
import {
	createImagePullJob,
	createImageUpdateJob,
} from "../jobs/kinds/image-pull.js";
import { type JobImpl, JobService } from "../jobs/service.js";
import { SecretStore } from "../secrets/store.js";
import type { StackJobDeps } from "../stacks/job-deps.js";
import { registryLogins } from "./registries.js";
import { DockerServices } from "./services.js";

const PASS = "neo-t-pass-9f2-secret";
const OP = "00000000-0000-4000-8000-000000000001";

let db: Db;
let host: HostDrivers;
let jobs: JobService;
let secrets: SecretStore;
let services: DockerServices;
let now = 1_800_000_000_000;
let remote: Record<string, string> = {};
let remoteCalls: { ref: string; username?: string }[] = [];
let redeployed: string[] = [];
let errors: unknown[] = [];
let jobDeps: StackJobDeps;

beforeEach(() => {
	now = 1_800_000_000_000;
	remote = {};
	remoteCalls = [];
	redeployed = [];
	errors = [];
	db = openDb(":memory:");
	runMigrations(db);
	host = createHost({ NEO_HOST: "mock" });
	secrets = new SecretStore(db, randomBytes(32), () => now);
	jobs = new JobService({
		db,
		root: `/tmp/neo-docker-jobs-${process.pid}-${Math.random().toString(36).slice(2)}`,
		clock: () => now,
		mode: "in-process",
		host,
	});
	jobDeps = {
		db,
		secrets,
		roots: { projects: "/tmp/x", state: "/tmp/y" },
		proxySubnet: "172.30.0.0/16",
		lanSubnet: "172.29.0.0/16",
		lanIp: "192.168.1.5",
		clock: () => now,
	};
	jobs.register(createImagePullJob(() => jobDeps) as JobImpl<unknown>);
	jobs.register(createImageUpdateJob(() => jobDeps) as JobImpl<unknown>);
	services = new DockerServices({
		db,
		docker: host.docker,
		boxes: host.dockers,
		jobs,
		secrets,
		clock: () => now,
		proxySubnet: "172.30.0.0/16",
		redeploy: async (name) => {
			redeployed.push(name);
		},
		onError: (error) => errors.push(error),
	});
	// the registry call is replaced: the answer is `remote[ref]`
	Object.assign(services.updates, {
		o: {
			...(services.updates as unknown as { o: object }).o,
			remote: async (ref: string, auth?: { username: string }) => {
				remoteCalls.push({ ref, username: auth?.username });
				const digest = remote[ref];
				if (!digest) throw new Error("The registry does not have this image");
				return digest;
			},
		},
	});
});
afterEach(async () => {
	services.stop();
	await jobs.stop();
	db.$client.close();
});

const D = (c: string) => `sha256:${c.repeat(64)}`;

describe("images", () => {
	test("the list joins the images with the stacks that use them", async () => {
		const list = await services.images.list();
		const jelly = list.find(
			(i) => i.repo === "jellyfin/jellyfin" && i.tag === "10.10.3",
		);
		expect(jelly).toBeDefined();
		expect(jelly?.usedBy).toEqual(["jellyfin"]);
		expect(jelly?.containers).toBeGreaterThan(0);
		expect(jelly?.update).toBeNull();
		expect(list.length).toBeGreaterThanOrEqual(20);
	});

	test("remove of an image a container uses is CONFLICT and names the stack; an unused one goes", async () => {
		const list = await services.images.list();
		const used = list.find((i) => i.usedBy.length > 0);
		await expect(services.images.remove(used?.id ?? "")).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining(used?.usedBy[0] ?? "?"),
		});
		const unused = list.find((i) => i.containers === 0 && i.repo !== null);
		expect(unused).toBeDefined();
		await services.images.remove(unused?.id ?? "");
		expect(
			(await services.images.list()).some((i) => i.id === unused?.id),
		).toBe(false);
		await expect(services.images.remove("f".repeat(64))).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	test("prune with all false asks for dangling images only; with all true for every unused one; images in use stay", async () => {
		const calls: boolean[] = [];
		const real = host.docker.pruneImages.bind(host.docker);
		host.docker.pruneImages = async (o) => {
			calls.push(o.all);
			return real(o);
		};
		const before = await services.images.list();
		const inUse = before.filter((i) => i.containers > 0).map((i) => i.id);
		const dangling = await services.images.prune(false);
		const all = await services.images.prune(true);
		expect(calls).toEqual([false, true]);
		expect(all.reclaimedBytes).toBeGreaterThanOrEqual(dangling.reclaimedBytes);
		const after = new Set((await services.images.list()).map((i) => i.id));
		for (const id of inUse) expect(after.has(id)).toBe(true);
	});

	test("a prune with a list removes what is in it and nothing else", async () => {
		const used = new Set(
			(await host.docker.containers({ all: true })).map((c) => c.imageId),
		);
		const unused = (await host.docker.images()).filter((i) => !used.has(i.id));
		expect(unused.length).toBeGreaterThan(1);
		const one = unused[0]?.id as string;
		const result = await services.images.prune(true, undefined, [one]);
		expect(result.removed).toEqual([one]);
		const left = (await host.docker.images()).map((i) => i.id);
		for (const image of unused.slice(1)) expect(left).toContain(image.id);
	});

	test("update available when the registry's digest differs from every local digest; not when it matches", async () => {
		const ref = "jellyfin/jellyfin:10.10.3";
		const local = (await host.docker.images())
			.find((i) => i.repoTags.includes(ref))
			?.repoDigests[0]?.split("@")[1];
		expect(local).toMatch(/^sha256:/);
		remote[ref] = D("e");
		const found = await services.updates.check(ref);
		expect(found).toMatchObject({
			available: true,
			remoteDigest: D("e"),
			error: null,
		});
		remote[ref] = local ?? "";
		now += 4_000_000;
		expect(await services.updates.check(ref)).toMatchObject({
			available: false,
		});
		const row = (await services.images.list()).find(
			(i) => i.tag === "10.10.3" && i.repo === "jellyfin/jellyfin",
		);
		expect(row?.update).toMatchObject({ available: false, error: null });
	});

	test("a failing check is stored with the reason; no digest of the image on this host is not an update", async () => {
		const failed = await services.updates.check("ghcr.io/unknown/thing:1");
		expect(failed).toMatchObject({
			available: false,
			error: "The registry does not have this image",
		});
		remote["ghcr.io/unknown/thing:1"] = D("1");
		expect(
			await services.updates.check("ghcr.io/unknown/thing:1"),
		).toMatchObject({
			available: false,
			error: "this host has no digest of the image",
		});
		expect(db.select().from(imageUpdate).all()).toHaveLength(1);
	});

	test("checkAll asks once per reference and hour, only for images stacks use, and a manual check may repeat after a minute", async () => {
		const used = await services.updates.usedRefs();
		expect(used).toContain("jellyfin/jellyfin:10.10.3");
		for (const ref of used) remote[ref] = D("d");
		await services.updates.checkAll();
		const first = remoteCalls.length;
		expect(first).toBe(used.length);
		await services.updates.checkAll();
		expect(remoteCalls).toHaveLength(first);
		now += 61_000;
		await services.updates.checkAll({ manual: true });
		expect(remoteCalls).toHaveLength(2 * first);
		now += 3_600_001;
		await services.updates.checkAll();
		expect(remoteCalls).toHaveLength(3 * first);
	});

	test("the stored login of the image's registry is what the check uses; nothing else", async () => {
		services.registries.add({
			host: "ghcr.io",
			username: "neo-t",
			password: PASS,
			note: "",
		});
		const ref = "ghcr.io/jellyfin/jellyfin-vaapi-helper:1.2";
		remote[ref] = D("1");
		await services.updates.check(ref);
		remote["jellyfin/jellyfin:10.10.3"] = D("1");
		await services.updates.check("jellyfin/jellyfin:10.10.3");
		expect(remoteCalls).toEqual([
			{ ref, username: "neo-t" },
			{ ref: "jellyfin/jellyfin:10.10.3", username: undefined },
		]);
	});

	test("pull starts the image.pull job once for a retried request", async () => {
		const a = await services.images.pull({ ref: "busybox:1.36", opId: OP });
		const b = await services.images.pull({ ref: "busybox:1.36", opId: OP });
		expect(b.jobId).toBe(a.jobId);
		const done = await jobs.ended(a.jobId);
		void done;
		expect(jobs.get(a.jobId)?.state).toBe("succeeded");
	});

	test("update with redeploy deploys the stacks that run the tag once the pull succeeded", async () => {
		const { jobId } = await services.images.update({
			ref: "jellyfin/jellyfin:10.10.3",
			redeploy: true,
			opId: OP,
		});
		await jobs.ended(jobId);
		await new Promise((r) => setTimeout(r, 100));
		expect(jobs.get(jobId)?.state).toBe("succeeded");
		expect(redeployed).toEqual(["jellyfin"]);
		const plain = await services.images.update({
			ref: "jellyfin/jellyfin:10.10.3",
			redeploy: false,
			opId: "00000000-0000-4000-8000-000000000002",
		});
		await jobs.ended(plain.jobId);
		await new Promise((r) => setTimeout(r, 100));
		expect(redeployed).toEqual(["jellyfin"]);
	});

	// nobody waits for what follows a finished pull: a rejection that leaves it ends neod
	test("a redeploy after a pull that cannot read the containers is reported and ends there", async () => {
		const unheard: string[] = [];
		const listen = (error: unknown) => unheard.push(String(error));
		process.on("unhandledRejection", listen);
		host.docker.containers = async () => {
			throw new NeoError("UNAVAILABLE", "docker did not finish in time");
		};
		const { jobId } = await services.images.update({
			ref: "jellyfin/jellyfin:10.10.3",
			redeploy: true,
			opId: OP,
		});
		await jobs.ended(jobId);
		await new Promise((r) => setTimeout(r, 100));
		process.off("unhandledRejection", listen);

		expect(unheard).toEqual([]);
		expect(errors.map(String)).toContain(
			"NeoError: docker did not finish in time",
		);
		expect(redeployed).toEqual([]);
	});

	describe("a local image", () => {
		const build = (tag: string, message: string) => {
			const dir = mkdtempSync(join(tmpdir(), "neo-local-"));
			writeFileSync(join(dir, "Dockerfile"), "FROM debian:13-slim\n");
			writeFileSync(join(dir, "msg.txt"), message);
			return host.docker.buildImage(
				{
					context: dir,
					dockerfile: "Dockerfile",
					tags: [`local/hello:${tag}`],
					buildArgs: {},
				},
				{},
			);
		};

		test("is never pulled: image.pull refuses it, and nothing reaches the driver", async () => {
			await build("latest", "one");
			let pulled = false;
			host.docker.pullImage = async () => {
				pulled = true;
				return { digest: null };
			};
			await expect(
				services.images.pull({ ref: "local/hello:latest", opId: OP }),
			).rejects.toMatchObject({
				code: "INVALID",
				message: "local images are built, not pulled",
			});
			expect(pulled).toBe(false);
			expect(jobs.list({ kind: "image.pull" })).toEqual([]);
		});

		test("image.update without a redeploy refuses it too", async () => {
			await expect(
				services.images.update({
					ref: "local/hello:latest",
					redeploy: false,
					opId: OP,
				}),
			).rejects.toMatchObject({ code: "INVALID" });
		});

		test("image.update with a redeploy runs no pull and deploys the stacks that run it", async () => {
			await build("latest", "one");
			const dir = mkdtempSync(join(tmpdir(), "neo-local-stack-"));
			writeFileSync(
				join(dir, "compose.yaml"),
				"services:\n  web:\n    image: local/hello:latest\n    command: sleep 3600\n",
			);
			await host.docker.compose.up(
				{
					name: "shop",
					directory: dir,
					files: [join(dir, "compose.yaml")],
					envFiles: [],
				},
				{
					pull: "never",
					build: false,
					wait: false,
					waitTimeoutS: 5,
					onLine() {},
				},
			);
			let pulled = false;
			host.docker.pullImage = async () => {
				pulled = true;
				return { digest: null };
			};
			const { jobId } = await services.images.update({
				ref: "local/hello:latest",
				redeploy: true,
				opId: OP,
			});
			await jobs.ended(jobId);
			await new Promise((r) => setTimeout(r, 100));
			expect(jobs.get(jobId)).toMatchObject({
				state: "succeeded",
				kind: "image.update",
			});
			expect(pulled).toBe(false);
			expect(redeployed).toEqual(["shop"]);
		});

		test("the list tells a newer local build at once and drops it when the stack runs it, with no check in between", async () => {
			await build("latest", "one");
			const dir = mkdtempSync(join(tmpdir(), "neo-local-stack-"));
			writeFileSync(
				join(dir, "compose.yaml"),
				"services:\n  web:\n    image: local/hello:latest\n    command: sleep 3600\n",
			);
			const up = () =>
				host.docker.compose.up(
					{
						name: "shop",
						directory: dir,
						files: [join(dir, "compose.yaml")],
						envFiles: [],
					},
					{
						pull: "never",
						build: false,
						wait: false,
						waitTimeoutS: 5,
						onLine() {},
					},
				);
			const row = async () =>
				(await services.images.list()).find(
					(i) => i.repo === "local/hello" && i.tag === "latest",
				);
			await up();
			expect((await row())?.update?.available).toBe(false);
			await build("latest", "two");
			expect((await row())?.update?.available).toBe(true);
			await up();
			expect((await row())?.update?.available).toBe(false);
		});

		// I-2: the list reuses what it fetched, looks at :latest only and never writes
		test("the list asks Docker for images and containers once, checks only :latest and writes nothing", async () => {
			await build("latest", "one");
			await build("b1", "one");
			await build("b2", "two");
			const calls = { images: 0, containers: 0 };
			const images = host.docker.images.bind(host.docker);
			const containers = host.docker.containers.bind(host.docker);
			host.docker.images = async () => {
				calls.images += 1;
				return images();
			};
			host.docker.containers = async (...args) => {
				calls.containers += 1;
				return containers(...args);
			};
			const list = await services.images.list();
			expect(calls).toEqual({ images: 1, containers: 1 });
			expect(db.select().from(imageUpdate).all()).toEqual([]);
			const local = list.filter((i) => i.repo === "local/hello");
			expect(local.map((i) => i.tag).sort()).toEqual(["b1", "b2", "latest"]);
			expect(local.find((i) => i.tag === "latest")?.update).toMatchObject({
				available: false,
				error: null,
			});
			expect(local.find((i) => i.tag === "b1")?.update).toBeNull();
		});

		test("a bare local/<name> is listed with its stack like local/<name>:latest", async () => {
			await build("latest", "one");
			const dir = mkdtempSync(join(tmpdir(), "neo-local-stack-"));
			writeFileSync(
				join(dir, "compose.yaml"),
				"services:\n  web:\n    image: local/hello\n    command: sleep 3600\n",
			);
			await host.docker.compose.up(
				{
					name: "shop",
					directory: dir,
					files: [join(dir, "compose.yaml")],
					envFiles: [],
				},
				{
					pull: "never",
					build: false,
					wait: false,
					waitTimeoutS: 5,
					onLine() {},
				},
			);
			const row = (await services.images.list()).find(
				(i) => i.repo === "local/hello" && i.tag === "latest",
			);
			expect(row?.usedBy).toEqual(["shop"]);
		});
	});
});

describe("pull job and registry credentials", () => {
	test("the job reads the stored login from the vault and hands it to the driver; params, result and log carry no password", async () => {
		services.registries.add({
			host: "ghcr.io",
			username: "neo-t",
			password: PASS,
			note: "x",
		});
		let auth: unknown;
		const real = host.docker.pullImage.bind(host.docker);
		host.docker.pullImage = async (ref, opts) => {
			auth = opts.auth;
			return real(ref, opts);
		};
		// the mock has the image locally
		const { jobId } = await services.images.pull({
			ref: "ghcr.io/jellyfin/jellyfin-vaapi-helper:1.2",
			opId: OP,
		});
		await jobs.ended(jobId);
		expect(jobs.get(jobId)?.state).toBe("succeeded");
		expect(auth).toEqual({
			host: "ghcr.io",
			username: "neo-t",
			password: PASS,
		});
		const stored = JSON.stringify(
			db.$client.prepare("select * from job").all(),
		);
		expect(stored).not.toContain(PASS);
		expect(JSON.stringify(jobs.get(jobId))).not.toContain(PASS);
	});

	test("an image of a registry without a login is pulled without credentials", async () => {
		let auth: unknown = "unset";
		const real = host.docker.pullImage.bind(host.docker);
		host.docker.pullImage = async (ref, opts) => {
			auth = opts.auth;
			return real(ref, opts);
		};
		const { jobId } = await services.images.pull({
			ref: "busybox:1.36",
			opId: OP,
		});
		await jobs.ended(jobId);
		expect(auth).toBeUndefined();
	});

	test("add never returns or lists the password; it is sealed, deduplicated by host, and removed with the login", () => {
		const added = services.registries.add({
			host: "GHCR.io",
			username: "me",
			password: PASS,
			note: "n",
		});
		expect(added).toMatchObject({
			host: "ghcr.io",
			username: "me",
			note: "n",
			lastCheck: null,
		});
		expect(JSON.stringify(added)).not.toContain(PASS);
		expect(JSON.stringify(services.registries.list())).not.toContain(PASS);
		expect(JSON.stringify(db.select().from(registry).all())).not.toContain(
			PASS,
		);
		expect(secrets.has(`registry/${added.id}/password`)).toBe(true);
		expect(() =>
			services.registries.add({
				host: "ghcr.io",
				username: "x",
				password: "y",
				note: "",
			}),
		).toThrow(/already/);
		expect(() =>
			services.registries.add({
				host: "docker.io",
				username: "a\nb",
				password: "y",
				note: "",
			}),
		).toThrow();
		services.registries.add({
			host: "index.docker.io",
			username: "me",
			password: "p",
			note: "",
		});
		expect(services.registries.list().map((r) => r.host)).toEqual([
			"docker.io",
			"ghcr.io",
		]);
		services.registries.remove(added.id);
		expect(secrets.has(`registry/${added.id}/password`)).toBe(false);
		expect(() => services.registries.remove(added.id)).toThrow(/No such/);
	});

	test("without the secret key no login can be stored", () => {
		const noKey = new DockerServices({
			db,
			docker: host.docker,
			jobs,
			secrets: new SecretStore(db, undefined, () => now),
			clock: () => now,
			proxySubnet: "172.30.0.0/16",
			redeploy: async () => {},
		});
		expect(() =>
			noKey.registries.add({
				host: "ghcr.io",
				username: "me",
				password: "p",
				note: "",
			}),
		).toThrow(/secret key/);
	});

	test("a Docker Hub login is found for an image without a registry part", () => {
		services.registries.add({
			host: "docker.io",
			username: "me",
			password: PASS,
			note: "",
		});
		expect(services.registries.credentialFor("busybox:1.36")?.username).toBe(
			"me",
		);
		expect(services.registries.credentialFor("jellyfin/jellyfin")?.host).toBe(
			"docker.io",
		);
		expect(services.registries.credentialFor("ghcr.io/x/y")).toBeNull();
	});

	test("a stack pull gets one login per registry, only for images of that registry, and bad references are skipped", () => {
		services.registries.add({
			host: "ghcr.io",
			username: "me",
			password: PASS,
			note: "",
		});
		const logins = registryLogins(services.registries, [
			"ghcr.io/a/b:1",
			"ghcr.io/c/d",
			"busybox",
			"",
			"not a ref !!",
		]);
		expect(logins).toEqual([
			{ host: "ghcr.io", username: "me", password: PASS },
		]);
		expect(registryLogins(services.registries, ["busybox"])).toEqual([]);
	});
});

describe("volumes", () => {
	test("list has sizes, the owner stack and in-use; create and remove a volume with the typed name", async () => {
		const list = await services.volumes.list();
		const config = list.find((v) => v.name === "jellyfin_config");
		expect(config).toMatchObject({ stack: "jellyfin", inUse: true });
		expect(config?.sizeBytes).toBeGreaterThan(0);
		await services.volumes.create({ name: "neo-t-vol", driver: "local" });
		const made = (await services.volumes.list()).find(
			(v) => v.name === "neo-t-vol",
		);
		expect(made).toMatchObject({ stack: null, inUse: false, nfs: null });
		await expect(
			services.volumes.remove("neo-t-vol", "nope"),
		).rejects.toMatchObject({ code: "INVALID" });
		await services.volumes.remove("neo-t-vol", "neo-t-vol");
		expect(
			(await services.volumes.list()).some((v) => v.name === "neo-t-vol"),
		).toBe(false);
	});

	test("a volume of a stack that has containers cannot be removed", async () => {
		await expect(
			services.volumes.remove("jellyfin_config", "jellyfin_config"),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	test("an NFS volume needs the NAS service (3.18) and is UNAVAILABLE without it", async () => {
		await expect(
			services.volumes.create({
				name: "neo-t-nfs",
				driver: "nfs",
				nfs: { mount: "nas", subdir: "docker/x" },
			}),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	test("sizes are cached for five minutes", async () => {
		let calls = 0;
		const real = host.docker.volumeSizes.bind(host.docker);
		host.docker.volumeSizes = async () => {
			calls += 1;
			return real();
		};
		await services.volumes.list();
		await services.volumes.list();
		expect(calls).toBe(1);
		now += 5 * 60_000 + 1;
		await services.volumes.list();
		expect(calls).toBe(2);
	});
});

describe("networks", () => {
	test("system networks cannot be removed; neo-proxy is one of them", async () => {
		for (const name of ["bridge", "host", "none", "neo-proxy"])
			await expect(services.networks.remove(name)).rejects.toMatchObject({
				code: "CONFLICT",
			});
		const list = await services.networks.list();
		expect(list.find((n) => n.name === "neo-proxy")).toMatchObject({
			system: true,
			internal: true,
		});
	});

	test("create refuses a subnet that overlaps an existing network and a name that exists; the network is labelled managed", async () => {
		const jelly = (await services.networks.list()).find(
			(n) => n.name === "jellyfin_default",
		);
		const subnet = jelly?.subnet ?? "";
		expect(subnet).toMatch(/\//);
		await expect(
			services.networks.create({
				name: "neo-t-n1",
				subnet: "192.168.50.0/24",
				internal: false,
			}),
		).resolves.toBeUndefined();
		await expect(
			services.networks.create({
				name: "neo-t-n2",
				subnet: "192.168.50.0/25",
				internal: false,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			services.networks.create({ name: "neo-t-n1", internal: false }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(
			(await services.networks.list()).find((n) => n.name === "neo-t-n1"),
		).toMatchObject({ neoManaged: true, internal: false });
		await services.networks.remove("neo-t-n1");
		await expect(services.networks.remove("neo-t-n1")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	test("a network with containers is CONFLICT", async () => {
		const used = (await services.networks.list()).find(
			(n) => n.containers > 0 && !n.system,
		);
		expect(used).toBeDefined();
		await expect(
			services.networks.remove(used?.name ?? ""),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});
});

describe("containers", () => {
	test("list carries live numbers; an action goes to the driver; the history is kept for the charts", async () => {
		const list = await services.containers.list(true);
		expect(list.length).toBeGreaterThan(10);
		const running = list.find((c) => c.state === "running");
		expect(running?.cpuPercent).not.toBeNull();
		expect(JSON.stringify(list)).not.toContain('"labels"');
		expect(
			services.containers.historyOf(running?.id ?? "").length,
		).toBeGreaterThan(0);
		await services.containers.action(running?.id ?? "", "stop");
		const after = (await services.containers.list(true)).find(
			(c) => c.id === running?.id,
		);
		expect(after?.state).not.toBe("running");
		services.containers.stop();
	});

	test("the list asks Docker to go around a container it cannot inspect", async () => {
		const containers = host.docker.containers.bind(host.docker);
		const asked: unknown[] = [];
		host.docker.containers = async (filter) => {
			asked.push(filter);
			return containers(filter);
		};
		await services.containers.list(true);
		expect(asked).toContainEqual({ all: true, partial: true });
		services.containers.stop();
	});

	test("info reports the engine and the proxy subnet; an unreachable engine is not an error", async () => {
		const info = await services.info();
		expect(info).toMatchObject({
			available: true,
			proxySubnet: "172.30.0.0/16",
		});
		expect(info.version).toBeTruthy();
		host.docker.info = async () => {
			throw new Error("down");
		};
		expect(await services.info()).toMatchObject({
			available: false,
			version: null,
		});
	});
});

describe("with a second box", () => {
	const BOX = "box-00000b02";
	let far: MockDocker;

	beforeEach(() => {
		far = createMockDocker({ seed: "box-2" });
		host.dockers.attach(BOX, far, {
			name: "box-2",
			onChange: () => () => {},
		});
	});
	afterEach(() => host.dockers.detach(BOX));

	test("containers of the other box are listed only when asked for, with their box and no stack", async () => {
		expect(
			(await services.containers.list(true)).some((c) => c.box !== undefined),
		).toBe(false);
		const all = await services.containers.list(true, { boxes: true });
		const away = all.filter((c) => c.box === BOX);
		expect(away.map((c) => c.name).sort()).toEqual([
			"uptime-web-1",
			"uptime-whoami-1",
		]);
		expect(away.every((c) => c.stack === null && c.offline === false)).toBe(
			true,
		);
		expect(JSON.stringify(away)).not.toContain('"labels"');
		// the numbers are sampled in the background: the list never waits for them
		await vi.waitFor(async () => {
			const again = await services.containers.list(true, { boxes: true });
			expect(
				again.find((c) => c.name === "uptime-web-1")?.cpuPercent,
			).not.toBeNull();
		});
		const running = await services.containers.list(false, { boxes: true });
		expect(running.filter((c) => c.box === BOX).map((c) => c.name)).toEqual([
			"uptime-web-1",
		]);
		services.containers.stop();
	});

	test("an action with a box acts there; without one it acts on this server", async () => {
		const id = (await far.containers({ all: true })).find(
			(c) => c.name === "uptime-web-1",
		)?.id as string;
		await expect(services.containers.action(id, "stop")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await services.containers.action(id, "stop", BOX);
		expect((await far.container(id))?.state).not.toBe("running");
	});

	test("images are listed per box and removed on the box that is named", async () => {
		const local = await services.images.list();
		const all = await services.images.list({ boxes: true });
		expect(all.filter((i) => i.box === undefined)).toEqual(local);
		const away = all.filter((i) => i.box === BOX);
		const whoami = away.find((i) => i.repo === "traefik/whoami");
		expect(whoami).toMatchObject({ containers: 1, usedBy: [], update: null });
		const kuma = away.find((i) => i.repo === "louislam/uptime-kuma");
		await expect(
			services.images.remove(kuma?.id as string, BOX),
		).rejects.toMatchObject({ code: "CONFLICT" });

		const whoamiId = (await far.containers({ all: true })).find(
			(c) => c.name === "uptime-whoami-1",
		)?.id as string;
		await far.containerAction(whoamiId, "remove");
		await services.images.remove(whoami?.id as string, BOX);
		expect((await far.images()).flatMap((i) => i.repoTags)).not.toContain(
			"traefik/whoami:latest",
		);
		expect(await services.images.list()).toEqual(local);

		const pruned = vi.spyOn(far, "pruneImages");
		const here = vi.spyOn(host.docker, "pruneImages");
		await services.images.prune(true, BOX);
		expect(pruned).toHaveBeenCalledWith({ all: true });
		expect(here).not.toHaveBeenCalled();
		// the list reaches the box as it was given
		const only = [`sha256:${"a".repeat(64)}`];
		await services.images.prune(true, BOX, only);
		expect(pruned).toHaveBeenLastCalledWith({ all: true, only });
		await expect(
			services.images.prune(true, "box-0a0a0a0a"),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("a pull with a box runs on that box, with the stored login, and the box cannot echo it into the log", async () => {
		services.registries.add({
			host: "ghcr.io",
			username: "neo-t",
			password: PASS,
			note: "x",
		});
		const here = vi.spyOn(host.docker, "pullImage");
		let auth: unknown;
		far.pullImage = async (_ref, opts) => {
			auth = opts.auth;
			opts.onLine?.(`got ${PASS}`);
			throw new NeoError("INTERNAL", `bad login neo-t ${PASS}`);
		};
		const { jobId } = await services.images.pull({
			ref: "ghcr.io/example/app:1",
			opId: OP,
			box: BOX,
		});
		await jobs.ended(jobId);
		expect(here).not.toHaveBeenCalled();
		expect(auth).toMatchObject({ password: PASS });
		expect(jobs.get(jobId)?.state).toBe("failed");
		expect(JSON.stringify(jobs.get(jobId))).not.toContain(PASS);
		expect(
			JSON.stringify(db.$client.prepare("select * from job").all()),
		).not.toContain(PASS);
	});

	test("volumes and networks say their box; a volume is removed there", async () => {
		const local = await services.volumes.list();
		const all = await services.volumes.list({ boxes: true });
		expect(all.filter((v) => v.box === undefined)).toEqual(local);
		expect(all.filter((v) => v.box === BOX)).toEqual([
			expect.objectContaining({
				name: "uptime_data",
				stack: "uptime",
				inUse: true,
				backup: null,
				offline: false,
			}),
		]);
		await expect(
			services.volumes.remove("uptime_data", "uptime_data"),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			services.volumes.remove("uptime_data", "uptime_data", BOX),
		).rejects.toMatchObject({ code: "CONFLICT" });
		for (const c of await far.containers({ all: true }))
			await far.containerAction(c.id, "kill").catch(() => {});
		for (const c of await far.containers({ all: true }))
			await far.containerAction(c.id, "remove");
		await services.volumes.remove("uptime_data", "uptime_data", BOX);
		expect(await far.volumes()).toEqual([]);

		const networks = await services.networks.list({ boxes: true });
		expect(networks.filter((n) => n.box === BOX).map((n) => n.name)).toContain(
			"uptime_default",
		);
		expect((await services.networks.list()).some((n) => n.box)).toBe(false);
	});
});

/** What `docker compose up` in a folder `home_assistant` leaves behind: a project name no stack of the panel can have. */
async function plainCompose(docker: DockerDriver): Promise<void> {
	await docker.createVolume({
		name: "home_assistant_config",
		driver: "local",
		options: {},
		labels: { "com.docker.compose.project": "home_assistant" },
	});
	await docker.createNetwork({
		name: "home_assistant_default",
		internal: false,
		labels: { "com.docker.compose.project": "home_assistant" },
	});
}

describe("one odd project name never breaks a list", () => {
	const BOX = "box-00000b02";
	afterEach(() => host.dockers.detach(BOX));

	test("on this server, and with one box every answer is the same whether other boxes are asked for or not", async () => {
		await plainCompose(host.docker);
		const volumes = await services.volumes.list();
		expect(
			volumes.find((v) => v.name === "home_assistant_config"),
		).toMatchObject({ stack: "home_assistant", inUse: false });
		expect(z.array(DockerVolume).parse(volumes)).toEqual(volumes);
		const networks = await services.networks.list();
		expect(z.array(DockerNetwork).parse(networks)).toEqual(networks);
		expect(
			networks.find((n) => n.name === "home_assistant_default")?.stack,
		).toBe("home_assistant");

		expect(await services.volumes.list({ boxes: true })).toEqual(volumes);
		expect(await services.networks.list({ boxes: true })).toEqual(networks);
		expect(await services.images.list({ boxes: true })).toEqual(
			await services.images.list(),
		);
		for (const row of [...volumes, ...networks])
			for (const key of ["box", "offline", "seenAt"])
				expect(row).not.toHaveProperty(key);
	});

	test("on the other box", async () => {
		const far = createMockDocker({ seed: "box-2" });
		await plainCompose(far);
		host.dockers.attach(BOX, far, {
			name: "box-2",
			onChange: () => () => {},
		});
		const volumes = await services.volumes.list({ boxes: true });
		const networks = await services.networks.list({ boxes: true });
		expect(z.array(DockerVolume).parse(volumes)).toEqual(volumes);
		expect(z.array(DockerNetwork).parse(networks)).toEqual(networks);
		expect(volumes.find((v) => v.name === "home_assistant_config")?.box).toBe(
			BOX,
		);
		expect(volumes.some((v) => v.box === undefined)).toBe(true);
	});

	test("an odd number or row of this server's Docker is shown as far as it is valid, or left out and said", async () => {
		const said: string[] = [];
		const real = await host.docker.images();
		host.docker.images = async () => [
			{ ...(real[0] as ImageRecord), sizeBytes: 1.5 },
			{ ...(real[1] as ImageRecord), createdAt: 1.5 },
			...real.slice(2),
		];
		const odd = new DockerServices({
			db,
			docker: host.docker,
			jobs,
			secrets,
			clock: () => now,
			proxySubnet: "172.30.0.0/16",
			redeploy: async () => {},
			onError: (error) => said.push((error as Error).message),
		});
		const list = await odd.images.list();
		expect(z.array(ImageInfo).parse(list)).toEqual(list);
		expect(list.some((i) => i.id === real[0]?.id)).toBe(false);
		expect(list.find((i) => i.id === real[1]?.id)?.createdAt).toBeNull();
		await odd.images.list();
		expect(said).toEqual(["images: 1 entry could not be read and is left out"]);
	});
});
