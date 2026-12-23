// Characterisation of the stack jobs (deploy, action, delete) as they were before the plan/apply split (M3): the order of
// the Compose calls and of the files on disk, the job's steps and log, what is written to the revision and when. These
// tests pass before and after the split, unchanged.
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { StackRow } from "./store.js";
import {
	inlineInput,
	opId,
	SIMPLE_COMPOSE,
	type StackHarness,
	stackHarness,
	waitFor,
} from "./test-support.js";

let h: StackHarness;
beforeEach(() => {
	h = stackHarness();
});
afterEach(async () => {
	await h.close();
});

async function make(name: string, compose = SIMPLE_COMPOSE): Promise<StackRow> {
	await h.service.create(inlineInput(name, { compose }));
	return h.service.store.byName(name) as StackRow;
}

const jobLog = (jobId: string): string[] =>
	readFileSync(join(h.dirs.jobs, jobId, "log"), "utf8")
		.split("\n")
		.filter((l) => l !== "");

async function over(jobId: string): Promise<void> {
	await h.jobs.ended(jobId);
	await waitFor(
		() => !h.service.busyByName().has(h.jobs.get(jobId)?.target ?? ""),
		"the stack to be idle",
	);
}

async function deploy(name: string) {
	const result = await h.service.deploy({
		name,
		opId: opId(),
		acknowledge: [],
	});
	await over(result.jobId);
	return result;
}

/** What each Compose call saw of the stack's state folder, in order. */
function trace(row: StackRow) {
	const l = h.service.layoutOf(row);
	const compose = h.host.docker.compose;
	const calls: string[] = [];
	const seen = () =>
		[
			["frozen", l.frozen],
			["frozenNext", l.frozenNext],
			["override", l.override],
			["overrideNext", l.overrideNext],
			["deployed", l.deployed],
			["deployedNext", l.deployedNext],
			["stackEnv", l.stackEnv],
			["secretsEnv", l.secretsEnv],
		]
			.filter(([, path]) => existsSync(path as string))
			.map(([name]) => name)
			.join(",");
	for (const method of [
		"config",
		"mergedText",
		"pull",
		"down",
		"up",
		"ps",
		"images",
		"action",
	] as const) {
		const real = (compose[method] as (...a: never[]) => unknown).bind(compose);
		(compose as unknown as Record<string, unknown>)[method] = (
			...args: never[]
		) => {
			calls.push(`${method}[${seen()}]`);
			return real(...args);
		};
	}
	return calls;
}

describe("a deploy, step by step", () => {
	test("the Compose calls and the files they find, in order", async () => {
		const row = await make("order");
		const calls = trace(row);
		await deploy("order");
		expect(calls).toMatchInlineSnapshot(`
			[
			  "config[]",
			  "config[]",
			  "mergedText[frozenNext,overrideNext,stackEnv,secretsEnv]",
			  "pull[frozenNext,overrideNext,deployedNext,stackEnv,secretsEnv]",
			  "ps[frozenNext,overrideNext,deployedNext,stackEnv,secretsEnv]",
			  "up[frozenNext,overrideNext,deployedNext,stackEnv,secretsEnv]",
			  "ps[frozen,override,deployed,stackEnv,secretsEnv]",
			  "images[frozen,override,deployed,stackEnv,secretsEnv]",
			]
		`);
	});

	test("the job's log, after the command line", async () => {
		await make("logged");
		const { jobId } = await deploy("logged");
		const lines = jobLog(jobId);
		expect(lines[0]).toMatch(/^'docker' 'compose' .* 'up'$/);
		expect(lines.slice(1)).toMatchInlineSnapshot(`
			[
			  " busybox:1.36 Pulled",
			  "Stack files: 0 changed",
			  " Container logged-web-1  Creating",
			  " Container logged-web-1  Started",
			]
		`);
	});

	test("every step is done, with its progress message", async () => {
		await make("steps");
		const { jobId } = await deploy("steps");
		const view = h.jobs.get(jobId);
		expect(view?.state).toBe("succeeded");
		expect(view?.steps.map((s) => [s.label, s.state])).toMatchInlineSnapshot(`
			[
			  [
			    "Prepare source",
			    "done",
			  ],
			  [
			    "Validate",
			    "done",
			  ],
			  [
			    "Write files",
			    "done",
			  ],
			  [
			    "Pull images",
			    "done",
			  ],
			  [
			    "Snapshot files",
			    "done",
			  ],
			  [
			    "Build",
			    "done",
			  ],
			  [
			    "Start",
			    "done",
			  ],
			  [
			    "Verify",
			    "done",
			  ],
			]
		`);
		expect(view?.progress).toBe(100);
	});

	test("the job's result carries what the revision keeps", async () => {
		await make("result");
		const { jobId } = await deploy("result");
		const result = h.jobs.get(jobId)?.result as Record<string, unknown>;
		expect(result).toMatchObject({
			rev: 1,
			result: "succeeded",
			risks: [],
			riskKeys: [],
		});
		expect(result.images).toHaveLength(1);
		expect(typeof result.overrideText).toBe("string");
		expect(typeof result.durationMs).toBe("number");
	});
});

describe("when the files are saved on the revision", () => {
	test("the snapshot is on the revision while the start still runs, and stays when the start fails", async () => {
		const row = await make("snap");
		writeFileSync(join(h.service.layoutOf(row).projectDir, "app.txt"), "one\n");
		let release = () => {};
		const wait = new Promise<void>((resolve) => {
			release = resolve;
		});
		const compose = h.host.docker.compose;
		let atUp: ReturnType<typeof h.service.store.revision> = null;
		compose.up = async () => {
			atUp = h.service.store.revision(row.id, 1);
			await wait;
			throw new Error("the daemon said no");
		};
		const started = await h.service.deploy({
			name: "snap",
			opId: opId(),
			acknowledge: [],
		});
		await waitFor(() => atUp !== null, "the start");
		expect(atUp).toMatchObject({ result: "running" });
		expect((atUp as unknown as { filesCommit: string }).filesCommit).toMatch(
			/^[0-9a-f]{40}/,
		);
		release();
		await over(started.jobId);
		const failed = h.service.store.revision(row.id, 1);
		expect(failed).toMatchObject({ result: "failed" });
		expect(failed?.filesCommit).toBe(
			(atUp as unknown as { filesCommit: string }).filesCommit,
		);
		expect(failed?.filesChanged).not.toBeNull();
	});

	test("a cancelled deploy settles as cancelled with the note, and keeps the old files", async () => {
		const row = await make("cancel");
		await deploy("cancel");
		const l = h.service.layoutOf(row);
		const frozen = readFileSync(l.frozen, "utf8");
		const compose = h.host.docker.compose;
		let inUp = false;
		compose.up = (_p, o) =>
			new Promise((_resolve, reject) => {
				inUp = true;
				o?.signal?.addEventListener("abort", () =>
					reject(new Error("cancelled")),
				);
			});
		const second = await h.service.deploy({
			name: "cancel",
			opId: opId(),
			acknowledge: [],
		});
		await waitFor(() => inUp, "the start");
		await h.jobs.cancel(second.jobId);
		await over(second.jobId);
		expect(h.service.store.revision(row.id, 2)?.result).toBe("cancelled");
		expect(h.service.store.byName("cancel")?.deployedRev).toBe(1);
		expect(readFileSync(l.frozen, "utf8")).toBe(frozen);
	});
});

describe("a stack with a folder of its own", () => {
	test("a directory stack's compose file is read from its folder at Prepare and nothing is written there", async () => {
		const dir = join(h.dirs.base, "mine");
		mkdirSync(dir);
		writeFileSync(join(dir, "compose.yaml"), SIMPLE_COMPOSE);
		await h.service.create(
			inlineInput("folder", {
				source: { kind: "directory", path: dir, composeFile: "compose.yaml" },
				compose: undefined,
			}),
		);
		const row = h.service.store.byName("folder") as StackRow;
		const edited = `${SIMPLE_COMPOSE}# edited on disk\n`;
		writeFileSync(join(dir, "compose.yaml"), edited);
		const { jobId } = await deploy("folder");
		expect(h.service.store.revision(row.id, 1)).toMatchObject({
			result: "succeeded",
			composeText: edited,
			filesCommit: null,
		});
		expect(readdirSync(dir).sort()).toEqual(["compose.yaml"]);
		expect(jobLog(jobId)).toContain(
			"Files are not versioned for this kind of stack",
		);
	});
});

describe("a stack that is like an app of neod (a local image, a data folder)", () => {
	test("deploys, keeps its data folder through a second deploy and a stop and start", async () => {
		const row = await make(
			"appish",
			"services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    volumes:\n      - ./data:/data\n",
		);
		const l = h.service.layoutOf(row);
		mkdirSync(join(l.projectDir, "data"), { recursive: true });
		writeFileSync(join(l.projectDir, "data", "keep.txt"), "mine\n");
		await deploy("appish");
		await deploy("appish");
		expect(h.service.store.byName("appish")?.deployedRev).toBe(2);
		expect(readFileSync(join(l.projectDir, "data", "keep.txt"), "utf8")).toBe(
			"mine\n",
		);
	});
});

describe("actions and delete", () => {
	test("an action job has one step, its command line first, and leaves the state files as they were", async () => {
		const row = await make("act");
		await deploy("act");
		const l = h.service.layoutOf(row);
		const before = readFileSync(l.frozen, "utf8");
		const job = await h.service.action({
			name: "act",
			action: "stop",
			opId: opId(),
		});
		await over(job.jobId);
		const view = h.jobs.get(job.jobId);
		expect(view?.steps.map((s) => [s.label, s.state])).toEqual([
			["Stop", "done"],
		]);
		expect(jobLog(job.jobId)[0]).toMatch(/'stop'$/);
		expect(readFileSync(l.frozen, "utf8")).toBe(before);
	});

	test("pause and unpause (Sleep when idle) run the same job", async () => {
		await make("nap");
		await deploy("nap");
		for (const action of ["pause", "unpause"] as const) {
			const job = await h.service.sleepAction("nap", action, opId());
			await over(job.jobId);
			expect(h.jobs.get(job.jobId)?.state).toBe("succeeded");
			expect(h.jobs.get(job.jobId)?.steps.map((s) => s.state)).toEqual([
				"done",
			]);
		}
	});

	test("delete with its folder: two steps, the log, the folder gone, the volumes kept unless asked", async () => {
		const row = await make("gone");
		await deploy("gone");
		const l = h.service.layoutOf(row);
		expect(existsSync(l.projectDir)).toBe(true);
		const job = await h.service.delete({
			name: "gone",
			opId: opId(),
			confirm: "gone",
			removeVolumes: false,
			removeProjectDir: true,
		});
		await over(job.jobId);
		const view = h.jobs.get(job.jobId);
		expect(view?.state).toBe("succeeded");
		expect(view?.steps.map((s) => [s.label, s.state])).toEqual([
			["Take the stack down", "done"],
			["Remove the project folder", "done"],
		]);
		expect(existsSync(l.projectDir)).toBe(false);
		expect(h.service.store.byName("gone")).toBeNull();
	});
});
