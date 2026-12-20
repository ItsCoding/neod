import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ChildRunner } from "./child-runner.js";
import { readPid, readStatus, writePid } from "./files.js";

const fixture = (name: string) =>
	fileURLToPath(new URL(`../../test/fixtures/jobs/${name}`, import.meta.url));

let root: string;
const runners: ChildRunner[] = [];
const pids: number[] = [];

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neo-jobs-"));
});

afterEach(() => {
	for (const pid of pids.splice(0)) {
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			// gone already
		}
	}
	runners.length = 0;
	rmSync(root, { recursive: true, force: true });
});

async function until<T>(
	what: string,
	probe: () =>
		| Promise<T | null | undefined | false>
		| T
		| null
		| undefined
		| false,
	timeoutMs = 10_000,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await probe();
		if (value) return value;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((done) => setTimeout(done, 25));
	}
}

function startOf(id: string, script: string, args: string[] = []) {
	const runner = new ChildRunner({ root, killGraceMs: 200 });
	runners.push(runner);
	return runner
		.start({ id, argv: [process.execPath, fixture(script), ...args] })
		.then(() => {
			const pid = readPid(root, id)?.pid;
			if (pid) pids.push(pid);
			return runner;
		});
}

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

describe("ChildRunner", () => {
	test("a job writes progress and survives dropping the runner", async () => {
		const id = "aaaaaaaaaa01";
		await startOf(id, "progress.mjs", [root, id]);
		// A new runner object, as after a server restart.
		const second = new ChildRunner({ root });
		const running = await until("progress 50", async () => {
			const snap = await second.attach(id);
			return snap?.state === "running" && snap.progress === 50 ? snap : null;
		});
		expect(running).toEqual({
			id,
			state: "running",
			progress: 50,
			message: "half way",
		});
		const done = await until("succeeded", async () => {
			const snap = await second.attach(id);
			return snap?.state === "succeeded" ? snap : null;
		});
		expect(done).toEqual({
			id,
			state: "succeeded",
			progress: 100,
			message: "done",
		});
	});

	test("a vanished process without status is interrupted", async () => {
		const id = "aaaaaaaaaa02";
		const runner = await startOf(id, "hang.mjs");
		const pid = readPid(root, id)?.pid as number;
		expect((await runner.attach(id))?.state).toBe("running");
		process.kill(pid, "SIGKILL");
		const snap = await until("interrupted", async () => {
			const s = await new ChildRunner({ root }).attach(id);
			return s?.state === "interrupted" ? s : null;
		});
		expect(snap.message).toMatch(/without a result/);
	});

	test("cancel ends the process group", async () => {
		const id = "aaaaaaaaaa03";
		const grandchildFile = join(root, "grandchild.pid");
		const runner = await startOf(id, "group.mjs", [grandchildFile]);
		const grandchild = await until("grandchild pid", () => {
			try {
				return Number(readFileSync(grandchildFile, "utf8"));
			} catch {
				return null;
			}
		});
		const leader = readPid(root, id)?.pid as number;
		expect(alive(grandchild)).toBe(true);
		await runner.cancel(id);
		await until("the group to end", () => !alive(leader) && !alive(grandchild));
		expect(readStatus(root, id)).toEqual({
			state: "failed",
			message: "cancelled",
			result: null,
		});
		expect(await runner.attach(id)).toMatchObject({
			state: "failed",
			message: "cancelled",
		});
	});

	test("cancel of a finished job leaves its status alone", async () => {
		const id = "aaaaaaaaaa04";
		const runner = await startOf(id, "progress.mjs", [root, id, "20"]);
		await until(
			"succeeded",
			async () => (await runner.attach(id))?.state === "succeeded",
		);
		await runner.cancel(id);
		expect(readStatus(root, id)?.state).toBe("succeeded");
	});

	test("an unknown job attaches as null", async () => {
		expect(await new ChildRunner({ root }).attach("zzzzzzzzzz99")).toBeNull();
	});

	test("the job's output goes to its log, and its files are private", async () => {
		const id = "aaaaaaaaaa05";
		const runner = new ChildRunner({ root });
		await runner.start({
			id,
			argv: [process.execPath, "--eval", "console.log('hello from the job')"],
		});
		await until("the log line", () => {
			try {
				return readFileSync(join(root, id, "log"), "utf8").includes(
					"hello from the job",
				);
			} catch {
				return false;
			}
		});
		expect(statSync(join(root, id)).mode & 0o777).toBe(0o700);
		expect(statSync(join(root, id, "log")).mode & 0o777).toBe(0o600);
		expect(statSync(join(root, id, "pid")).mode & 0o777).toBe(0o600);
	});

	test("only PATH, HOME, LANG, TMPDIR and the spec's variables reach the job", async () => {
		const id = "aaaaaaaaaa06";
		process.env.NEO_SHOULD_NOT_LEAK = "secret-value";
		try {
			await new ChildRunner({ root }).start({
				id,
				argv: [
					process.execPath,
					"--eval",
					"console.log(JSON.stringify(Object.keys(process.env).filter((k) => k.startsWith('NEO_')).sort()))",
				],
				env: { NEO_JOBS_DIR: root },
			});
			await until("the log line", () => {
				try {
					return readFileSync(join(root, id, "log"), "utf8").includes(
						"NEO_JOBS_DIR",
					);
				} catch {
					return false;
				}
			});
			expect(readFileSync(join(root, id, "log"), "utf8").trim()).toBe(
				'["NEO_JOBS_DIR"]',
			);
		} finally {
			delete process.env.NEO_SHOULD_NOT_LEAK;
		}
	});

	test("hostile ids, empty argv and bad environment names are refused before anything starts", async () => {
		const runner = new ChildRunner({ root });
		for (const id of [
			"../etc",
			"a b",
			"ABCDEFGHIJKL",
			"short",
			"aaaaaaaaaa0/",
		]) {
			await expect(runner.start({ id, argv: ["true"] })).rejects.toThrow();
			await expect(runner.attach(id)).rejects.toThrow();
			await expect(runner.cancel(id)).rejects.toThrow();
		}
		await expect(
			runner.start({ id: "aaaaaaaaaa07", argv: [] }),
		).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(
			runner.start({ id: "aaaaaaaaaa08", argv: ["true"], env: { "A=B": "x" } }),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			runner.start({ id: "aaaaaaaaaa09", argv: ["true"], env: { A: "x\0y" } }),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	describe("EPERM from kill(-pgid)", () => {
		const platform = process.platform;
		afterEach(() => {
			vi.restoreAllMocks();
			Object.defineProperty(process, "platform", { value: platform });
		});

		const eperm = () => {
			vi.spyOn(process, "kill").mockImplementation(() => {
				throw Object.assign(new Error("EPERM"), { code: "EPERM" });
			});
		};
		const setPlatform = (value: string) =>
			Object.defineProperty(process, "platform", { value });

		test("on darwin it counts as 'nothing left' (unreaped leader)", async () => {
			const id = "aaaaaaaaaa11";
			writePid(root, id, 2_000_000_000, null);
			eperm();
			setPlatform("darwin");
			await expect(
				new ChildRunner({ root }).cancel(id),
			).resolves.toBeUndefined();
		});

		test("on linux the SIGTERM path rethrows it", async () => {
			const id = "aaaaaaaaaa12";
			writePid(root, id, 2_000_000_000, null);
			eperm();
			setPlatform("linux");
			await expect(new ChildRunner({ root }).cancel(id)).rejects.toMatchObject({
				code: "EPERM",
			});
		});

		test("on linux the SIGKILL timer reports it through onError instead of throwing", async () => {
			const id = "aaaaaaaaaa13";
			writePid(root, id, 2_000_000_000, null);
			const errors: unknown[] = [];
			const runner = new ChildRunner({
				root,
				killGraceMs: 10,
				onError: (e) => errors.push(e),
			});
			setPlatform("linux");
			let signalled = 0;
			const kill = vi.spyOn(process, "kill").mockImplementation((target) => {
				// The SIGTERM of this job goes through; its SIGKILL is refused.
				if (target === -2_000_000_000 && signalled++ === 0) return true;
				throw Object.assign(new Error("EPERM"), { code: "EPERM" });
			});
			await runner.cancel(id);
			await until("the SIGKILL timer", () => errors.length > 0);
			// Only this job's group counts: timers of earlier tests may signal their own groups meanwhile.
			expect(
				kill.mock.calls.filter(([target]) => target === -2_000_000_000),
			).toHaveLength(2);
		});
	});

	test("a program that does not exist is UNAVAILABLE", async () => {
		await expect(
			new ChildRunner({ root }).start({
				id: "aaaaaaaaaa10",
				argv: ["/nonexistent/program"],
			}),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});
});
