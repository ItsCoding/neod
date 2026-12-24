import { describe, expect, test, vi } from "vitest";
import { createFullOps } from "./full-ops.js";
import { createAgentOps } from "./ops.js";

vi.mock("./ops.js", async (original) => ({
	...(await original<typeof import("./ops.js")>()),
	createAgentOps: vi.fn(() => ({})),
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
