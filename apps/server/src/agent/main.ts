import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { hostname } from "node:os";
import {
	createMockDocker,
	createMockHelper,
	createMockVm,
	createRealDocker,
	createRealHelper,
	createRealVm,
	type DockerDriver,
	dockerShellSpawner,
	localShellSpawner,
} from "@neo/host";
import { AgentHello, type HelperOp } from "@neo/shared";
import {
	readRunningRelease,
	releaseRootOfModule,
} from "../updates/releases.js";
import { MOCK_DOCKER, readBoxDocker } from "./docker-info.js";
import {
	type AgentHelper,
	createAgentOps,
	hashMachineId,
	readBoxInfo,
	realInfoSources,
} from "./ops.js";
import { defaultReleaseOpsDeps } from "./release-ops.js";
import type { AgentVm } from "./safe-write.js";
import { runAgentSession } from "./session.js";

/**
 * neo-agent: what box 1 runs on a box through ssh. The box's sshd forces this program for box 1's control key, as the user `neo`,
 * one process per session; box 1's protocol lines arrive on stdin and the answers leave on stdout (src/agent/session.ts). Nothing
 * here listens on a port, and nothing but the table of operations in @neo/shared can be asked of it. stderr is for diagnostics:
 * never an argument, a result or the message of an error.
 *
 * NEO_AGENT_RELEASE, NEO_AGENT_MACHINE_ID and NEO_AGENT_LOGIN_USER exist for tests and dev mode, where the agent runs as a local child process (with
 * NEO_AGENT_MOCK=1 it asks the mock helper instead of neo-helper).
 */

const log = (line: string): void => {
	process.stderr.write(`neo-agent: ${line}\n`);
};

async function machineId(): Promise<string> {
	const fromEnv = process.env.NEO_AGENT_MACHINE_ID;
	if (fromEnv) return fromEnv;
	try {
		return (await readFile("/etc/machine-id", "utf8")).trim();
	} catch {
		return hostname();
	}
}

/** A value of neo.env (root's file, readable by the group of neo; the installer wrote it). */
async function neoEnv(key: string): Promise<string | null> {
	try {
		const text = (await readFile("/etc/neo/neo.env", "utf8")).slice(0, 65536);
		const line = text.split("\n").find((l) => l.startsWith(`${key}=`));
		return line ? line.slice(key.length + 1).trim() : null;
	} catch {
		return null;
	}
}

/** The account of box 1's terminal. */
const loginUser = async (): Promise<string | null> =>
	process.env.NEO_AGENT_LOGIN_USER || (await neoEnv("NEO_LOGIN_USER"));

/** The helper client is made when a helper operation is asked for (the allow-list is `AGENT_HELPER_OPS`). */
const helper: AgentHelper = {
	async call(op, args, opts) {
		// NEO_AGENT_MOCK is for dev mode (NEO_MOCK_BOX=1), where this agent runs as a child of the mock host: no neo-helper there
		const client =
			process.env.NEO_AGENT_MOCK === "1"
				? createMockHelper()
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
 * Docker of this box: its own CLI, unless the owner left Docker out of the box (NEO_DOCKER=0) or none runs here; a mock for a
 * dev-mode box (NEO_AGENT_MOCK=1). A registry login of a pull is written below the session's runtime folder (in memory) when
 * there is one.
 */
async function dockerDriver(): Promise<DockerDriver | undefined> {
	if (process.env.NEO_AGENT_MOCK === "1")
		return createMockDocker({ seed: "box-2" });
	if ((await neoEnv("NEO_DOCKER")) === "0") return undefined;
	if (!existsSync("/run/docker.sock")) return undefined;
	const runtime = process.env.XDG_RUNTIME_DIR;
	return createRealDocker(runtime ? { tmpDir: runtime } : {});
}

async function main(): Promise<number> {
	const release =
		process.env.NEO_AGENT_RELEASE ??
		readRunningRelease(releaseRootOfModule(), "0.0.0", "/nonexistent").version;
	const hello = AgentHello.parse({
		v: 1,
		release,
		machineId: hashMachineId(await machineId()),
		role: "worker",
	});
	process.stdout.on("error", () => {
		// box 1 is gone; the session notices through its own listener
	});
	const end = await runAgentSession({
		input: process.stdin,
		output: process.stdout,
		hello,
		ops: createAgentOps({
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
			vm: vmDriver(),
			docker: await dockerDriver(),
			containerShell:
				process.env.NEO_AGENT_MOCK === "1"
					? localShellSpawner()
					: dockerShellSpawner(),
			helper,
			release: defaultReleaseOpsDeps(() => release, helper),
		}),
		log,
	});
	// everything written is out before the process leaves
	await new Promise<void>((resolve) =>
		process.stdout.write("", () => resolve()),
	);
	return end.code;
}

main().then(
	(code) => process.exit(code),
	(error: unknown) => {
		log(`failed (${error instanceof Error ? error.name : typeof error})`);
		process.exit(1);
	},
);
