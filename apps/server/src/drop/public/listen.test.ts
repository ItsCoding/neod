import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { listenTargetOf } from "../../listen-fd.js";
import { startPublic } from "./test-support.js";

const PORT = "NEO_DROP_PUBLIC_PORT";

describe("where the public service listens", () => {
	test("the socket systemd passes, when it is for this process and is exactly one", () => {
		expect(
			listenTargetOf({ LISTEN_FDS: "1", LISTEN_PID: "42" }, 42, PORT),
		).toEqual({
			kind: "fd",
			fd: 3,
		});
	});

	test("a socket for another process, or two of them, or none, is not taken", () => {
		for (const env of [
			{ LISTEN_FDS: "1", LISTEN_PID: "41" },
			{ LISTEN_FDS: "1" },
			{ LISTEN_FDS: "2", LISTEN_PID: "42" },
			{ LISTEN_FDS: "0", LISTEN_PID: "42" },
		]) {
			expect(() => listenTargetOf(env, 42, PORT)).toThrow(/LISTEN_FDS/);
		}
	});

	test("the systemd socket wins over the test port, and the port alone is the loopback test path", () => {
		expect(
			listenTargetOf(
				{ LISTEN_FDS: "1", LISTEN_PID: "42", NEO_DROP_PUBLIC_PORT: 8460 },
				42,
				PORT,
			).kind,
		).toBe("fd");
		expect(listenTargetOf({ NEO_DROP_PUBLIC_PORT: 8460 }, 42, PORT)).toEqual({
			kind: "tcp",
			port: 8460,
		});
	});

	test("with neither the service does not start", () => {
		expect(() => listenTargetOf({}, 42, PORT)).toThrow(/nothing to listen on/);
		// the name of the test port is the caller's: another service's does not count
		expect(() =>
			listenTargetOf(
				{ NEO_DROP_PUBLIC_PORT: 8460 } as { LISTEN_FDS?: string },
				42,
				"NEO_OTHER_PORT",
			),
		).toThrow(/no NEO_OTHER_PORT/);
	});
});

describe("a real unix socket", () => {
	let dir: string | undefined;
	afterEach(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
		dir = undefined;
	});

	/** Caddy's request: on the socket, with the guest's address in X-Forwarded-For. */
	const get = (socketPath: string, headers: Record<string, string>) =>
		new Promise<number>((resolve, reject) => {
			const req = request(
				{ socketPath, path: "/l/AAAAAAAAAAAAAAAAAAAAAA", headers },
				(res) => {
					res.resume();
					res.on("end", () => resolve(res.statusCode ?? 0));
				},
			);
			req.on("error", reject);
			req.end();
		});

	test("the peer of a connection on it has no IP, and neod is told the guest's address from X-Forwarded-For", async () => {
		dir = mkdtempSync(join(tmpdir(), "drop-listen-"));
		const socket = join(dir, "public.sock");
		// the real peer of a unix connection: the test support's fixed peerOf is replaced by the server's own
		const real = await startPublic({
			trustForwardedFrom: "unix",
			peerOf: (r) => r.socket.remoteAddress,
		});
		try {
			await new Promise<void>((resolve, reject) => {
				real.app.server.once("error", reject);
				real.app.server.listen(socket, resolve);
			});
			await get(socket, {
				host: "drop.example.test",
				"x-forwarded-for": "203.0.113.7",
			});
			const call = real.fake.calls.find((c) => c.url === "/resolve");
			expect(call?.headers["x-drop-client-ip"]).toBe("203.0.113.7");
		} finally {
			await real.close();
		}
	});
});
