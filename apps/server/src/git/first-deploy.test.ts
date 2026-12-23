import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CreateStackInput } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	inlineInput,
	opId,
	type StackHarness,
	stackHarness,
	waitFor,
} from "../stacks/test-support.js";
import { DeployKeys } from "./deploy-key.js";
import { createGitPrepare, createGitRestore } from "./prepare.js";
import { GitStacks } from "./service.js";
import type { GitSource } from "./source.js";
import { TestRepo } from "./test-repo.js";

// The first deploy of a new git stack is the first time neod sees its compose file, so nothing in it can have been
// ticked before: what needs the owner waits for them, and the log says so in words. The jobs run apart from the
// server here (as on a real host), with the real git and the mock Docker driver.

const HOSTNET =
	"services:\n  recorder:\n    image: busybox:1.36\n    command: sleep 3600\n    network_mode: host\n";

let h: StackHarness;
let repo: TestRepo;

beforeEach(async () => {
	const roots = () => h.service.roots;
	h = stackHarness({
		runner: { delayMs: 0 },
		jobDeps: {
			git: (row, ctx, target) =>
				createGitPrepare({
					db: h.db,
					secrets: h.secrets,
					roots: roots(),
					clock: () => h.now.value,
					tmpDir: h.dirs.tmp,
					source: {
						exec: repo.exec(),
						pin: { resolve: async () => ["203.0.113.9"], own: [] },
					},
				})(row, ctx, target),
			gitRestore: (row, ctx, commit) =>
				createGitRestore({ roots: roots(), exec: repo.exec() })(
					row,
					ctx,
					commit,
				),
		},
	});
	repo = new TestRepo(join(h.dirs.base, "server"));
	new GitStacks({
		db: h.db,
		stacks: h.service,
		secrets: h.secrets,
		keys: new DeployKeys(
			h.db,
			h.secrets,
			() => h.now.value,
			() => h.dirs.tmp,
		),
		source: {} as GitSource,
		clock: () => h.now.value,
	}).attach();
	await h.jobs.startup();
});
afterEach(async () => {
	await h.close();
});

const logOf = (jobId: string): string[] =>
	readFileSync(join(h.dirs.jobs, jobId, "log"), "utf8")
		.split("\n")
		.filter((line) => line !== "");

async function created(name: string, over: Partial<CreateStackInput> = {}) {
	const { jobId } = await h.service.create(
		inlineInput(name, {
			...over,
			source: {
				kind: "git",
				url: "https://git.example.test/user/app",
				branch: "main",
				composePath: "compose.yaml",
				auth: "none",
				allowLan: false,
			},
			compose: undefined,
			deploy: true,
		}),
	);
	const row = h.service.store.byName(name);
	if (!row || !jobId) throw new Error("not created");
	await h.jobs.ended(jobId);
	await waitFor(
		() => !h.service.busyByName().has(name),
		"the stack to be idle",
	);
	return { row, jobId };
}

describe("ticks sent with the create of a git stack", () => {
	test("allow nothing: its file was not shown to anybody", async () => {
		repo.commit({ "compose.yaml": HOSTNET });
		const { row } = await created("recorder", {
			review: {
				acknowledge: ["network_mode_host"],
				riskKeys: ["network_mode_host|recorder|"],
			},
		});
		expect(h.service.store.revision(row.id, 1)?.result).toBe("needs-approval");
		expect(await h.host.docker.containers({ project: "recorder" })).toEqual([]);
	});
});

const DRIVER_VOLUME =
	"services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    volumes:\n      - data:/data\nvolumes:\n  data:\n    driver: rclone\n";

describe("the log of a deploy that waits for a setting of the whole file", () => {
	test("names the compose file, not a service called (project)", async () => {
		repo.commit({ "compose.yaml": DRIVER_VOLUME });
		const { jobId } = await created("shared");
		const lines = logOf(jobId);
		expect(lines).toContain(
			"  the compose file: Mounts through a volume driver or mount options",
		);
		expect(lines.join("\n")).not.toContain("(project)");
	});
});

describe("the first deploy of a git stack that asks for the host network", () => {
	test("waits for the owner: nothing runs, later steps are not done, and the log is written for a person", async () => {
		repo.commit({ "compose.yaml": HOSTNET });
		const { row, jobId } = await created("recorder");

		expect(h.service.store.revision(row.id, 1)).toMatchObject({
			trigger: "create",
			result: "needs-approval",
			risks: ["network_mode_host"],
		});
		expect(await h.host.docker.containers({ project: "recorder" })).toEqual([]);
		const job = h.jobs.get(jobId);
		expect(job).toMatchObject({
			state: "succeeded",
			result: { result: "needs-approval" },
		});
		expect(job?.steps.map((s) => [s.label, s.state])).toEqual([
			["Prepare source", "done"],
			["Validate", "done"],
			["Write files", "pending"],
			["Pull images", "pending"],
			["Snapshot files", "pending"],
			["Build", "pending"],
			["Start", "pending"],
			["Verify", "pending"],
		]);

		const lines = logOf(jobId);
		expect(lines.slice(-5)).toEqual([
			"neod did not start this stack.",
			"It asks for what you have not allowed yet:",
			"  recorder: Uses the host network",
			"Allow it on the stack's page: “Review and deploy”.",
			"git: nothing has been deployed yet",
		]);
		expect(lines.join("\n")).not.toContain("network_mode_host");

		// approving is as it was: the token of this revision, every risk ticked
		const token = h.service.store.byName("recorder")?.approval?.token ?? "";
		const approved = await h.service.approve({
			name: "recorder",
			opId: opId(),
			acknowledge: ["network_mode_host"],
			token,
		});
		await h.jobs.ended(approved.jobId);
		await waitFor(
			() => h.service.store.revision(row.id, 2)?.result === "succeeded",
			"the approved deploy",
		);
		expect(h.jobs.get(approved.jobId)?.steps.map((s) => s.state)).toEqual(
			Array(8).fill("done"),
		);
	});
});
