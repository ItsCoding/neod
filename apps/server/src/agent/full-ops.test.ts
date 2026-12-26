import { describe, expect, test, vi } from "vitest";
import { createFullOps } from "./full-ops.js";
import { createAgentOps } from "./ops.js";

vi.mock("./ops.js", async (original) => ({
	...(await original<typeof import("./ops.js")>()),
	createAgentOps: vi.fn(() => ({})),
}));

/** The box's neo.env, as far as a test sets it. */
const neoEnvFile: Record<string, string> = {};
vi.mock("./box-env.js", async (original) => ({
	...(await original<typeof import("./box-env.js")>()),
	neoEnv: async (key: string) => neoEnvFile[key] ?? null,
}));

describe("what a box's agent is built with", () => {
	test("the units of a machine's backup layer: the job entry, its folder and the old lock folder", async () => {
		await createFullOps("1.0.0");
		const layers = vi.mocked(createAgentOps).mock.calls[0]?.[0].layers;
		expect(layers?.jobsRoot).toBe("/var/lib/neo/jobs");
		expect(layers?.entry.at(-1)).toMatch(/jobs[/\\]entry\.js$/);
		expect(layers?.env).toEqual({
			NEO_HOST: "real",
			NEO_JOBS_DIR: "/var/lib/neo/jobs",
		});
		expect(layers?.oldLocks).toBeDefined();
	});
});

describe("the owner's switch for the limit on Compose, on a second server", () => {
	test("reaches the agent's Docker and its units, which do not see neo.env", async () => {
		neoEnvFile.NEO_COMPOSE_WALL = "off";
		await createFullOps("1.0.0");
		const built = vi.mocked(createAgentOps).mock.calls.at(-1)?.[0];
		expect(built?.stacks?.env?.NEO_COMPOSE_WALL).toBe("off");
		expect(await built?.docker?.wall?.()).toEqual({ on: false, why: "off" });
		delete neoEnvFile.NEO_COMPOSE_WALL;
		await createFullOps("1.0.0");
		expect(
			vi.mocked(createAgentOps).mock.calls.at(-1)?.[0].stacks?.env,
		).not.toHaveProperty("NEO_COMPOSE_WALL");
	});
});

describe("the live values of the Activity app on a second server", () => {
	test("are read with the box's own drivers, and Docker that was left out is not among them", async () => {
		delete neoEnvFile.NEO_DOCKER;
		await createFullOps("1.0.0");
		const built = vi.mocked(createAgentOps).mock.calls.at(-1)?.[0].activity;
		expect(built?.docker).toBeDefined();
		expect(built?.helper).toBeDefined();
		expect(built?.threads()).toBeGreaterThan(0);
		expect(built?.monotonic()).toBeGreaterThan(0);
		neoEnvFile.NEO_DOCKER = "0";
		await createFullOps("1.0.0");
		const without = vi.mocked(createAgentOps).mock.calls.at(-1)?.[0].activity;
		expect(without?.docker).toBeUndefined();
		delete neoEnvFile.NEO_DOCKER;
	});
});
