import type { ComposeProject } from "@neo/host";
import type { JobView } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { fixtureProbe } from "./fixtures.js";
import { jobCtx } from "./test-support.js";
import { verdictOf } from "./tv-profile.js";
import { createMedia, pinned } from "./wiring.js";

const DIGEST = `sha256:${"a".repeat(64)}`;
const MODEL = {
	services: {
		jellyfin: {
			image: "jellyfin/jellyfin:latest",
			user: "1000:1000",
			devices: ["/dev/dri/renderD128:/dev/dri/renderD128"],
			group_add: ["992"],
			volumes: [
				{
					type: "bind",
					source: "/srv/stacks/jellyfin/config",
					target: "/config",
				},
				{
					type: "bind",
					source: "/mnt/neo/movies",
					target: "/media",
					read_only: true,
				},
			],
		},
	},
};

describe("pinned", () => {
	test.each([
		["jellyfin/jellyfin:latest", "jellyfin/jellyfin"],
		["jellyfin/jellyfin", "jellyfin/jellyfin"],
		["jellyfin/jellyfin@sha256:old", "jellyfin/jellyfin"],
		["registry:5000/a/b:1.2", "registry:5000/a/b"],
		["lscr.io/linuxserver/jellyfin:10.9", "lscr.io/linuxserver/jellyfin"],
	])("%s", (image, repo) => {
		expect(pinned(image, DIGEST)).toBe(`${repo}@${DIGEST}`);
	});
});

const dbs: Array<() => void> = [];
afterEach(() => {
	vi.useRealTimers();
	for (const c of dbs.splice(0)) c();
});

function rig(
	images: { service: string; image: string; digest: string | null }[] = [
		{ service: "jellyfin", image: "jellyfin/jellyfin:latest", digest: DIGEST },
	],
	nas?: { list(): Promise<never[]> },
) {
	const db = openDb(":memory:");
	runMigrations(db);
	dbs.push(() => db.$client.close());
	let now = 1_000;
	const registered: string[] = [];
	const listeners: ((view: JobView, params: unknown) => void)[] = [];
	const started: { kind: string; params: unknown }[] = [];
	const configCalls: ComposeProject[] = [];
	const projectCalls: string[] = [];
	const removed: string[] = [];
	/** Set: the removal of leftover containers ends only when this does. */
	const slowRemoval: { until?: Promise<void> } = {};
	/** How many removals fail, and the jobs the database holds. */
	const dockerDown = { removals: 0 };
	const jobs: { id: string; kind: string; state: string }[] = [];
	const jobImpls = new Map<string, { run(ctx: unknown): Promise<unknown> }>();
	const failStart = { value: "" };
	const errors: unknown[][] = [];
	const media = createMedia({
		db,
		host: {
			docker: {
				compose: {
					config: async (p: ComposeProject) => {
						configCalls.push(p);
						return { model: MODEL, warnings: [] };
					},
					images: async () => images,
				},
				removeLabelled: async (l: string, jobId?: string) => {
					if (dockerDown.removals > 0) {
						dockerDown.removals--;
						throw new Error("docker did not finish in time");
					}
					removed.push(jobId === undefined ? l : `${l} ${jobId}`);
					await slowRemoval.until;
					return 0;
				},
			},
		} as never,
		jobs: {
			register: (impl: {
				kind: string;
				run(ctx: unknown): Promise<unknown>;
			}) => {
				registered.push(impl.kind);
				jobImpls.set(impl.kind, impl);
			},
			start: async (kind: string, params: unknown) => {
				started.push({ kind, params });
				if (failStart.value) throw new Error(failStart.value);
				return { id: "abcdefghijkl" };
			},
			list: () => jobs,
			cancel: async () => {},
			get: (id: string) =>
				id === "conv00000001" ? { kind: "media.tv-version" } : null,
			onSettled: (l: (view: JobView, params: unknown) => void) => {
				listeners.push(l);
				return () => listeners.splice(listeners.indexOf(l), 1);
			},
		} as never,
		stacks: {
			project: async (name: string) => {
				projectCalls.push(name);
				if (name !== "jellyfin") throw new Error("no such stack");
				return {
					name,
					directory: "/srv/stacks/jellyfin",
					files: [],
					envFiles: [],
				};
			},
		},
		nas: nas as never,
		clock: () => now,
		onError: (...said: unknown[]) => errors.push(said),
	});
	return {
		media,
		registered,
		listeners,
		started,
		configCalls,
		projectCalls,
		removed,
		slowRemoval,
		dockerDown,
		jobs,
		jobImpls,
		failStart,
		errors,
		tick: (ms: number) => {
			now += ms;
		},
	};
}

describe("createMedia", () => {
	test("registers the three jobs", () => {
		expect(rig().registered.sort()).toEqual([
			"media.scan",
			"media.tidy",
			"media.tv-version",
		]);
	});

	test("the service reads the stack's compose model and pins the image by the digest of its container", async () => {
		const t = rig();
		expect(await t.media.service.supported("jellyfin")).toEqual({
			supported: true,
		});
		expect(t.configCalls[0]?.name).toBe("jellyfin");
	});

	test("a stack that does not exist is not Jellyfin; the model is reused for a few seconds", async () => {
		const t = rig();
		expect(await t.media.service.supported("web")).toMatchObject({
			supported: false,
		});
		await t.media.service.supported("jellyfin");
		await t.media.service.supported("jellyfin");
		expect(t.configCalls).toHaveLength(1);
		t.tick(11_000);
		await t.media.service.supported("jellyfin");
		expect(t.configCalls).toHaveLength(2);
	});

	test("without a digest the image is used as the compose file names it", async () => {
		const t = rig([
			{ service: "jellyfin", image: "jellyfin/jellyfin:latest", digest: null },
		]);
		expect(await t.media.service.supported("jellyfin")).toEqual({
			supported: true,
		});
	});

	test("a finished conversion job starts the next one when rows are still queued", async () => {
		const t = rig();
		const probe = fixtureProbe("audio-truehd");
		const row = t.media.store.upsert({
			stack: "jellyfin",
			bindHost: "/mnt/neo/movies",
			relPath: "A/A.mkv",
			size: 1,
			mtimeMs: 1,
			probe,
			verdict: verdictOf(probe),
			status: "needs",
		});
		const view = (state: JobView["state"]) =>
			({ kind: "media.tv-version", state }) as JobView;
		const listener = t.listeners[0];
		listener?.(view("succeeded"), { stack: "jellyfin" });
		expect(t.started).toEqual([]);
		t.media.store.queue([row.id]);
		listener?.({ kind: "media.scan", state: "succeeded" } as JobView, {
			stack: "jellyfin",
		});
		expect(t.started).toEqual([]);
		listener?.(view("succeeded"), { stack: "jellyfin" });
		expect(t.started).toEqual([
			{ kind: "media.tv-version", params: { stack: "jellyfin" } },
		]);
	});

	describe("rows never stay queued for a job that is gone (I5)", () => {
		function queued(t: ReturnType<typeof rig>) {
			const probe = fixtureProbe("audio-truehd");
			const mk = (name: string) =>
				t.media.store.upsert({
					stack: "jellyfin",
					bindHost: "/mnt/neo/movies",
					relPath: `${name}/${name}.mkv`,
					size: 1,
					mtimeMs: 1,
					probe,
					verdict: verdictOf(probe),
					status: "needs",
				});
			const a = mk("A");
			const b = mk("B");
			t.media.store.queue([a.id, b.id]);
			t.media.store.update(a.id, { status: "converting", progress: 0.4 });
			return { a, b };
		}
		const settle = (
			t: ReturnType<typeof rig>,
			state: JobView["state"],
			extra: Partial<JobView> = {},
		) =>
			t.listeners[0]?.(
				{ kind: "media.tv-version", state, ...extra } as JobView,
				{ stack: "jellyfin" },
			);

		test("a failed job (no start possible) resets queued and converting rows with its message, and does not restart", () => {
			const t = rig();
			const { a, b } = queued(t);
			settle(t, "failed", { message: "jellyfin has no Jellyfin service" });
			for (const id of [a.id, b.id])
				expect(t.media.store.get(id)).toMatchObject({
					status: "needs",
					progress: null,
					queuedAt: null,
					statusDetail:
						"The conversion could not run: jellyfin has no Jellyfin service",
				});
			expect(t.started).toEqual([]);
		});

		test("a cancelled job leaves nothing queued either", () => {
			const t = rig();
			const { a, b } = queued(t);
			settle(t, "cancelled");
			expect(t.media.store.get(a.id)?.status).toBe("needs");
			expect(t.media.store.get(b.id)?.status).toBe("needs");
			expect(t.started).toEqual([]);
		});

		test("rows of another stack and rows that failed or are done are not touched", () => {
			const t = rig();
			const { a } = queued(t);
			const probe = fixtureProbe("audio-truehd");
			const other = t.media.store.upsert({
				stack: "other",
				bindHost: "/mnt/neo/x",
				relPath: "Z/Z.mkv",
				size: 1,
				mtimeMs: 1,
				probe,
				verdict: verdictOf(probe),
				status: "needs",
			});
			t.media.store.queue([other.id]);
			t.media.store.update(a.id, { status: "failed", statusDetail: "x" });
			settle(t, "failed", { message: "boom" });
			expect(t.media.store.get(other.id)?.status).toBe("queued");
			expect(t.media.store.get(a.id)).toMatchObject({
				status: "failed",
				statusDetail: "x",
			});
		});

		test("a restart that cannot start puts the rows back with the reason instead of leaving them queued", async () => {
			const t = rig();
			const { b } = queued(t);
			t.failStart.value = "too many jobs";
			settle(t, "succeeded", { result: { done: 1, failed: 0, skipped: 0 } });
			await new Promise((r) => setTimeout(r, 0));
			expect(t.started).toHaveLength(1);
			expect(t.media.store.get(b.id)).toMatchObject({
				status: "needs",
				statusDetail: "The conversion could not start: too many jobs",
			});
		});

		test("a job that succeeded without taking a single row is not restarted (it would only repeat)", () => {
			const t = rig();
			const { b } = queued(t);
			settle(t, "succeeded", { result: { done: 0, failed: 0, skipped: 0 } });
			expect(t.started).toEqual([]);
			expect(t.media.store.get(b.id)?.status).toBe("needs");
		});
	});

	test("start() does not wait for the NAS: the .part sweep asks the share state in the background (I6)", async () => {
		let asked = 0;
		// the root helper never answers, as a NAS that hangs would make everything touching it
		const t = rig(undefined, {
			list: () => {
				asked += 1;
				return new Promise<never[]>(() => {});
			},
		});
		const probe = fixtureProbe("audio-truehd");
		const row = t.media.store.upsert({
			stack: "jellyfin",
			bindHost: "/mnt/neo/movies",
			relPath: "A/A.mkv",
			size: 1,
			mtimeMs: 1,
			probe,
			verdict: verdictOf(probe),
			status: "failed",
		});
		t.media.store.update(row.id, { partJob: "conv00000001" });
		await t.media.start();
		await new Promise((r) => setTimeout(r, 10));
		expect(asked).toBe(1);
		expect(t.media.store.get(row.id)?.partJob).toBe("conv00000001");
		t.media.stop();
	});

	test("start() resets rows a stopped neod left and removes leftover containers; stop() unsubscribes", async () => {
		const t = rig();
		const probe = fixtureProbe("audio-truehd");
		const row = t.media.store.upsert({
			stack: "jellyfin",
			bindHost: "/m",
			relPath: "A/A.mkv",
			size: 1,
			mtimeMs: 1,
			probe,
			verdict: verdictOf(probe),
			status: "needs",
		});
		t.media.store.queue([row.id]);
		await t.media.start();
		expect(t.media.store.get(row.id)?.status).toBe("needs");
		expect(t.removed).toEqual(["dev.neo.media=1"]);
		t.media.stop();
		expect(t.listeners).toHaveLength(0);
	});
});

describe("the leftover containers of a stopped neod that could not be removed", () => {
	const left = (t: ReturnType<typeof rig>) =>
		t.jobs.push(
			{ id: "left00000001", kind: "media.tv-version", state: "interrupted" },
			{ id: "left00000002", kind: "media.scan", state: "interrupted" },
			// a job that runs now: its container stays
			{ id: "runs00000001", kind: "media.tv-version", state: "running" },
			{ id: "other0000001", kind: "image.pull", state: "interrupted" },
		);

	test("are removed again later, those of the jobs a restart interrupted only", async () => {
		vi.useFakeTimers();
		const t = rig();
		left(t);
		t.dockerDown.removals = 1;
		await t.media.start();
		expect(t.removed).toEqual([]);
		expect(t.errors).toHaveLength(1);

		await vi.advanceTimersByTimeAsync(60_000);

		expect(t.removed).toEqual([
			"dev.neo.media=1 left00000001",
			"dev.neo.media=1 left00000002",
		]);
		t.media.stop();
	});

	test("are not asked about again after stop()", async () => {
		vi.useFakeTimers();
		const t = rig();
		left(t);
		t.dockerDown.removals = 1;
		await t.media.start();
		t.media.stop();
		await vi.advanceTimersByTimeAsync(3_600_000);
		expect(t.removed).toEqual([]);
	});
});

describe("media work while the leftover containers of a stopped neod are still being removed", () => {
	// the removal asks for every media container by label: run beside other media work it would take that one's too
	const held = () => {
		const t = rig();
		let release = () => {};
		t.slowRemoval.until = new Promise<void>((resolve) => {
			release = resolve;
		});
		return { t, release: () => release(), starting: t.media.start() };
	};

	test.each(["media.tv-version", "media.scan", "media.tidy"])(
		"%s starts its work only after them",
		async (kind) => {
			const { t, release, starting } = held();
			const run = t.jobImpls
				.get(kind)
				?.run(jobCtx({ stack: "jellyfin", items: [] }).ctx);
			// how the work ends is not the point: the rig has no media folder
			const over = Promise.allSettled([run]);
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect(t.configCalls).toHaveLength(0);
			release();
			await Promise.all([starting, over]);
			expect(t.configCalls).toHaveLength(1);
			t.media.stop();
		},
	);

	test("removing a TV version waits for them too", async () => {
		const { t, release, starting } = held();
		const over = Promise.allSettled([
			t.media.service.deleteVersion("jellyfin", "nothing"),
		]);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(t.configCalls).toHaveLength(0);
		release();
		await Promise.all([starting, over]);
		expect(t.configCalls).toHaveLength(1);
		t.media.stop();
	});

	test("a removal that fails is said, and the start goes on", async () => {
		const t = rig();
		t.slowRemoval.until = Promise.reject(new Error("docker did not finish"));
		await t.media.start();
		expect(t.errors.map(String)).toEqual([
			"the leftover TV-version containers were not removed,Error: docker did not finish",
		]);
		t.media.stop();
	});
});
