import { execFileSync, spawn } from "node:child_process";
import {
	closeSync,
	constants,
	mkdirSync,
	mkdtempSync,
	openSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { endProcess, HeldUpReads, readsOut } from "./held-up.js";
import { LIMITS } from "./limits.js";
import { createProcModule, defaultProcDeps, type ProcDeps } from "./proc.js";

/**
 * Reading `cmdline` waits for the process's memory map lock, which a process holds while it maps a file of a hung share;
 * `io` waits for its exec lock. A named pipe nobody writes to stands for such a read: it keeps a thread of the pool.
 */

let root: string;
let pipes: string[] = [];
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neo-held-up-"));
	mkdirSync(join(root, "proc"));
	writeFileSync(join(root, "passwd"), "root:x:0:0::/root:/bin/sh\n");
});

/** Lets a waiting read return (end of file); nothing happens when nobody waits. */
function release(path: string): void {
	try {
		closeSync(openSync(path, constants.O_WRONLY | constants.O_NONBLOCK));
	} catch {
		// nobody reads it
	}
}

afterEach(async () => {
	await vi.waitFor(
		() => {
			for (const pipe of pipes) release(pipe);
			expect(readsOut()).toBe(0);
		},
		{ timeout: 4000, interval: 20 },
	);
	pipes = [];
	rmSync(root, { recursive: true, force: true });
});

const fileOf = (pid: number, name: string) =>
	join(root, "proc", String(pid), name);

function plant(pid: number, stuck?: "cmdline" | "io"): void {
	const dir = join(root, "proc", String(pid));
	mkdirSync(dir);
	const fields = Array.from({ length: 50 }, () => "0");
	fields[0] = "S";
	fields[19] = "1000";
	writeFileSync(join(dir, "stat"), `${pid} (p${pid}) ${fields.join(" ")}\n`);
	writeFileSync(join(dir, "cgroup"), "0::/\n");
	const files = {
		io: "read_bytes: 1\nwrite_bytes: 2\n",
		cmdline: `p${pid}\0`,
	};
	for (const [name, text] of Object.entries(files)) {
		const path = join(dir, name);
		if (name !== stuck) {
			writeFileSync(path, text);
			continue;
		}
		execFileSync("mkfifo", [path]);
		pipes.push(path);
	}
}

function make() {
	const deps: ProcDeps = {
		...defaultProcDeps(),
		procRoot: join(root, "proc"),
		passwdFile: join(root, "passwd"),
		cpuCount: () => 1,
		limits: { ...LIMITS, procDeadlineMs: 150, procSampleMinGapMs: 0 },
	};
	return createProcModule(deps).ops;
}

/** The processes whose command line is in the answer. */
const described = (out: {
	details: { pid: number; commandPending?: boolean }[];
}) => out.details.filter((d) => !d.commandPending).map((d) => d.pid);

describe("a read that does not come back", () => {
	test("proc.sample answers without that process's details", async () => {
		plant(10);
		plant(11, "cmdline");
		const out = await make()["proc.sample"]({ describe: [10, 11] });
		expect(out.processes.map((p) => p.pid)).toEqual([10, 11]);
		expect(described(out)).toEqual([10]);
	});

	test("after ten looks one read of it is out, and the helper's other reads still work", async () => {
		plant(10);
		plant(11, "cmdline");
		const ops = make();
		for (let look = 0; look < 10; look += 1)
			expect(
				described(await ops["proc.sample"]({ describe: [10, 11] })),
			).toEqual([10]);
		expect(readsOut()).toBe(1);
		await expect(readFile(join(root, "passwd"), "utf8")).resolves.toContain(
			"root",
		);
	});

	test("no more than two are out however many processes are stuck, and then no command line is read", async () => {
		for (const pid of [11, 12, 13, 14, 15, 16]) plant(pid, "cmdline");
		plant(17);
		const ops = make();
		for (let look = 0; look < 4; look += 1)
			await ops["proc.sample"]({ describe: [11, 12, 13, 14, 15, 16] });
		expect(readsOut()).toBe(2);
		const started = performance.now();
		const out = await ops["proc.sample"]({ describe: [17] });
		// refused at once: nobody waits for a place that will not come free
		expect(performance.now() - started).toBeLessThan(120);
		expect(described(out)).toEqual([]);
		expect(out.processes).toHaveLength(7);
	});

	test("with both places taken a new process still has its user and app", async () => {
		for (const pid of [11, 12, 17])
			plant(pid, pid < 17 ? "cmdline" : undefined);
		writeFileSync(fileOf(17, "cgroup"), "0::/system.slice/cron.service\n");
		const ops = make();
		await ops["proc.sample"]({ describe: [11, 12] });
		const out = await ops["proc.sample"]({ describe: [17] });
		expect(out.details).toEqual([
			{
				pid: 17,
				startTime: 1000,
				user: String(process.getuid?.()),
				command: "",
				brief: "",
				scope: { kind: "unit", name: "cron.service" },
				commandPending: true,
			},
		]);
	});

	test("when it comes back the process is described again", async () => {
		plant(11, "cmdline");
		const ops = make();
		await ops["proc.sample"]({ describe: [11] });
		release(fileOf(11, "cmdline"));
		await vi.waitFor(() => expect(readsOut()).toBe(0));
		// the number's file is an ordinary one now
		rmSync(fileOf(11, "cmdline"));
		writeFileSync(fileOf(11, "cmdline"), "p11\0");
		pipes = [];
		expect(described(await ops["proc.sample"]({ describe: [11] }))).toEqual([
			11,
		]);
	});

	test("a stuck io leaves that process without counters and the others with theirs", async () => {
		plant(10);
		plant(11, "io");
		plant(12);
		const ops = make();
		for (let look = 0; look < 3; look += 1) {
			const out = await ops["proc.sample"]({ describe: [] });
			expect(
				out.processes.map((p) => [p.pid, p.io?.writeBytes ?? null]),
			).toEqual([
				[10, 2],
				[11, null],
				[12, 2],
			]);
			// neod could not look at everything, but the list is whole: a process missing from it has ended
			expect([out.ioHeldUp, out.truncated]).toEqual([true, false]);
		}
		expect(readsOut()).toBe(1);
	});

	test("proc.top answers with the name in brackets", async () => {
		plant(10);
		plant(11, "cmdline");
		const out = await make()["proc.top"]({ sort: "mem", limit: 10 });
		expect(out.processes.map((p) => [p.pid, p.command])).toEqual([
			[10, "p10"],
			[11, "[p11]"],
		]);
	});
});

describe("places", () => {
	// as many as `io` has: threads of the pool are not needed to see it
	test("a read that stays out keeps its place; when all are taken the next is not made", async () => {
		const reads = new HeldUpReads(8);
		const back: (() => void)[] = [];
		let made = 0;
		const stuck = (key: number) =>
			reads.run(
				String(key),
				() =>
					new Promise<number>((resolve) => {
						made += 1;
						back.push(() => resolve(key));
					}),
				() => 0,
			);
		const out = await Promise.all(
			Array.from({ length: 11 }, (_, i) => stuck(i)),
		);
		expect(out).toEqual(out.map(() => null));
		expect([made, readsOut()]).toEqual([8, 8]);
		expect(await stuck(99)).toBeNull();
		expect(await stuck(0)).toBeNull();
		expect(made).toBe(8);
		for (const resolve of back) resolve();
		await vi.waitFor(() => expect(readsOut()).toBe(0));
	});
});

describe("many reads that do come back", () => {
	test("take their turns, never more than two out, and each is made", async () => {
		const reads = new HeldUpReads();
		let most = 0;
		let open = 0;
		const one = (i: number) =>
			reads.run(
				String(i),
				async () => {
					open += 1;
					most = Math.max(most, open);
					await new Promise((resolve) => setImmediate(resolve));
					open -= 1;
					return i;
				},
				() => 5000,
			);
		const keys = Array.from({ length: 500 }, (_, i) => i);
		// the same key twice in between, which takes no place of its own
		const out = await Promise.all([...keys, 7, 8].map(one));
		expect(out.map((o) => o?.value)).toEqual([...keys, 7, 8]);
		expect(most).toBe(2);
		expect(readsOut()).toBe(0);
	});
});

describe("ending the helper", () => {
	test("with nothing out it exits", () => {
		const calls: string[] = [];
		endProcess({
			pid: 1,
			exit: (code: number) => calls.push(`exit ${code}`),
			kill: () => calls.push("kill"),
			removeAllListeners: () => calls.push("remove"),
		});
		expect(calls).toEqual(["exit 0"]);
	});

	// `process.exit` waits for every thread of the pool: with a read out it would never return
	test("with a read out the process ends all the same, by a signal systemd counts as a clean end", async () => {
		const pipe = join(root, "pipe");
		execFileSync("mkfifo", [pipe]);
		const script = join(root, "end.mjs");
		const module = fileURLToPath(new URL("./held-up.ts", import.meta.url));
		writeFileSync(
			script,
			`import { readFile } from "node:fs/promises";
import { endProcess, HeldUpReads } from ${JSON.stringify(module)};
process.on("SIGTERM", () => {});
const reads = new HeldUpReads();
await reads.run("a", () => readFile(${JSON.stringify(pipe)}), () => 50);
endProcess();
`,
		);
		const child = spawn(process.execPath, [script], { stdio: "ignore" });
		const ended = await new Promise((resolve) => {
			const timer = setTimeout(() => {
				child.kill("SIGKILL");
				resolve("still running");
			}, 8000);
			child.on("exit", (code, signal) => {
				clearTimeout(timer);
				resolve(signal ?? code);
			});
		});
		expect(ended).toBe("SIGTERM");
	}, 15_000);
});
