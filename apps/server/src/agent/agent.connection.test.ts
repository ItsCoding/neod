import { existsSync } from "node:fs";
import { Duplex, PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import {
	BoxConnection,
	type BoxSession,
	type BoxTransport,
	localTransport,
} from "@neo/host/box";
import { type AgentHello, type AgentOpTable, BoxInfo } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { z } from "zod";
import { type BoxInfoSources, createAgentOps, readBoxInfo } from "./ops.js";
import { runAgentSession } from "./session.js";

// The real agent (session.ts and ops.ts) against the real BoxConnection, with no process and no ssh in between: each session is
// a pair of in-memory streams. What the two halves each test on their own is here tested together.

const sources: BoxInfoSources = {
	readFile: async () => {
		throw new Error("none");
	},
	hostName: () => "box-2",
	kernel: () => "6.12.0",
	uptime: () => 10,
	threads: () => 2,
	totalMemory: () => 4_000_000_000,
	diskFree: async () => 50_000_000_000,
	interfaces: () => ({}),
};

function inMemory(release: string): BoxTransport {
	const hello: AgentHello = {
		v: 1,
		release,
		machineId: "0123456789abcdef0123456789abcdef",
		role: "worker",
	};
	return {
		open(): BoxSession {
			const toAgent = new PassThrough();
			const fromAgent = new PassThrough();
			const stream = new Duplex({
				read() {
					fromAgent.resume();
				},
				write(chunk, _encoding, callback) {
					toAgent.write(chunk, (error) => callback(error ?? undefined));
				},
				final(callback) {
					toAgent.end(() => callback());
				},
				destroy(error, callback) {
					fromAgent.destroy();
					toAgent.destroy();
					callback(error);
				},
			});
			fromAgent.on("data", (chunk: Buffer) => {
				if (!stream.push(chunk)) fromAgent.pause();
			});
			fromAgent.on("end", () => stream.push(null));
			const done = runAgentSession({
				input: toAgent,
				output: fromAgent,
				hello,
				ops: createAgentOps({
					info: () => readBoxInfo(sources),
					now: Date.now,
				}),
				log: () => {},
			}).then((end) => {
				fromAgent.end();
				return { code: end.code };
			});
			return {
				stream,
				stderr: new PassThrough(),
				done,
				kill() {
					stream.destroy();
				},
			};
		},
	};
}

const open: BoxConnection[] = [];
afterEach(async () => {
	await Promise.all(open.splice(0).map((c) => c.stop()));
});

async function online(
	transport: BoxTransport,
	release = "2026.12.20-1",
): Promise<BoxConnection> {
	const connection = new BoxConnection({
		name: "box-2",
		release,
		transport,
		timing: { reconnectMs: [20], pingIntervalMs: 100 },
	});
	open.push(connection);
	connection.start();
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("never online")), 5000);
		const off = connection.onState((s) => {
			if (s.link !== "online" && s.link !== "mismatch") return;
			clearTimeout(timer);
			off();
			resolve();
		});
		if (connection.state.link === "online") resolve();
	});
	return connection;
}

describe("the agent behind a BoxConnection", () => {
	test("box.ping and box.info are answered and pass the schemas on both sides", async () => {
		const connection = await online(inMemory("2026.12.20-1"));
		expect(connection.state.link).toBe("online");
		expect((await connection.request("box.ping", {})).t).toBeGreaterThan(0);
		const info = await connection.request("box.info", {});
		expect(BoxInfo.safeParse(info).success).toBe(true);
		expect(info).toMatchObject({ hostName: "box-2", threads: 2 });
	});

	test("helper.call is refused for every operation while the allow-list is empty", async () => {
		const connection = await online(inMemory("2026.12.20-1"));
		await expect(
			connection.call("helper.call", { op: "power.read", args: {} }, {}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	test("another release is a mismatch that still answers the core operations", async () => {
		const connection = await online(inMemory("2026.12.19-3"));
		expect(connection.state.link).toBe("mismatch");
		expect(connection.state.release).toBe("2026.12.19-3");
		await expect(connection.request("box.info", {})).resolves.toBeDefined();
		await expect(
			connection.call("helper.call", { op: "x", args: {} }, {}),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	test("the pings keep the session alive", async () => {
		const connection = await online(inMemory("2026.12.20-1"));
		await new Promise((r) => setTimeout(r, 450));
		expect(connection.state.link).toBe("online");
	});
});

// The built agent as a child process, as dev mode runs it. `tsc -b` (pnpm check) builds it first.
const built = fileURLToPath(
	new URL("../../dist/agent/main.js", import.meta.url),
);

describe.skipIf(!existsSync(built))(
	"the built agent as a child process",
	() => {
		test("says hello with the release of its environment and answers box.info", async () => {
			const connection = await online(
				localTransport({
					entry: built,
					env: {
						NEO_AGENT_RELEASE: "9.9.9",
						NEO_AGENT_MACHINE_ID: "not-a-real-machine-id",
					},
				}),
				"9.9.9",
			);
			expect(connection.state.release).toBe("9.9.9");
			const info = await connection.request("box.info", {});
			expect(BoxInfo.safeParse(info).success).toBe(true);
			expect((await connection.request("box.ping", {})).t).toBeGreaterThan(0);
			await connection.stop();
		});

		test("closing the connection ends the process", async () => {
			const transport = localTransport({
				entry: built,
				env: { NEO_AGENT_RELEASE: "9.9.9", NEO_AGENT_MACHINE_ID: "x" },
			});
			const session = transport.open();
			session.stderr.resume();
			session.stream.end();
			expect(await session.done).toEqual({ code: 0 });
		});
	},
);

// Operations that return nothing, through a real child process: JSON drops an `undefined` result, and box 1's strict schemas need
// the `result` key, so the agent must answer `null`. The real operations all answer something, hence the fixture with its own table.
const builtSession = fileURLToPath(
	new URL("../../dist/agent/session.js", import.meta.url),
);
const voidAgent = fileURLToPath(
	new URL("./__fixtures__/void-agent.mjs", import.meta.url),
);
const voidOps = {
	"t.void": { args: z.strictObject({}), result: z.unknown() },
	"t.voidcall": {
		mode: "call",
		args: z.strictObject({}),
		result: z.unknown(),
		progress: z.unknown(),
	},
	"t.voidstream": {
		mode: "stream",
		args: z.strictObject({}),
		result: z.unknown(),
	},
} as const satisfies AgentOpTable;

describe.skipIf(!existsSync(builtSession))(
	"an operation that returns nothing, through a child process",
	() => {
		const connect = async (): Promise<BoxConnection<typeof voidOps>> => {
			const connection = new BoxConnection({
				name: "box-2",
				release: "9.9.9",
				transport: localTransport({ entry: voidAgent, env: {} }),
				ops: voidOps,
				timing: { reconnectMs: [20], pingIntervalMs: 100 },
			});
			open.push(connection as unknown as BoxConnection);
			connection.start();
			await new Promise<void>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error("never online")), 5000);
				const off = connection.onState((s) => {
					if (s.link !== "online") return;
					clearTimeout(timer);
					off();
					resolve();
				});
				if (connection.state.link === "online") resolve();
			});
			return connection;
		};

		test("a request is answered and the link stays up", async () => {
			const connection = await connect();
			await expect(connection.request("t.void", {})).resolves.toBeNull();
			await expect(connection.request("t.void", {})).resolves.toBeNull();
			expect(connection.state.link).toBe("online");
		});

		test("a call with an empty progress line is answered", async () => {
			const connection = await connect();
			const progress: unknown[] = [];
			await expect(
				connection.call(
					"t.voidcall",
					{},
					{ onProgress: (p) => progress.push(p) },
				),
			).resolves.toBeNull();
			expect(progress).toEqual([null]);
			expect(connection.state.link).toBe("online");
		});

		test("a stream that starts with no result is opened", async () => {
			const connection = await connect();
			const stream = await connection.stream("t.voidstream", {});
			const chunks: Buffer[] = [];
			for await (const chunk of stream) chunks.push(chunk as Buffer);
			expect(Buffer.concat(chunks).toString()).toBe("done\n");
			expect(connection.state.link).toBe("online");
		});
	},
);
