import {
	BoxConnection,
	type BoxConnectionTiming,
	type BoxSession,
	type BoxState,
	createMockVm,
	createRemoteVm,
	type MockVm,
	type RemoteVmDriver,
} from "@neo/host";
import { AgentHello, type BoxId } from "@neo/shared";
import { inProcessTransport } from "./in-process.js";
import { createAgentOps, hashMachineId } from "./ops.js";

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
	/** Makes the transport fail to open sessions (the box is away) or work again. */
	setAway(away: boolean): void;
	stop(): Promise<void>;
}

export async function startTestBox(
	o: {
		id?: BoxId;
		name?: string;
		vm?: MockVm;
		/** The driver for work on files of this box (default: a mock of its own). */
		local?: Pick<MockVm, "convertImage" | "describeImage">;
		consoleDir?: string;
		release?: string;
	} = {},
): Promise<TestBox> {
	const vm = o.vm ?? createMockVm();
	const release = o.release ?? TEST_RELEASE;
	const id = o.id ?? "box-00000b02";
	let away = false;
	const open = new Set<BoxSession>();
	const inner = inProcessTransport({
		ops: () =>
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
				}),
				now: Date.now,
				vm,
			}),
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
		timing: FAST,
	});
	const online = new Promise<void>((resolve) => {
		const off = connection.onState((state: BoxState) => {
			if (state.link === "online") {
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
	return {
		id,
		vm,
		connection,
		driver,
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
