import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MockDocker } from "@neo/host";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	type ImageHarness,
	imageHarness,
} from "../docker/image-projects/test-support.js";
import { appArchiveJob } from "../jobs/kinds/app-archive.js";
import type { JobImpl } from "../jobs/service.js";
import { ProxyIpam } from "../stacks/ipam.js";
import {
	type AppOffload,
	createAppOffload,
	startOffloadSweep,
} from "./offload.js";
import { type AppService, createAppService } from "./service.js";
import type { OffloadSettings } from "./settings.js";

// Offload and load back over the mock Docker, a folder as the share and the real tar of this machine, with the harness clock.

const DAY = 24 * 60 * 60 * 1000;

let h: ImageHarness;
let apps: AppService;
let offload: AppOffload;
let share: string;
let base: string;
let settings: OffloadSettings;
let audits: { actor: string; action: string; target: string }[];
let errors: unknown[];

const folder = (name: string) => join(h.dirs.projects, ".images", name);
const archive = (name: string) => join(share, "neo-apps", `${name}.tar.gz`);
const docker = () => h.host.docker as MockDocker;
const devContainers = async (name: string) =>
	(
		await h.host.docker.containers({ project: `${name}-dev`, all: true })
	).filter((c) => c.service === "dev");

beforeEach(async () => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "neo-offload-")));
	share = join(base, "mnt", "nas");
	mkdirSync(share, { recursive: true });
	h = imageHarness({ kinds: [appArchiveJob as JobImpl<unknown>] });
	audits = [];
	errors = [];
	settings = { share: "nas", days: 7 };
	apps = createAppService({
		images: h.images,
		files: h.files,
		stacks: h.service,
		publishing: { addInternal: async () => ({}) as never },
		jobs: h.jobs,
		docker: h.host.docker,
		ipam: new ProxyIpam(h.db, "172.30.0.0/16"),
		clock: () => h.now.value,
		appsRoot: () => null,
		owner: { uid: 1000, gid: 1000 },
		addressOf: (label) => `https://${label}.lab.test`,
		pollMs: 5,
		healthWaitMs: 1000,
	});
	offload = createAppOffload({
		apps,
		images: h.images,
		stacks: h.service,
		jobs: h.jobs,
		activity: apps.activity,
		settings: () => settings,
		shareDir: async (name) => {
			if (name !== "nas") throw new Error(`${name} is not mounted`);
			return share;
		},
		clock: () => h.now.value,
		audit: (entry) => audits.push(entry),
		onError: (error) => errors.push(error),
	});
	apps.attachLoadBack((name) => offload.loadBack(name));
	await apps.create({ name: "hello", template: "fullstack", actor: "t" });
	// something the owner wrote, and a snapshot of it
	writeFileSync(join(folder("hello"), "mine.txt"), "my note\n");
	await apps.snapshot("hello", "my note");
});
afterEach(async () => {
	vi.useRealTimers();
	await h.close();
	rmSync(base, { recursive: true, force: true });
});

describe("offload", () => {
	test("packs and verifies the archive, removes the dev stack with its volumes, prunes to 3 builds and deletes the local copies", async () => {
		const row = h.images.store.byName("hello");
		const repoHome = h.images.repoHomeOf(row?.id as string);
		expect(existsSync(join(repoHome, "files.git"))).toBe(true);
		expect((await devContainers("hello")).length).toBe(1);
		const prune = vi.spyOn(h.images, "prune");

		expect(await offload.offloadNow("hello", "owner")).toEqual({
			share: "nas",
		});

		expect(existsSync(archive("hello"))).toBe(true);
		expect(existsSync(folder("hello"))).toBe(false);
		expect(existsSync(repoHome)).toBe(false);
		expect(h.service.store.byName("hello-dev")).toBeNull();
		expect(await devContainers("hello")).toEqual([]);
		expect(
			(await h.host.docker.volumes()).some((v) =>
				v.name.startsWith("hello-dev_"),
			),
		).toBe(false);
		expect(prune).toHaveBeenCalledWith("hello", 3);
		expect(h.images.store.byName("hello")).toMatchObject({
			appState: "offloaded",
			offloadShare: "nas",
		});
		expect(audits).toContainEqual({
			actor: "owner",
			action: "app.offload",
			target: "hello",
		});
	});

	test("the sweep offloads after 7 idle days and not before; any activity starts the days again", async () => {
		h.now.value += 7 * DAY - 1000;
		expect(await offload.sweep()).toEqual([]);
		expect(h.images.store.byName("hello")?.appState).toBe("local");
		apps.touch("hello");
		h.now.value += 7 * DAY - 1000;
		expect(await offload.sweep()).toEqual([]);
		h.now.value += 2000;
		expect(await offload.sweep()).toEqual(["hello"]);
		expect(h.images.store.byName("hello")?.appState).toBe("offloaded");
		expect(audits.at(-1)).toEqual({
			actor: "neo",
			action: "app.offload",
			target: "hello",
		});
		// an offloaded app is not offloaded again
		expect(await offload.sweep()).toEqual([]);
	});

	test("days 0 and no share mean never", async () => {
		h.now.value += 400 * DAY;
		settings = { share: "nas", days: 0 };
		expect(await offload.sweep()).toEqual([]);
		settings = { share: null, days: 7 };
		expect(await offload.sweep()).toEqual([]);
		await expect(offload.offloadNow("hello", "owner")).rejects.toThrow(
			/No NAS share is set/,
		);
		expect(h.images.store.byName("hello")?.appState).toBe("local");
	});

	test("a plain image project is not an app", async () => {
		await h.images.create("plain");
		await expect(offload.offloadNow("plain", "owner")).rejects.toThrow(
			/plain is not an app/,
		);
	});

	test("a write that fails leaves everything as it was and audits app.offload.failed", async () => {
		// the share's folder for the archive is a file: the job cannot write there
		writeFileSync(join(share, "neo-apps"), "in the way");
		await expect(offload.offloadNow("hello", "owner")).rejects.toThrow();
		expect(existsSync(folder("hello"))).toBe(true);
		expect(readFileSync(join(folder("hello"), "mine.txt"), "utf8")).toBe(
			"my note\n",
		);
		expect(h.service.store.byName("hello-dev")).not.toBeNull();
		expect((await devContainers("hello")).length).toBe(1);
		expect(h.images.store.byName("hello")).toMatchObject({
			appState: "local",
			offloadShare: null,
		});
		expect(audits.map((a) => a.action)).toEqual(["app.offload.failed"]);
	});

	test("a share that is not there fails the same way", async () => {
		settings = { share: "gone", days: 7 };
		await expect(offload.offloadNow("hello", "owner")).rejects.toThrow(
			/gone is not mounted/,
		);
		expect(h.images.store.byName("hello")?.appState).toBe("local");
		expect(audits.at(-1)?.action).toBe("app.offload.failed");
	});

	test("the sweep goes on with the next app when one fails", async () => {
		await apps.create({ name: "second", template: "api", actor: "t" });
		writeFileSync(join(share, "neo-apps"), "in the way");
		h.now.value += 8 * DAY;
		expect(await offload.sweep()).toEqual([]);
		expect(errors.length).toBe(2);
		rmSync(join(share, "neo-apps"));
		expect((await offload.sweep()).sort()).toEqual(["hello", "second"]);
	});

	test("an app whose files are already on the share is left alone", async () => {
		const row = h.images.store.byName("hello");
		h.images.store.update(row?.id as string, {
			folder: join(share, "apps", "hello"),
		});
		await expect(offload.offloadNow("hello", "owner")).rejects.toThrow(
			/already on nas/,
		);
		expect(audits.at(-1)?.action).toBe("app.offload.failed");
	});

	test("a build that is running holds the offload back", async () => {
		const row = h.images.store.byName("hello");
		h.store.insertBuild({
			id: "b1",
			projectId: row?.id as string,
			number: 1,
			state: "running",
			createdAt: h.now.value,
		} as never);
		await expect(offload.offloadNow("hello", "owner")).rejects.toThrow(
			/build of hello is running/,
		);
		expect(existsSync(archive("hello"))).toBe(false);
		expect(h.images.store.byName("hello")?.appState).toBe("local");
	});

	test("an app that is offloaded is not offloaded twice", async () => {
		await offload.offloadNow("hello", "owner");
		await expect(offload.offloadNow("hello", "owner")).rejects.toThrow(
			/already offloaded to nas/,
		);
	});
});

describe("load back", () => {
	test("the app's own network goes with the offload and is made again by the load back (A2-I7)", async () => {
		const networks = async () =>
			(await h.host.docker.networks()).filter(
				(n) => n.name === "neo-app-hello",
			);
		expect((await networks()).length).toBe(1);
		await offload.offloadNow("hello", "owner");
		expect(await networks()).toEqual([]);
		await offload.loadBack("hello");
		const [net] = await networks();
		expect(net?.labels["dev.neo.app.network"]).toBe("hello");
		// the dev container is on it and on no other network
		const [dev] = await devContainers("hello");
		expect(dev?.networks.map((n) => n.name)).toEqual(["neo-app-hello"]);
	});

	test("restores the files and the snapshots, removes the archive and recreates the dev stack", async () => {
		await offload.offloadNow("hello", "owner");
		expect(await offload.loadBack("hello")).toBe(
			"The app was loaded back from nas.",
		);
		expect(readFileSync(join(folder("hello"), "mine.txt"), "utf8")).toBe(
			"my note\n",
		);
		expect(existsSync(join(folder("hello"), "package.json"))).toBe(true);
		expect(existsSync(archive("hello"))).toBe(false);
		expect(h.images.store.byName("hello")).toMatchObject({
			appState: "local",
			offloadShare: null,
			lastActivityAt: h.now.value,
		});
		// the dev stack is deployed again and runs
		expect(h.service.store.byName("hello-dev")?.deployedRev).not.toBeNull();
		const dev = await devContainers("hello");
		expect(dev.map((c) => c.state)).toEqual(["running"]);
		expect(dev[0]?.labels).toMatchObject({ "dev.neo.app": "hello" });
		// the snapshots came back with the files
		const undo = await apps.undo({ name: "hello" });
		expect("snapshots" in undo && undo.snapshots.map((s) => s.label)).toEqual([
			"my note",
			"created from fullstack",
		]);
		expect(audits.at(-1)).toEqual({
			actor: "neo",
			action: "app.loadback",
			target: "hello",
		});
	});

	test("any call that needs the app loads it back first (ensureLocal says so)", async () => {
		await offload.offloadNow("hello", "owner");
		expect(await apps.ensureLocal("hello")).toBe(
			"The app was loaded back from nas.",
		);
		expect(await apps.ensureLocal("hello")).toBeNull();
		expect(existsSync(folder("hello"))).toBe(true);
	});

	test("container_exec on the dev container of an offloaded app loads it back and runs", async () => {
		await offload.offloadNow("hello", "owner");
		const answer = await apps.exec({
			container: "hello-dev-dev-1",
			argv: ["echo", "hi"],
			timeoutSec: 5,
			judgedAsDev: true,
		});
		expect(answer.loadedBack).toBe("The app was loaded back from nas.");
		expect(answer.result.stdout).toBe("hi\n");
		expect(docker().execCalls.length).toBeGreaterThan(0);
	});

	test("a missing archive says so and changes nothing", async () => {
		await offload.offloadNow("hello", "owner");
		rmSync(archive("hello"));
		await expect(offload.loadBack("hello")).rejects.toThrow(
			"The archive of hello is missing on nas.",
		);
		expect(h.images.store.byName("hello")).toMatchObject({
			appState: "offloaded",
			offloadShare: "nas",
		});
		expect(existsSync(folder("hello"))).toBe(false);
	});

	test("a share that is gone says so", async () => {
		await offload.offloadNow("hello", "owner");
		h.images.store.update(h.images.store.byName("hello")?.id as string, {
			offloadShare: "gone",
		});
		await expect(offload.loadBack("hello")).rejects.toThrow(
			/gone is not available/,
		);
	});

	test("a dev stack that does not start keeps the files, says so, and the next call tries the stack again", async () => {
		await offload.offloadNow("hello", "owner");
		const recreate = vi
			.spyOn(apps, "recreateDevStack")
			.mockRejectedValueOnce(new Error("no port"));
		await expect(offload.loadBack("hello")).rejects.toThrow(
			/loaded back from nas\. Its dev stack did not start: no port/,
		);
		expect(recreate).toHaveBeenCalledTimes(1);
		expect(h.images.store.byName("hello")?.appState).toBe("local");
		expect(existsSync(join(folder("hello"), "mine.txt"))).toBe(true);
	});

	test("two loads of one app at once: the second is refused while the first runs", async () => {
		await offload.offloadNow("hello", "owner");
		const first = offload.loadBack("hello");
		await expect(offload.loadBack("hello")).rejects.toThrow(/being moved/);
		await first;
	});
});

describe("the app is fenced while it moves (A2-I3)", () => {
	/** Runs `look` the moment the job of `op` starts, with the app as the offload left it by then. */
	function atJob(op: "pack" | "remove", look: () => Promise<void>) {
		const start = h.jobs.start.bind(h.jobs) as (
			kind: string,
			params: { op?: string },
		) => Promise<{ id: string }>;
		vi.spyOn(h.jobs, "start").mockImplementation((async (
			kind: string,
			params: { op?: string },
		) => {
			if (kind === "app.archive" && params.op === op) await look();
			return start(kind, params);
		}) as never);
	}

	test("every call that uses the app refuses it during the pack", async () => {
		const seen: string[] = [];
		atJob("pack", async () => {
			seen.push(h.images.store.byName("hello")?.appState ?? "");
			await expect(apps.ensureLocal("hello")).rejects.toThrow(
				/being moved to nas/,
			);
			await expect(apps.release({ name: "hello", actor: "t" })).rejects.toThrow(
				/being moved to nas/,
			);
			await expect(apps.undo({ name: "hello" })).rejects.toThrow(
				/being moved to nas/,
			);
			await expect(
				apps.exec({
					container: "hello-dev-dev-1",
					argv: ["true"],
					timeoutSec: 5,
					judgedAsDev: true,
				}),
			).rejects.toThrow(/being moved to nas/);
			// by its id, the proof alone finds the app and the fence still holds
			const id = (await devContainers("hello"))[0]?.id as string;
			await expect(
				apps.exec({
					container: id,
					argv: ["true"],
					timeoutSec: 5,
					judgedAsDev: false,
				}),
			).rejects.toThrow(/being moved to nas/);
			// the dev server was stopped before the files were read
			expect((await devContainers("hello"))[0]?.state).not.toBe("running");
		});
		await offload.offloadNow("hello", "owner");
		expect(seen).toEqual(["offloading"]);
	});

	test("an app touched while it was archived is not removed and is local again", async () => {
		atJob("pack", async () => {
			h.now.value += 1000;
			apps.touch("hello");
		});
		await expect(offload.offloadNow("hello", "owner")).rejects.toThrow(
			/was used while it was being archived/,
		);
		expect(existsSync(join(folder("hello"), "mine.txt"))).toBe(true);
		expect(h.service.store.byName("hello-dev")).not.toBeNull();
		expect(h.images.store.byName("hello")).toMatchObject({
			appState: "local",
			offloadShare: null,
		});
	});

	test("a dev stack that cannot be stopped fails the offload before anything is written", async () => {
		vi.spyOn(h.service, "action").mockRejectedValue(new Error("no docker"));
		await expect(offload.offloadNow("hello", "owner")).rejects.toThrow(
			/no docker/,
		);
		expect(existsSync(archive("hello"))).toBe(false);
		expect(h.images.store.byName("hello")?.appState).toBe("local");
	});

	test("a neod that stopped half way: recover makes the app local, the sweep leaves an offloading app alone, a retry works", async () => {
		const row = h.images.store.byName("hello");
		h.images.store.update(row?.id as string, {
			appState: "offloading",
			offloadShare: "nas",
		});
		h.now.value += 9 * DAY;
		expect(await offload.sweep()).toEqual(["hello"]);
		// the sweep began with recover(): the app was local again, and it was idle, so it went
		expect(h.images.store.byName("hello")?.appState).toBe("offloaded");

		await offload.loadBack("hello");
		h.images.store.update(row?.id as string, { appState: "offloading" });
		expect(await offload.loadBack("hello")).toMatch(/not finished/);
		expect(h.images.store.byName("hello")?.appState).toBe("local");
		h.images.store.update(row?.id as string, { appState: "offloading" });
		expect(offload.recover()).toEqual(["hello"]);
		expect(h.images.store.byName("hello")?.appState).toBe("local");
	});
});

describe("a remove that fails half way (A2-I2)", () => {
	test("the app is offloaded, the archive stays whole, and a load back moves the leftover aside", async () => {
		if (process.getuid?.() === 0) return;
		const images = join(h.dirs.projects, ".images");
		const row = h.images.store.byName("hello");
		const repoHome = h.images.repoHomeOf(row?.id as string);
		// the folder cannot be unlinked from its parent: the remove job fails
		const { chmodSync } = await import("node:fs");
		chmodSync(images, 0o500);
		let done: { share: string };
		try {
			done = await offload.offloadNow("hello", "owner");
		} finally {
			chmodSync(images, 0o755);
		}
		expect(done.share).toBe("nas");
		expect(errors.length).toBe(1);
		expect(h.images.store.byName("hello")).toMatchObject({
			appState: "offloaded",
			offloadShare: "nas",
		});
		expect(existsSync(archive("hello"))).toBe(true);
		expect(audits.map((a) => a.action)).toEqual([
			"app.offload",
			"app.offload.leftover",
		]);
		// nothing the sweep could pack: an offloaded app is not local
		h.now.value += 30 * DAY;
		expect(await offload.sweep()).toEqual([]);
		expect(existsSync(folder("hello"))).toBe(true);
		expect(existsSync(repoHome)).toBe(false);

		const said = await offload.loadBack("hello");
		expect(said).toMatch(/was kept in .*\.neo-leftover-hello-/);
		expect(readFileSync(join(folder("hello"), "mine.txt"), "utf8")).toBe(
			"my note\n",
		);
		expect(h.images.store.byName("hello")?.appState).toBe("local");
	});
});

describe("the daily sweep timer", () => {
	test("runs the sweep 10 minutes after the start and then every day, and stops", async () => {
		vi.useFakeTimers();
		const sweep = vi.fn().mockResolvedValue([]);
		const stop = startOffloadSweep({ sweep });
		await vi.advanceTimersByTimeAsync(10 * 60 * 1000 - 1);
		expect(sweep).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(2);
		expect(sweep).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000 - 10 * 60 * 1000);
		expect(sweep).toHaveBeenCalledTimes(2);
		stop();
		await vi.advanceTimersByTimeAsync(3 * DAY);
		expect(sweep).toHaveBeenCalledTimes(2);
	});
});
