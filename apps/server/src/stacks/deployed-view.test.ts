/** biome-ignore-all lint/suspicious/noTemplateCurlyInString: compose syntax */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { StackRow } from "./store.js";
import {
	inlineInput,
	opId,
	SIMPLE_COMPOSE,
	type StackHarness,
	stackHarness,
	waitFor,
} from "./test-support.js";

// "What gets deployed": the merged text a deploy keeps, and what the server answers from the state folder.

// A crash of the job at one rename: nothing is renamed to this path.
const crash = vi.hoisted(() => ({ at: "" }));
vi.mock("node:fs", async (original) => {
	const fs = await original<typeof import("node:fs")>();
	return {
		...fs,
		renameSync: (from: string, to: string) => {
			if (to === crash.at) throw new Error("crashed at a rename");
			fs.renameSync(from, to);
		},
	};
});

let h: StackHarness;
beforeEach(() => {
	crash.at = "";
	h = stackHarness();
});
afterEach(async () => {
	vi.restoreAllMocks();
	await h.close();
});

async function make(name: string, compose = SIMPLE_COMPOSE): Promise<StackRow> {
	await h.service.create(inlineInput(name, { compose }));
	return h.service.store.byName(name) as StackRow;
}
async function deploy(name: string): Promise<string> {
	const { jobId } = await h.service.deploy({
		name,
		opId: opId(),
		acknowledge: [],
	});
	await h.jobs.ended(jobId);
	await waitFor(
		() => !h.service.busyByName().has(h.jobs.get(jobId)?.target ?? ""),
		"the stack to be idle",
	);
	return jobId;
}
const jobLog = (jobId: string) =>
	readFileSync(join(h.dirs.jobs, jobId, "log"), "utf8");
const layout = (row: StackRow) => h.service.layoutOf(row);
const stubMerged = (impl: () => Promise<string>) =>
	vi.spyOn(h.host.docker.compose, "mergedText").mockImplementation(impl);
const failing = async () => {
	throw new Error("unknown flag: --no-env-resolution");
};
const hooks = (name: string, pre: string) =>
	h.service.updateSettings({
		name,
		patch: { hooks: { pre, post: "" } },
	} as never);

describe("deployedView", () => {
	test("a stack that was never deployed has neither view", async () => {
		await make("fresh");
		expect(h.service.deployedView("fresh")).toEqual({
			override: null,
			merged: null,
			mergeFailed: false,
		});
		expect(() => h.service.deployedView("gone")).toThrow(
			expect.objectContaining({ code: "NOT_FOUND" }),
		);
	});

	test("no secret value is in either view", async () => {
		const row = await make(
			"secretive",
			`services:
  web:
    image: busybox:1.36
    env_file: app.env
    environment:
      - BARE_KEY
      - DB_PASS=\${DB_PASS}
      - API_TOKEN=\${API_TOKEN}
    secrets: [s]
secrets:
  s:
    environment: SECRET_SOURCE
`,
		);
		const { projectDir, deployedNext } = layout(row);
		writeFileSync(
			join(projectDir, "app.env"),
			"ENV_FILE_SECRET=leak-envfile-1111\n",
		);
		writeFileSync(
			join(projectDir, ".env"),
			[
				"DB_PASS=leak-dotenv-2222",
				"BARE_KEY=leak-bare-3333",
				"SECRET_SOURCE=leak-secret-4444",
				"",
			].join("\n"),
		);
		h.service.env.set("secretive", "API_TOKEN", "secret", "leak-stackvar-5555");
		await deploy("secretive");
		expect(h.service.store.revision(row.id, 1)?.result).toBe("succeeded");

		const view = h.service.deployedView("secretive");
		expect(view.merged).toContain("${DB_PASS}");
		expect(view.merged).toContain("neo.stack");
		expect(view.override).toContain("neo.stack");
		expect(view.override).not.toContain("leak-");
		expect(view.merged).not.toContain("leak-");
		expect(existsSync(deployedNext)).toBe(false);
	});

	test("the job's redactor runs over the merged text", async () => {
		await make("redacted");
		h.service.env.set("redacted", "API_TOKEN", "secret", "leak-stackvar-5555");
		stubMerged(async () => "command: leak-stackvar-5555\n");
		await deploy("redacted");
		const { merged } = h.service.deployedView("redacted");
		expect(merged).toContain("[redacted]");
		expect(merged).not.toContain("leak-stackvar-5555");
	});

	test("a Compose that cannot make the text does not stop the deploy", async () => {
		const row = await make("old-compose");
		stubMerged(failing);
		const jobId = await deploy("old-compose");
		expect(h.service.store.revision(row.id, 1)?.result).toBe("succeeded");
		expect(jobLog(jobId)).toContain(
			"The merged view of this deploy could not be made: unknown flag: --no-env-resolution",
		);
		const view = h.service.deployedView("old-compose");
		expect(view.merged).toBeNull();
		expect(view.mergeFailed).toBe(true);
		expect(view.override).not.toBeNull();
	});

	test("a deploy that stops before up keeps the old view, and its next file is never promoted", async () => {
		const row = await make("kept");
		const { deployed, deployedNext } = layout(row);
		const merged = stubMerged(async () => "one: 1\n");
		await deploy("kept");
		expect(h.service.deployedView("kept").merged).toBe("one: 1\n");
		expect(h.service.deployedView("kept").mergeFailed).toBe(false);

		merged.mockImplementation(async () => "two: 2\n");
		await hooks("kept", "exit 1");
		await deploy("kept");
		expect(h.service.store.revision(row.id, 2)?.result).toBe("failed");
		expect(readFileSync(deployed, "utf8")).toBe("one: 1\n");
		expect(existsSync(deployedNext)).toBe(true);

		merged.mockImplementation(failing);
		await hooks("kept", "");
		await deploy("kept");
		expect(h.service.store.revision(row.id, 3)?.result).toBe("succeeded");
		expect(existsSync(deployed)).toBe(false);
		expect(existsSync(deployedNext)).toBe(false);
		expect(h.service.deployedView("kept").merged).toBeNull();
	});

	test("a stack deployed before the merged view has neod's additions only", async () => {
		const row = await make("before");
		await deploy("before");
		rmSync(layout(row).deployed);
		rmSync(layout(row).deployedOverride);
		expect(h.service.deployedView("before")).toEqual({
			override: readFileSync(layout(row).override, "utf8"),
			merged: null,
			mergeFailed: false,
		});
	});

	test("a secret changed after the deploy does not bring its old value into the view", async () => {
		// the value is a label the override holds, as a filled-in NAS bind of the compose file would be
		const row = await make("changed");
		h.service.env.set("changed", "DIR", "secret", "dev.neo.stack");
		await deploy("changed");
		h.service.env.set("changed", "DIR", "secret", "another-value-6666");
		const { override } = h.service.deployedView("changed");
		expect(override).toContain("[redacted]");
		expect(override).not.toContain("dev.neo.stack");
		// what Compose runs is not touched
		expect(readFileSync(layout(row).override, "utf8")).toContain(
			"dev.neo.stack",
		);
	});

	test("without the redacted copy the override is shown with today's secret values taken out", async () => {
		const row = await make("earlier");
		h.service.env.set("earlier", "DIR", "secret", "leak-stackvar-5555");
		await deploy("earlier");
		rmSync(layout(row).deployedOverride);
		writeFileSync(
			layout(row).override,
			"source: /mnt/neo/nas/leak-stackvar-5555\n",
		);
		expect(h.service.deployedView("earlier").override).toBe(
			"source: /mnt/neo/nas/[redacted]\n",
		);
	});

	test.each(["deployed", "frozenEnv", "frozen", "override"] as const)(
		"a crash at the rename to %s keeps no old merged text: the views are replaced first",
		async (at) => {
			const row = await make("crashed");
			const merged = stubMerged(async () => "one: 1\n");
			await deploy("crashed");
			merged.mockImplementation(async () => "two: 2\n");
			crash.at = layout(row)[at];
			await deploy("crashed");
			expect(h.service.store.revision(row.id, 2)?.result).toBe("failed");
			expect([null, "two: 2\n"]).toContain(
				h.service.deployedView("crashed").merged,
			);
		},
	);

	test("frozen.json is not part of the answer", async () => {
		const row = await make("frozen");
		await deploy("frozen");
		writeFileSync(layout(row).frozen, '{"services":{"leak-frozen":{}}}');
		expect(JSON.stringify(h.service.deployedView("frozen"))).not.toContain(
			"leak-frozen",
		);
	});
});
