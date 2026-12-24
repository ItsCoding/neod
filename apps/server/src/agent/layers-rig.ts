import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, type JobSpec } from "@neo/host";
import { execute } from "../jobs/entry.js";
import { appendLog } from "../jobs/files.js";
import {
	createVmLayerJob,
	systemClock,
	type VmLayerDeps,
} from "../jobs/kinds/vm-layer.js";
import type { LayerOpsDeps } from "./layer-ops.js";
import type { AgentVm } from "./safe-write.js";
import type { BoxUnits } from "./stack-ops.js";
import { memoryLocks, type VolumeLocks } from "./volume-locks.js";

// The layer units of a second box for tests (also for box 1's, against a box in this process): the real `vm.layer.*` handlers and
// the real keeper, its units run in this process (`execute`, as the job's entry runs it) over folders in a temporary directory and
// the box's mock VM. A unit can be held at a point of its start, killed (nothing more of it is written, its locks are free) or
// stopped (SIGTERM).

export type LayerPoint = "intent" | "locks" | "snapshot";

export interface TestLayers {
	deps: LayerOpsDeps;
	/** What the agent holds a volume with: give it to the test box, so that agent and units share it. */
	locks: VolumeLocks;
	/** What agents of earlier releases hold a volume with. */
	oldLocks: VolumeLocks;
	/** Free bytes of the box's machine pool, as the units see them. */
	free: number;
	/** Moves the clock of the units on. */
	skip(ms: number): void;
	/** Every unit that was started, with its sandbox. */
	started: JobSpec[];
	/** The next unit waits at this point of its start. */
	holdAt(point: LayerPoint): { reached: Promise<void>; release(): void };
	/** The unit dies where it is. */
	kill(id: string): void;
	/** SIGTERM to the unit. */
	terminate(id: string): void;
	/** Waits until the unit has ended by itself. */
	ended(id: string): Promise<void>;
	stop(): void;
}

export function testLayers(vm: AgentVm): TestLayers {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "neo-box-layers-")));
	const jobsRoot = join(base, "jobs");
	const host = createHost({ NEO_HOST: "mock" });
	const holds = new Map<string, { reached(): void; wait: Promise<void> }>();
	const running = new Map<
		string,
		{ controller: AbortController; done: Promise<void>; dead: boolean }
	>();
	const newLocks = () => memoryLocks({ waitMs: 200, pollMs: 5 });
	let lockSet = newLocks();
	const locks: VolumeLocks = {
		hold: (keys, work) => lockSet.hold(keys, work),
	};
	const oldLocks = memoryLocks({ waitMs: 200, pollMs: 5 });
	let skipped = 0;
	const rig: Omit<TestLayers, "deps"> = {
		locks,
		oldLocks,
		free: 100 * 2 ** 30,
		skip(ms) {
			skipped += ms;
		},
		started: [],
		holdAt(point) {
			let reached: () => void = () => {};
			let release: () => void = () => {};
			const promise = new Promise<void>((resolve) => {
				reached = resolve;
			});
			holds.set(point, {
				reached: () => reached(),
				wait: new Promise<void>((resolve) => {
					release = resolve;
				}),
			});
			return { reached: promise, release: () => release() };
		},
		// a killed unit never runs on (its hold is not released, its clock never wakes it); its locks go with its process
		kill(id) {
			const unit = running.get(id);
			if (unit) unit.dead = true;
			running.delete(id);
			lockSet = newLocks();
		},
		terminate(id) {
			running.get(id)?.controller.abort();
		},
		async ended(id) {
			await running.get(id)?.done;
		},
		stop() {
			for (const unit of running.values()) {
				unit.dead = true;
				unit.controller.abort();
			}
			rmSync(base, { recursive: true, force: true });
		},
	};

	const units: BoxUnits = {
		async start(spec) {
			rig.started.push(spec);
			const controller = new AbortController();
			const unit = { controller, done: Promise.resolve(), dead: false };
			running.set(spec.id, unit);
			const job = createVmLayerJob(
				(): VmLayerDeps => ({
					vm,
					locks,
					freeBytes: async () => rig.free,
					clock: {
						now: () => systemClock.now() + skipped,
						sleep: (ms, signal) =>
							unit.dead
								? new Promise<void>(() => {})
								: systemClock.sleep(Math.min(ms, 5), signal),
					},
					async point(at) {
						const hold = holds.get(at);
						if (!hold) return;
						holds.delete(at);
						hold.reached();
						await hold.wait;
					},
				}),
			);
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
			running.get(id)?.controller.abort();
			await running.get(id)?.done;
		},
		active: async (id) => running.has(id),
	};

	return Object.assign(rig, {
		deps: {
			jobsRoot,
			units,
			entry: ["node", "entry.js"],
			oldLocks,
			lockDir: join(base, "locks"),
			pollMs: 5,
		},
	});
}
