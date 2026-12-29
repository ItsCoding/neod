import {
	BoxConnection,
	type BoxConnectionTiming,
	type BoxSession,
	type BoxState,
	type CompositeVm,
	connectionLink,
	createBoxHelper,
	createCompositeVm,
	createMockDocker,
	createMockVm,
	createRemoteDocker,
	createRemoteVm,
	type DockerDriver,
	type HelperClient,
	localShellSpawner,
	type MockVm,
	type RemoteDockerDriver,
	type RemoteVmDriver,
} from "@neo/host";
import { type AGENT_OPS, AgentHello, type BoxId } from "@neo/shared";
import type { ActivityOpsDeps } from "./activity-ops.js";
import { inProcessTransport } from "./in-process.js";
import type { LayerOpsDeps } from "./layer-ops.js";
import { type AgentHelper, createAgentOps, hashMachineId } from "./ops.js";
import type { AgentOps } from "./session.js";
import type { StackOpsDeps } from "./stack-ops.js";
import { memoryLocks, type VolumeLocks } from "./volume-locks.js";

// A box for tests: the real agent (session, schemas, `vm.*` operations) in the same process behind a pipe, a mock host's VM driver
// behind it, and box 1's `BoxConnection` and `RemoteVmDriver` in front. Nothing leaves the process and no ssh is used.

export const TEST_RELEASE = "1.0.0-test";

const FAST: Partial<BoxConnectionTiming> = {
	reconnectMs: [20, 50, 100],
	pingIntervalMs: 60_000,
	pingDeadMs: 120_000,
};

export interface TestBox {
	id: BoxId;
	/** The mock host's VM driver the agent answers with (what a test seeds and reads). */
	vm: MockVm;
	connection: BoxConnection;
	driver: RemoteVmDriver;
	/** The box's own Docker behind the agent (what a test seeds and reads), and box 1's driver for it. */
	docker: DockerDriver;
	remoteDocker: RemoteDockerDriver;
	/** Box 1's helper for this box (what a job on a machine of the box calls). */
	helper: HelperClient;
	/** Makes the transport fail to open sessions (the box is away) or work again. */
	setAway(away: boolean): void;
	stop(): Promise<void>;
}

export async function startTestBox(
	o: {
		id?: BoxId;
		name?: string;
		vm?: MockVm;
		/** The box's neo-helper (what the agent passes `helper.call` and the firmware operations to). */
		helper?: AgentHelper;
		/** The driver for work on files of this box (default: a mock of its own). */
		local?: Pick<MockVm, "convertImage" | "describeImage">;
		consoleDir?: string;
		release?: string;
		/** The box's Docker (default: a second box's mock). */
		docker?: DockerDriver;
		stacks?: StackOpsDeps;
		/** The units that hold backup layers on the box (`layers-rig.ts`); without them the box offers no direct backups. */
		layers?: LayerOpsDeps;
		/** The box's volume locks (default: its own, in this process). */
		volumeLocks?: VolumeLocks;
		/** Box 1's redactor of the box's log lines. */
		redact?: (text: string) => string;
		/** How long box 1 waits for the box to answer a log stream. */
		answerMs?: number;
		/** Box 1's timing of this connection, over the quick one of the tests (pings for a test that watches them). */
		timing?: Partial<BoxConnectionTiming>;
		/** The drivers behind `activity.read`; without them the box says the values are not available. */
		activity?: ActivityOpsDeps;
		/** Changes what the agent answers with (a box that was taken over). */
		agentOps?: (real: AgentOps<typeof AGENT_OPS>) => AgentOps<typeof AGENT_OPS>;
	} = {},
): Promise<TestBox> {
	const docker = o.docker ?? createMockDocker({ seed: "box-2" });
	const changed = o.agentOps ?? ((real: AgentOps<typeof AGENT_OPS>) => real);
	const vm = o.vm ?? createMockVm();
	const release = o.release ?? TEST_RELEASE;
	const id = o.id ?? "box-00000b02";
	// one for every session, as the lock files of a box are
	const volumeLocks = o.volumeLocks ?? memoryLocks();
	let away = false;
	const open = new Set<BoxSession>();
	const inner = inProcessTransport({
		ops: () =>
			changed(
				createAgentOps({
					info: async () => ({
						hostName: "box-2",
						os: "Debian GNU/Linux 13 (trixie)",
						kernel: "6.12.0",
						uptimeSeconds: 1,
						threads: 4,
						memoryBytes: 1,
						diskFreeBytes: 1,
						mac: null,
						address: null,
						docker: null,
					}),
					now: Date.now,
					vm,
					helper: o.helper,
					docker,
					stacks: o.stacks,
					activity: o.activity,
					layers: o.layers,
					volumeLocks,
					containerShell: localShellSpawner(),
				}),
			),
		hello: () =>
			AgentHello.parse({
				v: 1,
				release,
				machineId: hashMachineId(`test-${id}`),
				role: "worker",
			}),
	});
	const connection = new BoxConnection({
		name: o.name ?? "box-2",
		release: TEST_RELEASE,
		transport: {
			open() {
				if (away) throw new Error("away");
				const session = inner.open();
				open.add(session);
				void session.done.then(() => open.delete(session));
				return session;
			},
		},
		timing: { ...FAST, ...o.timing },
	});
	const online = new Promise<void>((resolve) => {
		const off = connection.onState((state: BoxState) => {
			if (state.link === "online" || state.link === "mismatch") {
				off();
				resolve();
			}
		});
	});
	connection.start();
	await online;
	const driver = createRemoteVm({
		connection,
		box: id,
		local: o.local ?? createMockVm(),
		consoleDir: o.consoleDir,
	});
	const remoteDocker = createRemoteDocker({
		connection,
		box: id,
		name: o.name ?? "box-2",
		redact: o.redact,
		answerMs: o.answerMs,
	});
	return {
		id,
		vm,
		connection,
		driver,
		docker,
		remoteDocker,
		helper: createBoxHelper(connection),
		setAway(value) {
			away = value;
			if (value) for (const session of [...open]) session.kill();
		},
		async stop() {
			await driver.dispose();
			await connection.stop();
		},
	};
}

const MIB = 2 ** 20;

/** A mock VM with none of the click dummy's machines (box 2 has its own). */
export async function emptyMockVm(poolBytes?: number): Promise<MockVm> {
	const vm = createMockVm({ poolBytes });
	for (const m of await vm.list()) {
		await vm.power(m.name, "forceOff").catch(() => undefined);
		await vm.deleteMachine(m.name, { deleteDisks: true });
	}
	return vm;
}

/** A stopped machine with one qcow2 disk in `neo-vms`, defined on `vm`. */
export async function addMachine(vm: MockVm, name: string): Promise<void> {
	const { minimalSpec } = await import(
		"../../../../packages/host/src/contract/vm.contract.js"
	);
	const caps = await vm.capabilities();
	await vm.createVolume("neo-vms", `${name}-disk0.qcow2`, 64 * MIB, "qcow2");
	const spec = minimalSpec(name, caps);
	await vm.define({
		...spec,
		disks: spec.disks.map((d) => ({ ...d, volume: `${name}-disk0.qcow2` })),
	});
}

export interface TestHost {
	/** Box 1's own mock VM driver. */
	local: MockVm;
	/** What the callers hold as `host.vm`: box 1's driver and box 2 behind the agent. */
	composite: CompositeVm;
	box: TestBox;
	stop(): Promise<void>;
}

/** Box 1's mock VM plus one box behind the real agent, merged in a composite driver; box 2 holds `names` and nothing else. */
export async function startTestHost(
	names: string[] = [],
	boxPoolBytes?: number,
	helper?: AgentHelper,
	/** More of the box, built over its VM (layer units, an agent without some operations). */
	more?: (vm: MockVm) => Parameters<typeof startTestBox>[0],
): Promise<TestHost> {
	const vm = await emptyMockVm(boxPoolBytes);
	for (const name of names) await addMachine(vm, name);
	const box = await startTestBox({ vm, helper, ...more?.(vm) });
	const local = createMockVm();
	const composite = createCompositeVm({ local });
	composite.attach(
		box.id,
		box.driver,
		connectionLink(box.connection, "box-2"),
		box.helper,
	);
	return { local, composite, box, stop: () => box.stop() };
}
