import { availableParallelism } from "node:os";
import { dirname } from "node:path";
import {
	createMockActivity,
	createMockHardware,
	createMockHelper,
	createMockMetrics,
	createMockServices,
	type DockerDriver,
	localShellSpawner,
	localTransport,
	type MockOpsEvent,
} from "@neo/host";
import { AgentHello, type HelperOp, NeoError } from "@neo/shared";
import { MOCK_DOCKER } from "../agent/docker-info.js";
import { inProcessTransport } from "../agent/in-process.js";
import {
	type AgentHelper,
	createAgentOps,
	hashMachineId,
	readBoxInfo,
	realInfoSources,
} from "../agent/ops.js";
import type { AgentVm } from "../agent/safe-write.js";
import { testStacks } from "../agent/stacks-rig.js";
import { memoryLocks } from "../agent/volume-locks.js";
import type { SecretStore } from "../secrets/store.js";
import { makeBoxKeys, saveBoxKeys } from "./keys.js";
import type { BoxServiceDeps } from "./service.js";
import type { BoxStore } from "./store.js";

// A second box for the dev loop (`NEO_MOCK_BOX=1` on the mock host): the real agent with the mock helper behind it, and one box row for
// it is stored when there is none. Nothing leaves the machine and no ssh is used. It is the only box of a dev server: removing it brings
// it back at the next start. With a `vm` (the mock host's VM driver of the box) the agent runs inside this process, so the machines of the
// box keep their state from one session to the next (its `docker` too); without one it is a child process, as in phase 1.

export const MOCK_BOX_ID = "box-00000b02";
const MOCK_MACHINE = "mock-box-2";

/** A real host key's shape, for a box that is reached without ssh (the pin is never used). */
const MOCK_HOST_KEY =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockBoxHostKeyMockBoxHostKeyMockBoxHost00";

/** The mock helper behind the agent: made when an operation is asked for, as in agent/main.ts. */
const mockHelper: AgentHelper = {
	async call(op, args, opts) {
		const helper = createMockHelper({ secondBox: true });
		return await helper.call(op as HelperOp, args as never, {
			signal: opts.signal,
			onProgress: opts.onProgress as never,
		});
	},
};

/**
 * The mock helper of the box that runs inside the dev server: one for as long as the server runs, so that the UEFI and TPM state a move
 * stages on this box is still there when the move commits it (a helper made per call forgets what was staged).
 */
function lastingMockHelper(onOps: (event: MockOpsEvent) => void): AgentHelper {
	const helper = createMockHelper({ secondBox: true, onOps });
	return {
		call: (op, args, opts) =>
			helper.call(op as HelperOp, args as never, {
				signal: opts.signal,
				onProgress: opts.onProgress as never,
			}),
	};
}

export function mockTransportFor(o: {
	entry: string;
	release: string;
	vm?: AgentVm;
	docker?: DockerDriver;
	/** This server's stacks folder: with it the mock box takes apps, its units run inside this process. */
	stackProjects?: string | undefined;
	/** The box never answers: its drives page shows what it said before (`NEO_MOCK_DRIVE_HEALTH=boxoff`). */
	offline?: boolean | undefined;
}): NonNullable<BoxServiceDeps["transportFor"]> {
	if (o.offline)
		return () => ({
			open() {
				throw new NeoError("UNAVAILABLE", "box-2 is offline");
			},
		});
	if (o.vm) {
		const vm = o.vm;
		const services = createMockServices({ role: "worker" });
		const helper = lastingMockHelper(services.on);
		// one for every session, as the lock files of a box are
		const volumeLocks = memoryLocks();
		const stacks =
			o.docker && o.stackProjects
				? testStacks({
						docker: o.docker,
						projects: o.stackProjects,
						// the dev loop removes that folder when it ends
						base: dirname(o.stackProjects),
					}).deps
				: undefined;
		// the box's own counters of disk use: its mock containers and machines
		const activity = o.docker
			? createMockActivity({ docker: o.docker, vm, secondBox: true })
			: undefined;
		const hardware = createMockHardware();
		const metrics = createMockMetrics();
		const opsFacts = services.facts;
		const started = Date.now();
		const transport = inProcessTransport({
			ops: () =>
				createAgentOps({
					...(activity
						? {
								diskCounters: () => activity.diskCounters(),
								activity: {
									activity,
									metrics,
									hardware,
									docker: o.docker,
									vm,
									helper,
									threads: availableParallelism,
									// twelve days, as the other counters of the mock box say
									uptime: () => 12 * 86_400 + (Date.now() - started) / 1000,
									now: Date.now,
									monotonic: () => performance.now(),
								},
							}
						: {}),
					info: () =>
						readBoxInfo({
							...realInfoSources,
							docker: async () => MOCK_DOCKER,
						}),
					opsFacts,
					now: Date.now,
					// the account the terminal of the mock box opens as (the mock terminal runs a local shell)
					loginUser: async () => "user",
					helper,
					vm,
					volumeLocks,
					docker: o.docker,
					stacks,
					containerShell: localShellSpawner(),
				}),
			hello: () =>
				AgentHello.parse({
					v: 1,
					release: o.release,
					machineId: hashMachineId(MOCK_MACHINE),
					role: "worker",
				}),
		});
		return () => transport;
	}
	const transport = localTransport({
		entry: o.entry,
		env: {
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			NEO_AGENT_MOCK: "1",
			NEO_AGENT_RELEASE: o.release,
			NEO_AGENT_MACHINE_ID: MOCK_MACHINE,
			// the account the terminal of the mock box opens as (the mock terminal runs a local shell)
			NEO_AGENT_LOGIN_USER: "user",
		},
	});
	return () => transport;
}

/** Stores the mock box (and a key pair nobody uses) when no box is stored yet. */
export function seedMockBox(
	store: BoxStore,
	secrets: SecretStore,
	now: number,
): void {
	if (store.list().length > 0) return;
	saveBoxKeys(secrets, MOCK_BOX_ID, makeBoxKeys());
	store.insert({
		id: MOCK_BOX_ID,
		name: "box-2",
		color: "teal",
		address: "127.0.0.1",
		port: 22,
		hostKey: MOCK_HOST_KEY,
		machineId: hashMachineId(MOCK_MACHINE),
		mac: null,
		release: null,
		terminalEnabled: true,
		createdAt: now,
		lastSeenAt: null,
	});
}
