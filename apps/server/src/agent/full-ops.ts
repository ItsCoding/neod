import { existsSync } from "node:fs";
import { availableParallelism, uptime } from "node:os";
import { fileURLToPath } from "node:url";
import {
	createHardwareDriver,
	createMockActivity,
	createMockDocker,
	createMockHardware,
	createMockHelper,
	createMockMetrics,
	createMockOpsFacts,
	createMockVm,
	createRealActivity,
	createRealDocker,
	createRealHelper,
	createRealMetrics,
	createRealVm,
	type DockerDriver,
	dockerShellSpawner,
	localShellSpawner,
	readDiskCounters,
	readOpsFacts,
} from "@neo/host";
import type { HelperOp } from "@neo/shared";
import { offlineInaccessiblePaths } from "../jobs/offline-paths.js";
import { SystemdRunner } from "../jobs/systemd-runner.js";
import { wallOptions } from "../stacks/wall-options.js";
import type { ActivityOpsDeps } from "./activity-ops.js";
import {
	dockerSocket,
	dockerThere,
	loginDir,
	neoEnv,
	removeLeftLogins,
} from "./box-env.js";
import { MOCK_DOCKER, readBoxDocker } from "./docker-info.js";
import type { LayerOpsDeps } from "./layer-ops.js";
import {
	type AgentHelper,
	createAgentOps,
	readBoxInfo,
	realInfoSources,
} from "./ops.js";
import { defaultReleaseOpsDeps } from "./release-ops.js";
import type { AgentVm } from "./safe-write.js";
import { defaultStackLocks } from "./stack-locks.js";
import type { StackOpsDeps } from "./stack-ops.js";
import { legacyLocks, memoryLocks } from "./volume-locks.js";

// Every operation of the agent with every driver behind it: what ./main.ts loads for all sessions but a log stream and a shell.

/** The account of box 1's terminal. */
const loginUser = async (): Promise<string | null> =>
	process.env.NEO_AGENT_LOGIN_USER || (await neoEnv("NEO_LOGIN_USER"));

/** The helper client is made when a helper operation is asked for (the allow-list is `AGENT_HELPER_OPS`). */
const helper: AgentHelper = {
	async call(op, args, opts) {
		// NEO_AGENT_MOCK is for dev mode (NEO_MOCK_BOX=1), where this agent runs as a child of the mock host: no neo-helper there
		const client =
			process.env.NEO_AGENT_MOCK === "1"
				? createMockHelper({ secondBox: true })
				: createRealHelper();
		return await client.call(op as HelperOp, args as never, {
			signal: opts.signal,
			onProgress: opts.onProgress as never,
		});
	},
};

/**
 * The machines of this box: libvirt's own driver, when libvirt is installed here (its socket is there); a mock only for a dev-mode box that
 * runs the agent as a child process (NEO_AGENT_MOCK=1; the in-process agent of the dev loop shares one mock host instead).
 */
function vmDriver(): AgentVm | undefined {
	if (process.env.NEO_AGENT_MOCK === "1") return createMockVm();
	return existsSync("/run/libvirt/libvirt-sock") ? createRealVm({}) : undefined;
}

/**
 * Docker of this box: its own CLI, unless the owner left Docker out (NEO_DOCKER=0); a mock for a dev-mode box (NEO_AGENT_MOCK=1).
 * Whether one runs is asked at every call. A registry login of a pull is written below the session's runtime folder (in memory)
 * when there is one.
 */
async function dockerDriver(
	wall: string | null,
): Promise<DockerDriver | undefined> {
	if (process.env.NEO_AGENT_MOCK === "1")
		return createMockDocker({ seed: "box-2" });
	if ((await neoEnv("NEO_DOCKER")) === "0") return undefined;
	const runtime = process.env.XDG_RUNTIME_DIR;
	return createRealDocker({
		...(runtime ? { tmpDir: runtime } : {}),
		...wallOptions({ NEO_COMPOSE_WALL: wall ?? undefined }),
	});
}

/**
 * The stacks of this box: an apply is a unit of the same shape as a job of the panel (stage 66 lets `neo` start it). A dev-mode
 * box in a child process has none.
 */
function stackDeps(
	docker: DockerDriver | undefined,
	/** `NEO_COMPOSE_WALL` of this box's neo.env: its units do not see that file. */
	wall: string | null,
): StackOpsDeps | undefined {
	if (process.env.NEO_AGENT_MOCK === "1") return undefined;
	const roots = { projects: "/srv/stacks", state: "/var/lib/neo/stacks" };
	const jobsRoot = "/var/lib/neo/jobs";
	return {
		roots,
		jobsRoot,
		locks: defaultStackLocks(),
		units: new SystemdRunner({ root: jobsRoot }),
		entry: [
			process.execPath,
			fileURLToPath(new URL("../jobs/entry.js", import.meta.url)),
		],
		env: {
			NEO_HOST: "real",
			NEO_JOBS_DIR: jobsRoot,
			NEO_STACKS_ROOT: roots.projects,
			NEO_STACKS_STATE: roots.state,
			...(wall ? { NEO_COMPOSE_WALL: wall } : {}),
		},
		docker,
		dockerHere: dockerSocket,
	};
}

/**
 * The units that hold a machine's backup layer (`layer-ops.ts`), of the same shape as a job of the panel but sandboxed as the offline
 * ones and narrower. A dev-mode box in a child process has none.
 */
function layerDeps(): LayerOpsDeps | undefined {
	if (process.env.NEO_AGENT_MOCK === "1") return undefined;
	const jobsRoot = "/var/lib/neo/jobs";
	return {
		jobsRoot,
		units: new SystemdRunner({
			root: jobsRoot,
			// what an offline job of the panel cannot see, where a box has it
			inaccessiblePaths: offlineInaccessiblePaths({
				NEO_SECRET_KEY: "/var/lib/neo/secret.key",
				NEO_DB: "/var/lib/neo/neo.db",
				NEO_UPLOADS_DIR: "/var/lib/neo/uploads",
			}),
		}),
		entry: [
			process.execPath,
			fileURLToPath(new URL("../jobs/entry.js", import.meta.url)),
		],
		env: { NEO_HOST: "real", NEO_JOBS_DIR: jobsRoot },
		oldLocks: legacyLocks(),
	};
}

/** What `activity.read` reads with: the drivers the panel uses on itself; mocks for a dev-mode box. */
function activityDeps(
	docker: DockerDriver | undefined,
	vm: AgentVm | undefined,
): ActivityOpsDeps {
	const mock = process.env.NEO_AGENT_MOCK === "1";
	return {
		activity:
			mock && docker
				? createMockActivity({
						docker,
						vm: vm ?? createMockVm(),
						secondBox: true,
					})
				: createRealActivity(),
		metrics: mock ? createMockMetrics() : createRealMetrics(),
		hardware: mock ? createMockHardware() : createHardwareDriver(),
		docker,
		...(mock ? {} : { dockerThere }),
		vm,
		helper,
		threads: availableParallelism,
		uptime,
		now: Date.now,
		monotonic: () => performance.now(),
	};
}

export async function createFullOps(release: string) {
	const wall = await neoEnv("NEO_COMPOSE_WALL");
	const docker = await dockerDriver(wall);
	// a dev-mode box counts what its mocks do, never the machine the dev server runs on
	const mockActivity =
		process.env.NEO_AGENT_MOCK === "1" && docker
			? createMockActivity({ docker, vm: createMockVm() })
			: null;
	const vm = vmDriver();
	return createAgentOps({
		activity: activityDeps(docker, vm),
		diskCounters: mockActivity
			? () => mockActivity.diskCounters()
			: () => readDiskCounters(),
		opsFacts:
			process.env.NEO_AGENT_MOCK === "1"
				? createMockOpsFacts({ role: "worker" })
				: () => readOpsFacts("worker"),
		info: () =>
			readBoxInfo({
				...realInfoSources,
				docker: async () =>
					process.env.NEO_AGENT_MOCK === "1"
						? MOCK_DOCKER
						: await readBoxDocker(await neoEnv("NEO_DOCKER")),
			}),
		now: Date.now,
		loginUser,
		vm,
		// a dev-mode box is one mock in one process: no lock files
		...(process.env.NEO_AGENT_MOCK === "1"
			? { volumeLocks: memoryLocks() }
			: {}),
		layers: layerDeps(),
		docker,
		stacks: stackDeps(docker, wall),
		sweepLogins: async () => {
			const dir = loginDir();
			if (dir) await removeLeftLogins(dir);
		},
		dockerHere: process.env.NEO_AGENT_MOCK === "1" ? undefined : dockerSocket,
		containerShell:
			process.env.NEO_AGENT_MOCK === "1"
				? localShellSpawner()
				: dockerShellSpawner(),
		helper,
		release: defaultReleaseOpsDeps(() => release, helper),
	});
}
