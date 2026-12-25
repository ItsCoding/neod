import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, type HostDrivers } from "@neo/host";
import { NeoError } from "@neo/shared/errors";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { SecretStore } from "../secrets/store.js";
import { mockRegistryRemote } from "./mock-registry.js";
import { Registries } from "./registries.js";
import { ImageUpdates } from "./update-check.js";
import {
	BOX,
	computers,
	type Has,
	NEW,
	NOW,
	OLD,
	OTHER,
	olderCopy,
	REF,
	runs,
} from "./update-check-test-support.js";

let db: Db;
let host: HostDrivers;
let base: string;
let remoteCalls: string[];
let extra: string[];
let updates: ImageUpdates;
const now = 1_800_000_000_000;

beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-update-check-"));
	db = openDb(":memory:");
	runMigrations(db);
	host = createHost({ NEO_HOST: "mock" });
	remoteCalls = [];
	extra = [];
	updates = new ImageUpdates({
		db,
		docker: host.docker,
		registries: new Registries(
			db,
			new SecretStore(db, randomBytes(32), () => now),
			() => now,
		),
		clock: () => now,
		extraRefs: () => extra,
		// the registry seam: a local reference must never get here
		remote: async (ref) => {
			remoteCalls.push(ref);
			if (ref.startsWith("local/"))
				throw new Error("the registry was asked about a local image");
			return `sha256:${"f".repeat(64)}`;
		},
	});
});
afterEach(() => {
	db.$client.close();
	rmSync(base, { recursive: true, force: true });
});

async function build(tag: string, message: string) {
	const dir = join(base, `ctx-${tag}-${message}`);
	mkdirSync(dir, { recursive: true });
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
}

async function run(image: string, project = "shop") {
	const dir = join(base, `project-${project}`);
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "compose.yaml"),
		`services:\n  web:\n    image: ${image}\n    command: sleep 3600\n`,
	);
	await host.docker.compose.up(
		{
			name: project,
			directory: dir,
			files: [join(dir, "compose.yaml")],
			envFiles: [],
		},
		{ pull: "never", build: false, wait: false, waitTimeoutS: 5, onLine() {} },
	);
}

describe("a local image", () => {
	test("is checked without the registry: a container on an older image is an update", async () => {
		const first = await build("latest", "one");
		await run("local/hello:latest");
		const second = await build("latest", "two");
		const result = await updates.check("local/hello:latest");
		expect(remoteCalls).toEqual([]);
		expect(result).toMatchObject({ available: true, error: null });
		expect(result.remoteDigest).toBe(second.imageId);
		expect(updates.status("local/hello:latest")).toMatchObject({
			available: true,
			remoteDigest: second.imageId,
		});
		const row = db.$client
			.prepare("select local_digest from image_update where ref = ?")
			.get("local/hello:latest") as { local_digest: string };
		expect(row.local_digest).toBe(first.imageId);
	});

	test("is no update when the containers run the image the tag points to", async () => {
		const only = await build("latest", "one");
		await run("local/hello:latest");
		const result = await updates.check("local/hello:latest");
		expect(result).toMatchObject({ available: false, error: null });
		expect(result.remoteDigest).toBe(only.imageId);
	});

	test("is no update when nothing runs it", async () => {
		await build("latest", "one");
		expect(await updates.check("local/hello:latest")).toMatchObject({
			available: false,
			error: null,
		});
	});

	test("a bare local/<name> is the same as :latest", async () => {
		await build("latest", "one");
		await run("local/hello");
		await build("latest", "two");
		expect(await updates.check("local/hello")).toMatchObject({
			available: true,
		});
		expect(remoteCalls).toEqual([]);
	});

	test("without an image the answer is an error, still without the registry", async () => {
		const result = await updates.check("local/hello:latest");
		expect(result).toMatchObject({ available: false, remoteDigest: null });
		expect(result.error).toMatch(/no image/);
		expect(remoteCalls).toEqual([]);
	});

	test("a stopped container does not count", async () => {
		await build("latest", "one");
		await run("local/hello:latest");
		const [container] = await host.docker.containers({ project: "shop" });
		await host.docker.containerAction(container?.id ?? "", "stop");
		await build("latest", "two");
		expect(await updates.check("local/hello:latest")).toMatchObject({
			available: false,
		});
	});

	test("checkAll never gives a local reference to the registry", async () => {
		await build("latest", "one");
		await run("local/hello:latest");
		await build("latest", "two");
		await updates.checkAll({ manual: true });
		expect(remoteCalls.filter((r) => r.startsWith("local/"))).toEqual([]);
		expect(updates.status("local/hello:latest")?.available).toBe(true);
	});
});

describe("the registry pass", () => {
	test("includes the base images of image projects, once", async () => {
		extra = ["debian:13-slim", "debian:13-slim", "ghcr.io/x/y@sha256:abc"];
		await updates.checkAll({ manual: true });
		expect(remoteCalls.filter((r) => r === "debian:13-slim")).toHaveLength(1);
		expect(remoteCalls).not.toContain("ghcr.io/x/y@sha256:abc");
		expect(updates.status("debian:13-slim")).not.toBeNull();
	});
});

describe("the stored check after a job", () => {
	const JELLY = "jellyfin/jellyfin:10.10.3";

	/** A job service that lets the test settle jobs. */
	function fakeJobs() {
		const listeners = new Set<(view: unknown, params: unknown) => void>();
		return {
			onSettled(listener: (view: never, params: unknown) => void) {
				listeners.add(listener as never);
				return () => listeners.delete(listener as never);
			},
			settle(kind: string, params: unknown, state = "succeeded") {
				for (const l of [...listeners]) l({ kind, state }, params);
			},
		};
	}

	function withMockRegistry(): ImageUpdates {
		return new ImageUpdates({
			db,
			docker: host.docker,
			registries: new Registries(
				db,
				new SecretStore(db, randomBytes(32), () => now),
				() => now,
			),
			clock: () => now,
			remote: mockRegistryRemote(host.docker),
		});
	}

	test("a pull that ends refreshes the stored check of its image, so the update is no longer there", async () => {
		const checker = withMockRegistry();
		const jobs = fakeJobs();
		checker.watchJobs(jobs);
		expect((await checker.check(JELLY)).available).toBe(true);
		await host.docker.pullImage(JELLY, {});
		// the stored check is stale until something refreshes it
		expect(checker.status(JELLY)?.available).toBe(true);
		jobs.settle("image.pull", { ref: JELLY });
		await checker.idle();
		expect(checker.status(JELLY)).toMatchObject({
			available: false,
			error: null,
		});
	});

	test.each([
		["stack.deploy", {}],
		["autoupdate.run", {}],
		["image.update", { ref: JELLY, redeploy: false }],
	])(
		"a %s job that ends refreshes the images that were waiting",
		async (kind, params) => {
			const checker = withMockRegistry();
			const jobs = fakeJobs();
			checker.watchJobs(jobs);
			// the seeded jellyfin stack runs the image
			await checker.check(JELLY);
			expect(checker.status(JELLY)?.available).toBe(true);
			await host.docker.pullImage(JELLY, {});
			jobs.settle(kind, params);
			await checker.idle();
			expect(checker.status(JELLY)?.available).toBe(false);
		},
	);

	test("a pull of a name without a tag refreshes the stored check of its :latest", async () => {
		const jobs = fakeJobs();
		updates.watchJobs(jobs);
		await updates.check("foo/bar:latest");
		expect(updates.status("foo/bar:latest")).not.toBeNull();
		const before = remoteCalls.filter((r) => r === "foo/bar:latest").length;
		jobs.settle("image.pull", { ref: "foo/bar" });
		await updates.idle();
		expect(remoteCalls.filter((r) => r === "foo/bar:latest")).toHaveLength(
			before + 1,
		);
	});

	test("a job of another kind, or one that has nothing to do with images, does not ask the registry", async () => {
		const checker = withMockRegistry();
		const jobs = fakeJobs();
		checker.watchJobs(jobs);
		await checker.check(JELLY);
		await host.docker.pullImage(JELLY, {});
		jobs.settle("vm.backup", {});
		await checker.idle();
		expect(checker.status(JELLY)?.available).toBe(true);
	});
});

describe("the images of another computer", () => {
	let made: ReturnType<typeof computers>[] = [];
	const two = (here: Has[], there: Has[], o: { noApp?: boolean } = {}) => {
		const c = computers(here, there, o);
		made.push(c);
		return c;
	};
	afterEach(() => {
		for (const c of made) c.close();
		made = [];
	});

	test.each([
		[
			"only the other computer is behind",
			[runs(NEW)],
			[runs(OLD)],
			false,
			true,
		],
		["only this server is behind", [runs(OLD)], [runs(NEW)], true, false],
		["both are current", [runs(NEW)], [runs(NEW)], false, false],
		[
			"the other computer keeps an older copy next to what its app runs",
			[runs(NEW)],
			[runs(NEW), olderCopy(OLD)],
			false,
			false,
		],
		[
			"this server keeps the current image, the other computer's app runs an older one",
			[runs(NEW)],
			[runs(OLD), olderCopy(NEW)],
			false,
			true,
		],
	])("%s", async (_name, here, there, local, far) => {
		const { updates: checker, asked } = two(here, there);
		await checker.checkAll();
		expect(checker.status(REF)).toMatchObject({
			available: local,
			error: null,
		});
		expect(checker.status(REF, BOX)).toMatchObject({
			available: far,
			error: null,
		});
		// one question to the registry, whoever has the image
		expect(asked).toEqual([REF]);
	});

	test("another tag of the same repository says nothing about either computer", async () => {
		const { updates: checker } = two(
			[runs(NEW)],
			[runs(NOW[OTHER] as string, OTHER)],
		);
		await checker.checkAll();
		expect(checker.status(REF)?.available).toBe(false);
		expect(checker.status(OTHER, BOX)?.available).toBe(false);
		// each is known only where it is used
		expect(checker.status(REF, BOX)).toBeNull();
		expect(checker.status(OTHER)).toBeNull();
		// asked for on this server all the same (a pull, an auto-update run): only what is here counts
		expect((await checker.check(REF)).available).toBe(false);
	});

	test("an app only there: nothing is stored for this server, and its images are not this server's", async () => {
		const { updates: checker } = two([], [runs(OLD)]);
		await checker.checkAll();
		expect(checker.status(REF)).toBeNull();
		expect(checker.status(REF, BOX)?.available).toBe(true);
		// what is scanned for vulnerabilities and offered in Maintenance stays this server's own
		expect(await checker.usedRefs()).not.toContain(REF);
	});

	test("a compose project run by hand on the other computer is not asked about", async () => {
		const { updates: checker, asked } = two(
			[],
			[{ ...runs(OLD), byHand: true }],
		);
		await checker.checkAll();
		expect(checker.status(REF, BOX)).toBeNull();
		expect(asked).toEqual([]);
	});

	test("a computer without an app of neod's is not asked anything", async () => {
		const { updates: checker, far } = two([runs(NEW)], [runs(OLD)], {
			noApp: true,
		});
		await checker.checkAll();
		expect(far.calls).toEqual([]);
		expect(checker.status(REF)?.available).toBe(false);
	});

	test("a computer that does not answer keeps what was last found, and this server's check goes on", async () => {
		const { updates: checker, far } = two([runs(OLD)], [runs(OLD)]);
		await checker.checkAll();
		far.away = true;
		await checker.checkAll({ manual: true });
		expect(checker.status(REF, BOX)).toMatchObject({
			available: true,
			error: null,
		});
		expect(checker.status(REF)?.available).toBe(true);
	});

	test("an image without a digest there is said, not taken for current", async () => {
		const { updates: checker } = two([], [runs(null)]);
		await checker.checkAll();
		expect(checker.status(REF, BOX)).toMatchObject({
			available: false,
			error: "that computer has no digest of the image",
		});
	});

	test("after a job the stored check of the other computer is looked at again", async () => {
		const there = [runs(OLD)];
		const { updates: checker } = two([], there);
		let settle = (_kind: string, _params: unknown) => {};
		checker.watchJobs({
			onSettled(listener) {
				settle = (kind, params) =>
					listener({ kind, state: "succeeded" }, params);
				return () => {};
			},
		});
		await checker.checkAll();
		there[0] = runs(NEW);
		settle("stack.deploy", {});
		await checker.idle();
		expect(checker.status(REF, BOX)?.available).toBe(false);
	});
});

describe("the timed check while Docker does not answer", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	// nobody waits for a timed check: a rejection that leaves it ends neod
	test("is reported and ends there, at the first check and six hours later", async () => {
		vi.useFakeTimers();
		const unheard: string[] = [];
		const listen = (error: unknown) => unheard.push(String(error));
		process.on("unhandledRejection", listen);
		const reported: string[] = [];
		host.docker.containers = () =>
			new Promise((_, reject) =>
				setTimeout(
					() =>
						reject(
							new NeoError("UNAVAILABLE", "docker did not finish in time"),
						),
					30_000,
				),
			);
		const checker = new ImageUpdates({
			db,
			docker: host.docker,
			registries: new Registries(
				db,
				new SecretStore(db, randomBytes(32), () => now),
				() => now,
			),
			clock: () => now,
			onError: (error) => reported.push(String(error)),
		});
		checker.start();
		// the first check, a minute after the start
		await vi.advanceTimersByTimeAsync(90_000);
		await vi.advanceTimersByTimeAsync(6 * 3_600_000);
		checker.stop();
		vi.useRealTimers();
		await new Promise((resolve) => setTimeout(resolve, 20));
		process.off("unhandledRejection", listen);

		expect(unheard).toEqual([]);
		expect(reported).toEqual([
			"NeoError: docker did not finish in time",
			"NeoError: docker did not finish in time",
		]);
	});

	test("one that failed as a whole is made again after some minutes, not only six hours later", async () => {
		vi.useFakeTimers();
		let asked = 0;
		host.docker.containers = async () => {
			if (++asked === 1)
				throw new NeoError("UNAVAILABLE", "docker did not finish in time");
			return [];
		};
		const checker = new ImageUpdates({
			db,
			docker: host.docker,
			registries: new Registries(
				db,
				new SecretStore(db, randomBytes(32), () => now),
				() => now,
			),
			clock: () => now,
		});
		checker.start();
		await vi.advanceTimersByTimeAsync(61_000);
		expect(asked).toBe(1);

		await vi.advanceTimersByTimeAsync(5 * 60_000);
		expect(asked).toBe(2);
		// it worked: nothing more until the next timed one
		await vi.advanceTimersByTimeAsync(3_600_000);
		expect(asked).toBe(2);
		checker.stop();
	});
});
