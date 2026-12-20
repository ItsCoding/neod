import { DEFAULT_AUTO_UPDATE, resolveSettings } from "@neo/shared";
import { describe, expect, test } from "vitest";
import {
	createImageProjectPipeline,
	type ImageProjectPipelineDeps,
} from "./image-project-pipeline.js";
import type { PipelineResult, RunRecorder } from "./service.js";
import type { ItemRow } from "./store.js";

interface Opts {
	project?: { name: string; baseRef: string | null } | null;
	baseUpdate?: boolean;
	checkError?: string;
	pullState?: "succeeded" | "failed" | "cancelled" | "timeout";
	/** The states the build shows on each poll; the last one stays. */
	buildStates?: ("queued" | "running" | "succeeded" | "failed" | "cancelled")[];
	buildError?: string | null;
	buildThrows?: Error;
	abortOnPoll?: boolean;
}

function rig(o: Opts = {}) {
	const calls: string[] = [];
	const steps: string[] = [];
	const abort = new AbortController();
	let polls = 0;
	const rec: RunRecorder = {
		async step(name, fn) {
			steps.push(name);
			return fn({ detail: () => {}, job: () => {} });
		},
		skip: (name) => steps.push(`skip ${name}`),
		leave: (name) => steps.push(`leave ${name}`),
		log: () => {},
		held: () => {},
		safety: () => {},
	};
	const deps: ImageProjectPipelineDeps = {
		find: async () =>
			o.project === undefined
				? { name: "tools", baseRef: "debian:13" }
				: o.project,
		images: {
			check: async (ref) => {
				calls.push(`check ${ref}`);
				return {
					available: o.baseUpdate ?? true,
					remoteDigest: "sha256:aaa",
					error: o.checkError ?? null,
				};
			},
			pull: async (ref) => {
				calls.push(`pull ${ref}`);
				return { jobId: "jpull0000001" };
			},
		},
		wait: async () => o.pullState ?? "succeeded",
		build: async (name) => {
			calls.push(`build ${name}`);
			if (o.buildThrows) throw o.buildThrows;
			return { id: "b1", number: 7 };
		},
		buildState: async () => {
			polls += 1;
			if (o.abortOnPoll) abort.abort();
			const states = o.buildStates ?? ["succeeded"];
			const state = states[Math.min(polls - 1, states.length - 1)] ?? "failed";
			return { state, error: o.buildError ?? null, number: 7 };
		},
		sleep: async () => {},
	};
	const pipeline = createImageProjectPipeline(deps);
	const item = {
		id: "item1",
		kind: "image-project",
		ref: "p1",
		name: "tools",
	} as ItemRow;
	const settings = resolveSettings(
		"image-project",
		DEFAULT_AUTO_UPDATE,
		{ mode: "auto" },
		{ autoSupported: true },
	);
	return {
		calls,
		steps,
		settings,
		run: (): Promise<PipelineResult> =>
			pipeline({
				item,
				settings,
				runId: "run00000-0000-4000-8000-000000000001",
				rec,
				signal: abort.signal,
			}),
	};
}

describe("image project pipeline", () => {
	test("an image project has no backup in its settings", () => {
		expect(rig().settings.backup.enabled).toBe(false);
	});

	test("no base image update gives nothing, with no build", async () => {
		const r = rig({ baseUpdate: false });
		const out = await r.run();
		expect(out.outcome).toBe("nothing");
		expect(r.calls).toEqual(["check debian:13"]);
	});

	test("a project without a base image gives nothing", async () => {
		const r = rig({ project: { name: "tools", baseRef: null } });
		expect((await r.run()).outcome).toBe("nothing");
		expect(r.calls).toEqual([]);
	});

	test("a project that is gone fails", async () => {
		const r = rig({ project: null });
		expect(await r.run()).toMatchObject({ outcome: "failed", level: "warn" });
	});

	test("an update pulls the base, builds, and names the build number", async () => {
		const r = rig({ buildStates: ["queued", "running", "succeeded"] });
		const out = await r.run();
		expect(out.outcome).toBe("updated");
		expect(out.summary).toContain("#7");
		// the build does not pull by itself, so the new base is pulled first
		expect(r.calls).toEqual([
			"check debian:13",
			"pull debian:13",
			"build tools",
		]);
		expect(r.steps).toEqual(["Check", "Pull the base image", "Rebuild"]);
	});

	test("a local base image is built by neod and not pulled", async () => {
		const r = rig({ project: { name: "tools", baseRef: "local/base:latest" } });
		expect((await r.run()).outcome).toBe("updated");
		expect(r.calls).toEqual(["check local/base:latest", "build tools"]);
	});

	test("a failed pull fails the run and starts no build", async () => {
		const r = rig({ pullState: "failed" });
		expect(await r.run()).toMatchObject({ outcome: "failed", level: "warn" });
		expect(r.calls).not.toContain("build tools");
	});

	test("a failed build fails the run with its error", async () => {
		const r = rig({
			buildStates: ["running", "failed"],
			buildError: "no space",
		});
		const out = await r.run();
		expect(out).toMatchObject({ outcome: "failed", level: "warn" });
		expect(out.summary).toContain("no space");
	});

	test("a build that cannot be queued fails the run", async () => {
		const r = rig({ buildThrows: new Error("The Dockerfile is missing") });
		const out = await r.run();
		expect(out).toMatchObject({ outcome: "failed", level: "warn" });
		expect(out.summary).toContain("Dockerfile is missing");
	});

	test("a cancelled build fails the run as Cancelled", async () => {
		const r = rig({ buildStates: ["running", "cancelled"] });
		expect(await r.run()).toMatchObject({
			outcome: "failed",
			summary: "Cancelled",
		});
	});

	test("a run cancelled while the build runs fails as Cancelled", async () => {
		const r = rig({ buildStates: ["running"], abortOnPoll: true });
		expect(await r.run()).toMatchObject({
			outcome: "failed",
			summary: "Cancelled",
		});
	});
});
