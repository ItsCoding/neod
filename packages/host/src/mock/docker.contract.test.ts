import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
	type DockerContractFixture,
	runDockerContract,
} from "../contract/docker.contract.js";
import type { ComposeProject } from "../ports.js";
import { createMockDocker } from "./docker.js";
import { MOCK_BUSYBOX } from "./docker-seed.js";

async function mockFixture(
	options: Parameters<typeof createMockDocker>[0] = {},
): Promise<DockerContractFixture> {
	const driver = createMockDocker(options);
	const dirs: string[] = [];
	return {
		driver,
		busybox: MOCK_BUSYBOX,
		async scratchDir(name, files): Promise<ComposeProject> {
			const directory = mkdtempSync(join(tmpdir(), "neo-t-docker-"));
			dirs.push(directory);
			for (const [file, text] of Object.entries(files)) {
				mkdirSync(join(directory, file, ".."), { recursive: true });
				writeFileSync(join(directory, file), text);
			}
			return {
				name,
				directory,
				files: Object.keys(files)
					.filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"))
					.map((f) => join(directory, f)),
				envFiles: [],
			};
		},
		registry: {
			ref: (tag) => `localhost:5000/neo-test/web:${tag}`,
			async push(tag) {
				driver.addRegistryImage(`localhost:5000/neo-test/web:${tag}`);
			},
		},
		async cleanup() {
			driver.reset();
			for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
		},
	};
}

runDockerContract("mock", () => mockFixture(), [
	"core",
	"compose",
	"images",
	"build",
	"volumes",
	"networks",
	"logs",
	"exec",
]);

test("the seed is the click dummy", async () => {
	const driver = createMockDocker();
	const all = await driver.containers({ all: true });
	const byProject = new Map<string, number>();
	for (const c of all)
		byProject.set(c.project ?? "", (byProject.get(c.project ?? "") ?? 0) + 1);
	expect(Object.fromEntries(byProject)).toEqual({
		jellyfin: 2,
		nextcloud: 4,
		vaultwarden: 2,
		immich: 6,
		tracker: 3,
	});
	expect((await driver.images()).length).toBe(23);
	expect((await driver.volumes()).length).toBe(11);
	const networks = await driver.networks();
	expect(
		networks
			.filter((n) => !["bridge", "host", "none"].includes(n.name))
			.map((n) => n.name),
	).toEqual([
		"jellyfin_default",
		"nextcloud_default",
		"vaultwarden_default",
		"immich_default",
		"tracker_default",
		"neo-proxy",
	]);
	const proxy = networks.find((n) => n.name === "neo-proxy");
	expect(proxy).toMatchObject({ internal: true });
	expect(proxy?.subnets[0]).toEqual({
		subnet: "172.30.0.0/16",
		gateway: "172.30.0.1",
	});
	const trackerApp = all.find((c) => c.name === "tracker-app-1");
	expect(trackerApp).toMatchObject({ state: "restarting", restartCount: 7 });
	expect(all.find((c) => c.name === "tracker-db-1")).toMatchObject({
		state: "exited",
		exitCode: 1,
	});
	// The running list leaves the exited container out.
	expect(
		(await driver.containers()).some((c) => c.name === "tracker-db-1"),
	).toBe(false);
});

test("the dummy's tracker log is the log of tracker-app-1", async () => {
	const driver = createMockDocker();
	const tracker = (
		await driver.containers({ project: "tracker", all: true })
	).find((c) => c.service === "app");
	const lines: string[] = [];
	const handle = driver.logs(
		[tracker?.id ?? ""],
		{ tail: 100, follow: false },
		(l) => lines.push(l.text),
	);
	await handle.done;
	expect(lines).toContain("ERROR ECONNREFUSED db:5432");
	expect(lines.length).toBe(9);
});

test("stats cover the running containers only", async () => {
	const driver = createMockDocker();
	const stats = await driver.stats();
	const all = await driver.containers({ all: true });
	const running = all.filter(
		(c) => c.state === "running" && c.project !== "tracker",
	);
	expect(stats.length).toBeGreaterThanOrEqual(running.length);
	expect(
		stats.find((s) => s.id === all.find((c) => c.name === "tracker-db-1")?.id),
	).toBeUndefined();
});

test("a bind below a NAS path that is down makes up fail like Docker", async () => {
	const fx = await mockFixture();
	const project = await fx.scratchDir("neo-t-nasdown", {
		"compose.yaml": `services:
  web:
    image: ${MOCK_BUSYBOX}
    volumes:
      - /mnt/neo/nas/media:/media:ro
`,
	});
	const mock = fx.driver as ReturnType<typeof createMockDocker>;
	mock.setNasDown("/mnt/neo/nas", true);
	await expect(
		mock.compose.up(project, {
			pull: "never",
			build: false,
			wait: false,
			waitTimeoutS: 5,
			onLine: () => {},
		}),
	).rejects.toMatchObject({
		code: "CONFLICT",
		message: expect.stringContaining("bind source path does not exist"),
	});
	mock.setNasDown("/mnt/neo/nas", false);
	await mock.compose.up(project, {
		pull: "never",
		build: false,
		wait: false,
		waitTimeoutS: 5,
		onLine: () => {},
	});
	expect((await mock.compose.ps(project)).length).toBe(1);
	await fx.cleanup();
});

test("events are emitted for every change and transitions can be delayed", async () => {
	const fx = await mockFixture({ transitionMs: 30 });
	const events: string[] = [];
	fx.driver.watch((e) => {
		if (e.type === "container") events.push(e.action);
	});
	const project = await fx.scratchDir("neo-t-events", {
		"compose.yaml": `services:\n  web:\n    image: ${MOCK_BUSYBOX}\n`,
	});
	await fx.driver.compose.up(project, {
		pull: "never",
		build: false,
		wait: false,
		waitTimeoutS: 5,
		onLine: () => {},
	});
	expect((await fx.driver.compose.ps(project))[0]?.state).toBe("created");
	await new Promise((done) => setTimeout(done, 80));
	expect((await fx.driver.compose.ps(project))[0]?.state).toBe("running");
	expect(events).toEqual(["create", "start"]);
	await fx.cleanup();
});

test("runOnce records the call and succeeds", async () => {
	const driver = createMockDocker();
	const result = await driver.runOnce({
		image: MOCK_BUSYBOX,
		args: ["true"],
		mounts: [],
		network: "none",
		labels: { "neo.test": "1" },
		onLine: () => {},
	});
	expect(result.code).toBe(0);
	expect(driver.runOnceCalls).toHaveLength(1);
	driver.reset();
	expect(driver.runOnceCalls).toHaveLength(0);
});

test("runOnce records devices, groups and CPU weight and validates them", async () => {
	const driver = createMockDocker();
	const base = {
		image: MOCK_BUSYBOX,
		args: ["true"],
		mounts: [],
		network: "none" as const,
		labels: {},
		onLine: () => {},
	};
	await driver.runOnce({
		...base,
		devices: ["/dev/dri/renderD128"],
		groupAdd: ["992"],
		cpuShares: 256,
	});
	expect(driver.runOnceCalls[0]).toMatchObject({
		devices: ["/dev/dri/renderD128"],
		groupAdd: ["992"],
		cpuShares: 256,
	});
	await expect(
		driver.runOnce({ ...base, groupAdd: ["video"] }),
	).rejects.toMatchObject({ code: "INVALID" });
	expect(driver.runOnceCalls).toHaveLength(1);
	expect(await driver.removeLabelled("dev.neo.media=1")).toBe(0);
});

test("a local image is used from the store and never pulled: pull skips pull_policy never and named services", async () => {
	const fx = await mockFixture();
	try {
		const ctx = await fx.scratchDir("neo-t-ctx", {
			Dockerfile: "FROM debian:13-slim\n",
		});
		await fx.driver.buildImage(
			{
				context: ctx.directory,
				dockerfile: "Dockerfile",
				tags: ["local/neo-t-img:latest"],
				buildArgs: {},
			},
			{},
		);
		const project = await fx.scratchDir("neo-t-localpull", {
			"compose.yaml": `services:
  app:
    image: local/neo-t-img:latest
  web:
    image: ${MOCK_BUSYBOX}
`,
		});
		// without a policy the pull step would ask Docker Hub for `local/...`, as Docker does
		await expect(
			fx.driver.compose.pull(project, { onLine: () => {} }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		// the named services are the only ones pulled
		const lines: string[] = [];
		await fx.driver.compose.pull(project, {
			services: ["web"],
			onLine: (l) => lines.push(l),
		});
		expect(lines.join("\n")).toContain(MOCK_BUSYBOX);
		expect(lines.join("\n")).not.toContain("local/");
		// and a service with `pull_policy: never` is skipped
		const never = await fx.scratchDir("neo-t-localnever", {
			"compose.yaml": `services:
  app:
    image: local/neo-t-img:latest
    pull_policy: never
`,
		});
		const skipped: string[] = [];
		await fx.driver.compose.pull(never, { onLine: (l) => skipped.push(l) });
		expect(skipped.join("\n")).toContain("Skipped");
	} finally {
		await fx.cleanup();
	}
});

test("compose merge: later ports are appended, !override replaces", async () => {
	const fx = await mockFixture();
	const dir = await fx.scratchDir("neo-t-merge", {
		"a.yaml": `services:
  web:
    image: ${MOCK_BUSYBOX}
    ports: ["8080:80"]
    environment: ["A=1"]
    volumes: ["data:/d"]
volumes:
  data:
`,
		"b.yaml": `services:
  web:
    ports: ["9090:90"]
    environment:
      B: 2
    volumes: !override
      - other:/o
volumes:
  other:
`,
	});
	const { model } = await fx.driver.compose.config(
		{ ...dir, files: [`${dir.directory}/a.yaml`, `${dir.directory}/b.yaml`] },
		{ interpolate: true },
	);
	const web = model.services.web as Record<string, unknown>;
	expect((web.ports as { target: number }[]).map((p) => p.target)).toEqual([
		80, 90,
	]);
	expect(web.environment).toEqual({ A: "1", B: "2" });
	expect(web.volumes).toEqual([
		{ type: "volume", target: "/o", source: "other", volume: {} },
	]);
	await fx.cleanup();
});

test("the mock resolves an image pinned by digest to the local image", async () => {
	const fx = await mockFixture();
	try {
		const image = (await fx.driver.images()).find((i) =>
			i.repoTags.includes(fx.busybox),
		);
		const pinned = image?.repoDigests[0] ?? "";
		expect(pinned).toContain("@sha256:");
		const project = await fx.scratchDir("neo-t-pin", {
			"compose.yaml": `services:\n  web:\n    image: ${pinned}\n`,
		});
		await fx.driver.compose.up(project, {
			pull: "never",
			build: false,
			wait: false,
			waitTimeoutS: 5,
			onLine() {},
		});
		const [row] = await fx.driver.compose.images(project);
		expect(row?.digest).toBe(pinned.split("@")[1]);
	} finally {
		await fx.cleanup();
	}
});
