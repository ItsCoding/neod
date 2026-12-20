import { chmodSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { JobService } from "../jobs/service.js";
import {
	KEEP_DEPLOYMENT_DAYS,
	KEEP_DEPLOYMENTS,
	listDeployments,
	pruneDeployments,
} from "./history.js";
import type { StackRow } from "./store.js";
import {
	inlineInput,
	opId,
	SIMPLE_COMPOSE,
	type StackHarness,
	stackHarness,
	waitFor,
} from "./test-support.js";

const DAY = 24 * 60 * 60 * 1000;
const SECRET = "neo-hist-secret-value-7";
const WITH_SECRET = `services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    environment:\n      TOKEN: \${S}\n`;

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

async function over(jobId: string): Promise<void> {
	await h.jobs.ended(jobId);
	await waitFor(
		() => !h.service.busyByName().has(h.jobs.get(jobId)?.target ?? ""),
		"the stack to be idle",
	);
}

async function deploy(name: string): Promise<string> {
	const { jobId } = await h.service.deploy({
		name,
		opId: opId(),
		acknowledge: [],
	});
	await over(jobId);
	h.now.value += 1000;
	return jobId;
}

async function act(
	name: string,
	action: "stop" | "start" | "restart" | "down" | "up",
): Promise<string> {
	const { jobId } = await h.service.action({ name, opId: opId(), action });
	await over(jobId);
	h.now.value += 1000;
	return jobId;
}

const logPath = (jobId: string) => join(h.dirs.jobs, jobId, "log");

describe("the deployments of a stack", () => {
	test("lists deploys and actions newest first with revision, trigger, state and timing", async () => {
		const row = await make("hist");
		const first = await deploy("hist");
		const second = await deploy("hist");
		const stopped = await act("hist", "stop");
		const list = await h.service.deployments("hist", 50);
		expect(list.map((d) => d.jobId)).toEqual([stopped, second, first]);
		expect(list[0]).toMatchObject({
			kind: "action",
			action: "stop",
			rev: null,
			trigger: null,
			state: "succeeded",
		});
		expect(list[1]).toMatchObject({
			kind: "deploy",
			action: null,
			rev: 2,
			trigger: "manual",
			state: "succeeded",
		});
		expect(list[2]).toMatchObject({ rev: 1, state: "succeeded" });
		expect(list[2]?.durationMs).not.toBeNull();
		expect(list[2]?.finishedAt).not.toBeNull();
		expect(list[2]?.startedAt).toBeLessThan(list[1]?.startedAt ?? 0);
		expect(row.id).toBeTruthy();
	});

	test("a failed deploy shows failed with its message", async () => {
		await make("bad");
		h.host.docker.compose.up = async () => {
			throw new Error("port is already allocated");
		};
		const failed = await deploy("bad");
		const [entry] = await h.service.deployments("bad", 50);
		expect(entry).toMatchObject({ jobId: failed, rev: 1, state: "failed" });
		expect(entry?.message).toContain("port is already allocated");
	});

	test("a running deploy is listed as running with no end and no duration", async () => {
		await make("live");
		let release = () => {};
		const wait = new Promise<void>((r) => {
			release = r;
		});
		const compose = h.host.docker.compose;
		const real = compose.up.bind(compose);
		compose.up = async (p, o) => {
			await wait;
			return real(p, o);
		};
		const { jobId } = await h.service.deploy({
			name: "live",
			opId: opId(),
			acknowledge: [],
		});
		const [entry] = await h.service.deployments("live", 50);
		expect(entry).toMatchObject({
			jobId,
			state: "running",
			finishedAt: null,
			durationMs: null,
		});
		release();
		await over(jobId);
		const [after] = await h.service.deployments("live", 50);
		expect(after?.state).toBe("succeeded");
	});

	test("a stack never lists the jobs of another stack, nor of an older stack of the same name", async () => {
		await make("one");
		await make("two");
		const a = await deploy("one");
		const b = await deploy("two");
		expect(
			(await h.service.deployments("one", 50)).map((d) => d.jobId),
		).toEqual([a]);
		expect(
			(await h.service.deployments("two", 50)).map((d) => d.jobId),
		).toEqual([b]);
		// delete "one", create another stack with that name: the old jobs carry the old id
		const deleted = await h.service.delete({
			name: "one",
			opId: opId(),
			confirm: "one",
			removeVolumes: false,
			removeProjectDir: true,
		} as never);
		await over(deleted.jobId);
		await waitFor(() => h.service.store.byName("one") === null, "the delete");
		await make("one");
		expect(await h.service.deployments("one", 50)).toEqual([]);
	});

	test("the limit cuts the list", async () => {
		await make("many");
		await deploy("many");
		await deploy("many");
		await deploy("many");
		expect(await h.service.deployments("many", 2)).toHaveLength(2);
	});

	test("an unknown stack is NOT_FOUND", async () => {
		await expect(h.service.deployments("nope", 5)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	test("the log of a final job is still readable after a restart of the job service", async () => {
		await make("keep");
		const id = await deploy("keep");
		const again = new JobService({
			db: h.db,
			root: h.dirs.jobs,
			clock: () => h.now.value,
			mode: "in-process",
			host: h.host,
		});
		await again.startup();
		expect(again.get(id)?.state).toBe("succeeded");
		const lines = again.logLines(id, 0, 1000, true);
		expect(lines.lines.length).toBeGreaterThan(0);
		expect(lines.lines[0]).toContain("compose");
		await again.stop();
	});
});

describe("retention", () => {
	test("the defaults are 50 jobs or 90 days", () => {
		expect(KEEP_DEPLOYMENTS).toBe(50);
		expect(KEEP_DEPLOYMENT_DAYS).toBe(90);
	});

	test("keeps the newest N and everything younger than the days, whichever is more", async () => {
		const row = await make("prune");
		const old: string[] = [];
		for (let i = 0; i < 3; i++) old.push(await deploy("prune"));
		h.now.value += 100 * DAY;
		const recent: string[] = [];
		for (let i = 0; i < 2; i++) recent.push(await deploy("prune"));
		// N = 1 keeps one by count, the two young ones by age, the three old ones go
		const removed = pruneDeployments(h.jobs, row, h.now.value, {
			keep: 1,
			days: 90,
		});
		expect(removed).toBe(3);
		const left = (await h.service.deployments("prune", 50)).map((d) => d.jobId);
		expect(left).toEqual([...recent].reverse());
		for (const id of old) {
			expect(h.jobs.get(id)).toBeNull();
			expect(existsSync(logPath(id))).toBe(false);
		}
		for (const id of recent) expect(existsSync(logPath(id))).toBe(true);
	});

	test("keeps old jobs while they are among the newest N", async () => {
		const row = await make("count");
		const ids: string[] = [];
		for (let i = 0; i < 3; i++) ids.push(await deploy("count"));
		h.now.value += 200 * DAY;
		expect(
			pruneDeployments(h.jobs, row, h.now.value, { keep: 2, days: 90 }),
		).toBe(1);
		expect(h.jobs.get(ids[0] as string)).toBeNull();
		expect(h.jobs.get(ids[1] as string)).not.toBeNull();
		expect(h.jobs.get(ids[2] as string)).not.toBeNull();
	});

	test("never deletes the log of a job that is running", async () => {
		const row = await make("busy");
		const first = await deploy("busy");
		let release = () => {};
		const wait = new Promise<void>((r) => {
			release = r;
		});
		const compose = h.host.docker.compose;
		const real = compose.up.bind(compose);
		compose.up = async (p, o) => {
			await wait;
			return real(p, o);
		};
		h.now.value += 365 * DAY;
		const { jobId } = await h.service.deploy({
			name: "busy",
			opId: opId(),
			acknowledge: [],
		});
		const removed = pruneDeployments(h.jobs, row, h.now.value, {
			keep: 0,
			days: 0,
		});
		expect(removed).toBe(1);
		expect(h.jobs.get(first)).toBeNull();
		expect(h.jobs.get(jobId)?.state).toBe("running");
		expect(existsSync(logPath(jobId))).toBe(true);
		release();
		await over(jobId);
	});

	test.skipIf(process.getuid?.() === 0)(
		"a folder that cannot be removed keeps its row, so the next pass finds it again",
		async () => {
			const row = await make("stuck");
			const ids = [await deploy("stuck"), await deploy("stuck")];
			chmodSync(h.dirs.jobs, 0o500);
			try {
				expect(() =>
					pruneDeployments(h.jobs, row, h.now.value + 200 * DAY, {
						keep: 0,
						days: 0,
					}),
				).toThrow();
			} finally {
				chmodSync(h.dirs.jobs, 0o700);
			}
			for (const id of ids) {
				expect(h.jobs.get(id)).not.toBeNull();
			}
			expect(
				pruneDeployments(h.jobs, row, h.now.value + 200 * DAY, {
					keep: 0,
					days: 0,
				}),
			).toBe(2);
			for (const id of ids) expect(existsSync(logPath(id))).toBe(false);
		},
	);

	test("prunes only the jobs of its own stack and only stack deploys and actions", async () => {
		const a = await make("pa");
		await make("pb");
		const mine = await deploy("pa");
		const other = await deploy("pb");
		h.now.value += 200 * DAY;
		pruneDeployments(h.jobs, a, h.now.value, { keep: 0, days: 0 });
		expect(h.jobs.get(mine)).toBeNull();
		expect(h.jobs.get(other)?.state).toBe("succeeded");
		expect(existsSync(logPath(other))).toBe(true);
	});

	test("a deploy that ends prunes its stack with the defaults without touching recent ones", async () => {
		await make("auto");
		const ids = [await deploy("auto"), await deploy("auto")];
		for (const id of ids) expect(h.jobs.get(id)).not.toBeNull();
		expect(listDeployments(h.jobs, h.service.store, "auto", 50)).toHaveLength(
			2,
		);
	});
});

describe("secrets in a stored log", () => {
	test("the log of a stack action never holds a secret value of the stack", async () => {
		await make("sec", WITH_SECRET);
		h.service.env.set("sec", "S", "secret", SECRET);
		await deploy("sec");
		const compose = h.host.docker.compose;
		compose.action = async (_p, verb, o) => {
			o.onLine?.(`${verb} failed: TOKEN=${SECRET} refused`);
			o.onLine?.(`json ${JSON.stringify(SECRET)}`);
		};
		const id = await act("sec", "restart");
		const text = readFileSync(logPath(id), "utf8");
		expect(text).not.toContain(SECRET);
		expect(text).toContain("[redacted]");
		expect(JSON.stringify(h.jobs.get(id))).not.toContain(SECRET);
	});

	test("a failing stack action stores no secret value in its error, its log or the history", async () => {
		await make("sec3", WITH_SECRET);
		h.service.env.set("sec3", "S", "secret", SECRET);
		await deploy("sec3");
		h.host.docker.compose.action = async (_p, _verb, o) => {
			o.onLine?.(`cannot start: value ${SECRET} is invalid`);
			throw new Error(`restart failed: value ${SECRET} is invalid`);
		};
		const id = await act("sec3", "restart");
		const view = h.jobs.get(id);
		expect(view?.state).toBe("failed");
		expect(view?.message).toContain("[redacted]");
		expect(JSON.stringify(view)).not.toContain(SECRET);
		expect(readFileSync(logPath(id), "utf8")).not.toContain(SECRET);
		const [entry] = await h.service.deployments("sec3", 5);
		expect(entry).toMatchObject({ jobId: id, state: "failed" });
		expect(JSON.stringify(entry)).not.toContain(SECRET);
	});

	test("the log of a deploy never holds a secret value, also from a hook and from the containers' tail", async () => {
		await make("sec2", WITH_SECRET);
		h.service.env.set("sec2", "S", "secret", SECRET);
		const compose = h.host.docker.compose;
		const real = compose.pull.bind(compose);
		compose.pull = async (p, o) => {
			o.onLine?.(`pulling with ${SECRET}`);
			return real(p, o);
		};
		const id = await deploy("sec2");
		const text = readFileSync(logPath(id), "utf8");
		expect(text).not.toContain(SECRET);
		expect(text).toContain("[redacted]");
	});
});
