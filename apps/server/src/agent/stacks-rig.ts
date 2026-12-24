import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createHost,
	createMockDocker,
	type DockerDriver,
	type JobSpec,
} from "@neo/host";
import { execute } from "../jobs/entry.js";
import { appendLog, writeStatus } from "../jobs/files.js";
import { createStackApplyJob } from "../jobs/kinds/stack-apply.js";
import { memoryStackLocks, type StackLocks } from "./stack-locks.js";
import type { BoxUnits, StackOpsDeps } from "./stack-ops.js";

// The stacks of a second box for tests: the real `stack.*` handlers and the real apply job, its units run in this process
// (`execute`, as the job's entry runs it) over folders in a temporary directory and a mock Docker. A unit can be held at a
// Compose step, killed (no status is written, its locks are free, as after a kill) or cancelled.

/** A Compose step, or a point of a removal (`remove:*`). */
export type HoldStep =
	| "config"
	| "pull"
	| "up"
	| "after-up"
	| "down"
	| "action"
	| "remove:volumes"
	| "remove:folder"
	| "remove:state"
	| "remove:owner";

export interface Hold {
	/** Resolves when the apply is at the step. */
	reached: Promise<void>;
	release(): void;
}

export interface TestStacks {
	base: string;
	deps: StackOpsDeps;
	docker: DockerDriver;
	/** Ports something else on the box listens on. */
	listening: Set<number>;
	/** Every Compose `up` that ran (the project names). */
	ups: string[];
	/** Every Compose `pull` that ran (the project names). */
	pulls: string[];
	/** The next unit waits at this step (`after-up`: the containers are there, the job has not heard it). */
	holdAt(step: HoldStep): Hold;
	/** The unit of the job dies where it is. */
	kill(id: string): void;
	/** Every unit dies, as when the box loses power. */
	powerLoss(): void;
	/** Waits until the unit of the job has ended by itself. */
	ended(id: string): Promise<void>;
	stop(): void;
}

export function testStacks(
	o: {
		docker?: DockerDriver;
		/** The box's `/srv/stacks`: the same path as on the server that plans for it, as on real boxes. */
		projects?: string;
		/** Where the box's own folders are made (default: the OS temp directory, which `stop` cleans). */
		base?: string;
	} = {},
): TestStacks {
	const base = realpathSync(
		mkdtempSync(join(o.base ?? tmpdir(), "neo-box-stacks-")),
	);
	const real = o.docker ?? createMockDocker({ seed: "box-2" });
	const roots = {
		projects: o.projects ?? join(base, "projects"),
		state: join(base, "state"),
	};
	const jobsRoot = join(base, "jobs");
	const host = createHost({ NEO_HOST: "mock" });
	const listening = new Set<number>();
	const ups: string[] = [];
	const pulls: string[] = [];
	const holds = new Map<
		string,
		{ reached(): void; wait: Promise<void> } | undefined
	>();
	const running = new Map<
		string,
		{ controller: AbortController; done: Promise<void>; dead: boolean }
	>();

	// a cancel stops a unit wherever it waits, also where Compose takes no signal
	const stops = new Set<() => void>();
	const held = async (step: string, signal?: AbortSignal): Promise<void> => {
		const hold = holds.get(step);
		if (!hold) return;
		holds.delete(step);
		hold.reached();
		await Promise.race([
			hold.wait,
			new Promise<never>((_resolve, reject) => {
				stops.add(() => reject(new Error("aborted")));
				signal?.addEventListener("abort", () => reject(new Error("aborted")));
			}),
		]);
	};
	const docker: DockerDriver = {
		...real,
		compose: {
			...real.compose,
			async config(project, opts) {
				await held("config");
				return real.compose.config(project, opts);
			},
			async pull(project, opts) {
				await held("pull", opts.signal);
				pulls.push(project.name);
				return real.compose.pull(project, opts);
			},
			async up(project, opts) {
				await held("up", opts.signal);
				ups.push(project.name);
				const done = await real.compose.up(project, opts);
				await held("after-up", opts.signal);
				return done;
			},
			async down(project, opts) {
				await held("down", opts.signal);
				return real.compose.down(project, opts);
			},
			async action(project, verb, opts) {
				await held("action");
				return real.compose.action(project, verb, opts);
			},
		},
	};

	// one object for everybody, as the lock files of a box are; what a dead unit held is free with it
	// a short wait: what is busy in a test stays so
	const newLocks = () => memoryStackLocks({ waitMs: 500 });
	let lockSet = newLocks();
	const locks: StackLocks = {
		app: (...args) => lockSet.app(...args),
		start: (...args) => lockSet.start(...args),
		images: (...args) => lockSet.images(...args),
	};

	const deps = {
		roots,
		jobsRoot,
		locks,
		entry: ["node", "entry.js"],
		docker,
		arch: process.arch,
	} as unknown as StackOpsDeps;
	const job = createStackApplyJob(() => ({
		roots,
		locks: deps.locks,
		docker,
		listening: async () => new Set(listening),
		clock: Date.now,
		lockWaitMs: 200,
		point: held,
	}));

	const units: BoxUnits = {
		async start(spec: JobSpec) {
			const controller = new AbortController();
			const unit = { controller, done: Promise.resolve(), dead: false };
			running.set(spec.id, unit);
			// a turn later, as a unit starts after `systemd-run` returned
			unit.done = new Promise<void>((resolve) => setImmediate(resolve))
				.then(() =>
					execute({
						kind: spec.argv.at(-2) as string,
						id: spec.id,
						root: jobsRoot,
						host,
						impls: [job],
						signal: controller.signal,
						log: (line) => appendLog(jobsRoot, spec.id, line),
					}),
				)
				.then(() => {
					if (running.get(spec.id) === unit) running.delete(spec.id);
				});
		},
		async cancel(id) {
			writeStatus(jobsRoot, id, {
				state: "failed",
				message: "cancelled",
				result: null,
			});
			const unit = running.get(id);
			unit?.controller.abort();
			for (const stop of stops) stop();
			stops.clear();
			await unit?.done;
		},
		active: async (id) => running.has(id),
	};
	deps.units = units;

	return {
		base,
		deps,
		docker: real,
		listening,
		ups,
		pulls,
		holdAt(step) {
			let reached: () => void = () => {};
			let release: () => void = () => {};
			const promise = new Promise<void>((resolve) => {
				reached = resolve;
			});
			holds.set(step, {
				reached: () => reached(),
				wait: new Promise<void>((resolve) => {
					release = resolve;
				}),
			});
			return { reached: promise, release: () => release() };
		},
		// a held step is never released, so nothing of the unit runs on; its locks go with its process
		kill(id) {
			running.delete(id);
			lockSet = newLocks();
		},
		powerLoss() {
			running.clear();
			lockSet = newLocks();
		},
		async ended(id) {
			await running.get(id)?.done;
		},
		stop() {
			for (const unit of running.values()) unit.controller.abort();
			rmSync(base, { recursive: true, force: true });
		},
	};
}
