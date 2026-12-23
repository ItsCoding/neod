import { readFile } from "node:fs/promises";
import { hostname } from "node:os";
import {
	AgentHello,
	type AgentOpen,
	type AgentOpTable,
} from "@neo/shared/agent-wire";
import {
	readVersionFile,
	releaseRootOfModule,
} from "../updates/running-version.js";
import {
	dockerThere,
	hashMachineId,
	keepSweepingLogins,
	loginDir,
	removeLeftLogins,
} from "./box-env.js";
import { type AgentOps, runAgentSession } from "./session.js";

/**
 * neo-agent: what box 1 runs on a box through ssh. The box's sshd forces this program for box 1's control key, as the user `neo`,
 * one process per session; box 1's protocol lines arrive on stdin and the answers leave on stdout (src/agent/session.ts). Nothing
 * here listens on a port, and nothing but the table of operations in @neo/shared can be asked of it. stderr is for diagnostics:
 * never an argument, a result or the message of an error.
 *
 * A process is one session, and a box runs one for every log view and shell that is open: what a session does not need is not
 * loaded (the drivers come in after the first line of box 1 has said what the session is for), so keep the imports above light.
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

/** A log stream or a shell: it runs as long as somebody looks, with only what it needs (./stream-ops.ts). */
async function streamOps(): Promise<AgentOps<AgentOpTable>> {
	const { createDockerStreams, dockerShellSpawner } = await import(
		"@neo/host/agent-streams"
	);
	const { DOCKER_OPS } = await import("@neo/shared/box-docker");
	const { createDockerStreamHandlers } = await import("./stream-ops.js");
	return {
		defs: {
			"docker.logs": DOCKER_OPS["docker.logs"],
			"docker.shell": DOCKER_OPS["docker.shell"],
		},
		handlers: createDockerStreamHandlers({
			...((await dockerThere()) ? { docker: createDockerStreams() } : {}),
			shell: dockerShellSpawner(),
		}) as unknown as AgentOps<AgentOpTable>["handlers"],
	};
}

async function opsFor(
	opened: AgentOpen,
	release: string,
): Promise<AgentOps<AgentOpTable>> {
	const logins = opened.kind === "control" ? loginDir() : null;
	if (logins) {
		await removeLeftLogins(logins);
		keepSweepingLogins(logins);
	}
	// a dev-mode box (NEO_AGENT_MOCK=1) has one mock behind all of its operations
	if (
		opened.kind === "stream" &&
		(opened.op === "docker.logs" || opened.op === "docker.shell") &&
		process.env.NEO_AGENT_MOCK !== "1"
	)
		return await streamOps();
	const { createFullOps } = await import("./full-ops.js");
	return (await createFullOps(release)) as unknown as AgentOps<AgentOpTable>;
}

async function main(): Promise<number> {
	const release =
		process.env.NEO_AGENT_RELEASE ??
		readVersionFile(releaseRootOfModule(), "0.0.0");
	const hello = AgentHello.parse({
		v: 1,
		release,
		machineId: hashMachineId(await machineId()),
		role: "worker",
	});
	process.stdout.on("error", () => {
		// box 1 is gone; the session notices through its own listener
	});
	const end = await runAgentSession<AgentOpTable>({
		input: process.stdin,
		output: process.stdout,
		hello,
		ops: (opened) => opsFor(opened, release),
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
