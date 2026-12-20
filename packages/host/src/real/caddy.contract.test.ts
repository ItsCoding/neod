import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { runGatewayContract } from "../contract/gateway.contract.js";
import type { HostExec } from "../ports.js";
import { createRealCaddy } from "./caddy.js";

// The real client against a fake admin API on a unix socket, which behaves like Caddy's where it matters: /load takes a
// JSON body, /config/ returns the last one, and a /load whose text equals the running one is a no-op unless the request
// says must-revalidate.
interface Fake {
	server: Server;
	socket: string;
	loads: Array<{ force: boolean; body: string }>;
	reply: { status: number; body: string } | null;
}

const dir = mkdtempSync(join(tmpdir(), "neo-fake-caddy-"));
let fake: Fake;

const exec: HostExec = async () => ({
	code: 0,
	stdout: "v2.11.8 h1:abc=\n",
	stderr: "",
});

beforeAll(async () => {
	let current = "{}";
	const socket = join(dir, "admin.sock");
	const loads: Fake["loads"] = [];
	const state: Fake = {
		server: createServer((req, res) => {
			let body = "";
			req.on("data", (c) => {
				body += c;
			});
			req.on("end", () => {
				if (state.reply) {
					res.writeHead(state.reply.status).end(state.reply.body);
					return;
				}
				if (req.method === "POST" && req.url === "/load") {
					loads.push({
						force: req.headers["cache-control"] === "must-revalidate",
						body,
					});
					current = body;
					res.writeHead(200).end();
					return;
				}
				if (req.method === "GET" && req.url === "/config/") {
					res
						.writeHead(200, { "content-type": "application/json" })
						.end(current);
					return;
				}
				if (req.method === "GET" && req.url === "/reverse_proxy/upstreams") {
					res
						.writeHead(200, { "content-type": "application/json" })
						.end('[{"address":"10.0.0.2:80","num_requests":2,"fails":0},{}]');
					return;
				}
				res.writeHead(404).end();
			});
		}),
		socket,
		loads,
		reply: null,
	};
	await new Promise<void>((resolve) => state.server.listen(socket, resolve));
	fake = state;
});

afterAll(() => {
	fake.server.close();
	rmSync(dir, { recursive: true, force: true });
});

runGatewayContract("real client, fake admin socket", {
	up: () => createRealCaddy({ socket: fake.socket, exec }),
	down: () => createRealCaddy({ socket: join(dir, "missing.sock"), exec }),
});

describe("createRealCaddy", () => {
	test("upstreams are the addresses with their requests in flight; an entry without them is left out", async () => {
		const caddy = createRealCaddy({ socket: fake.socket, exec });
		expect(await caddy.upstreams()).toEqual([
			{ address: "10.0.0.2:80", requests: 2 },
		]);
	});

	test("force sends Cache-Control: must-revalidate, a plain load does not", async () => {
		const caddy = createRealCaddy({ socket: fake.socket, exec });
		fake.loads.length = 0;
		await caddy.load({ a: 1 });
		await caddy.load({ a: 1 }, { force: true });
		expect(fake.loads.map((l) => l.force)).toEqual([false, true]);
		expect(JSON.parse(fake.loads[0]?.body ?? "")).toEqual({ a: 1 });
	});

	test("the version is the first word of `caddy version`, asked once", async () => {
		let calls = 0;
		const caddy = createRealCaddy({
			socket: fake.socket,
			exec: async (file, args) => {
				calls++;
				expect([file, args]).toEqual(["/opt/neo/caddy/caddy", ["version"]]);
				return { code: 0, stdout: "v2.11.8 h1:abc=\n", stderr: "" };
			},
		});
		expect(await caddy.ping()).toEqual({ version: "v2.11.8" });
		await caddy.ping();
		expect(calls).toBe(1);
	});

	test("an unreadable or odd version is unknown, and the ping still works", async () => {
		const broken = createRealCaddy({
			socket: fake.socket,
			exec: async () => {
				throw new Error("not installed");
			},
		});
		expect(await broken.ping()).toEqual({ version: "unknown" });
		const odd = createRealCaddy({
			socket: fake.socket,
			exec: async () => ({ code: 0, stdout: "evil; rm -rf /\n", stderr: "" }),
		});
		expect(await odd.ping()).toEqual({ version: "unknown" });
	});

	test("a configuration Caddy refuses is an error with Caddy's reason on one line", async () => {
		const caddy = createRealCaddy({ socket: fake.socket, exec });
		fake.reply = {
			status: 400,
			body: '{"error":"loading new config:\\nunknown field \\"x\\""}',
		};
		try {
			const error = await caddy.load({ x: 1 }).catch((e: unknown) => e);
			expect(error).toMatchObject({ code: "INTERNAL" });
			expect((error as Error).message).toContain(
				"Caddy refused the configuration (400)",
			);
			expect((error as Error).message).not.toContain("\n");
		} finally {
			fake.reply = null;
		}
	});

	test("an answer that is not a JSON object is UNAVAILABLE", async () => {
		const caddy = createRealCaddy({ socket: fake.socket, exec });
		fake.reply = { status: 200, body: "<html>" };
		try {
			await expect(caddy.config()).rejects.toMatchObject({
				code: "UNAVAILABLE",
			});
		} finally {
			fake.reply = null;
		}
	});

	test("a socket nobody answers on is a short message that says where to look", async () => {
		const caddy = createRealCaddy({ socket: join(dir, "missing.sock"), exec });
		await expect(caddy.ping()).rejects.toThrow(
			/sudo systemctl status neo-caddy/,
		);
	});
});
