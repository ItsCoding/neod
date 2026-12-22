import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createPairClient } from "./pair-client.js";

let dir: string;
let server: Server | undefined;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-pair-"));
});
afterEach(async () => {
	await new Promise((r) => (server ? server.close(r) : r(null)));
	rmSync(dir, { recursive: true, force: true });
});

/** A fake opener: answers every line through `reply`. */
async function opener(
	reply: (req: Record<string, unknown>, sock: Socket) => void,
) {
	const path = join(dir, "s.sock");
	server = createServer((sock) => {
		let buf = "";
		sock.setEncoding("utf8");
		sock.on("data", (d: string) => {
			buf += d;
			for (;;) {
				const nl = buf.indexOf("\n");
				if (nl < 0) break;
				reply(JSON.parse(buf.slice(0, nl)), sock);
				buf = buf.slice(nl + 1);
			}
		});
	});
	await new Promise<void>((r) => server?.listen(path, r));
	return connect(path);
}

describe("createPairClient", () => {
	test("matches answers to requests by id, even when they arrive in the other order", async () => {
		const held: { req: Record<string, unknown>; sock: Socket }[] = [];
		const sock = await opener((req, s) => {
			held.push({ req, sock: s });
			if (held.length === 2) {
				// answer the second request first
				for (const h of [held[1], held[0]])
					h?.sock.write(
						`${JSON.stringify({ result: h.req.secret === "a" ? "wrong" : "opened", id: h.req.id })}\n`,
					);
			}
		});
		const c = createPairClient(sock, 5000);
		const a = c.forward({ op: "open", secret: "a", source: "192.168.1.5" });
		const b = c.forward({ op: "open", secret: "b", source: "192.168.1.6" });
		expect(await a).toEqual({ result: "wrong" });
		expect(await b).toEqual({ result: "opened" });
		c.close();
	});

	test("status", async () => {
		const sock = await opener((req, s) =>
			s.write(`${JSON.stringify({ state: "opening", id: req.id })}\n`),
		);
		const c = createPairClient(sock, 5000);
		expect(await c.status()).toBe("opening");
		c.close();
	});

	test("a closed socket rejects what waits, and a late answer is ignored", async () => {
		const sock = await opener((_req, s) => s.destroy());
		const c = createPairClient(sock, 5000);
		await expect(
			c.forward({ op: "open", secret: "a", source: "x" }),
		).rejects.toThrow();
		await expect(
			c.forward({ op: "open", secret: "a", source: "x" }),
		).rejects.toThrow();
	});

	test("an unanswered request times out without the secret in the error", async () => {
		const sock = await opener(() => {});
		const c = createPairClient(sock, 50);
		const err = await c
			.forward({ op: "open", secret: "top-secret-text", source: "x" })
			.catch((e: Error) => e);
		expect(err).toBeInstanceOf(Error);
		expect((err as Error).message).not.toContain("top-secret-text");
		c.close();
	});

	test("a garbled answer is not an answer", async () => {
		const sock = await opener((_req, s) => s.write("not json\n"));
		const c = createPairClient(sock, 100);
		await expect(c.status()).rejects.toThrow();
		c.close();
	});
});

describe("createPairClient set-password and mode", () => {
	test("setPassword sends op set-password and returns the reason", async () => {
		const seen: Record<string, unknown>[] = [];
		const sock = await opener((req, s) => {
			seen.push(req);
			s.write(
				`${JSON.stringify({ result: "error", reason: "too-short", id: req.id })}\n`,
			);
		});
		const c = createPairClient(sock, 5000);
		expect(await c.setPassword({ secret: "x", source: "192.168.1.5" })).toEqual(
			{
				result: "error",
				reason: "too-short",
			},
		);
		expect(seen[0]).toMatchObject({
			op: "set-password",
			source: "192.168.1.5",
		});
		c.close();
	});

	test("setPassword carries the one-time code to the opener and brings the wait of a rate limit back", async () => {
		const seen: Record<string, unknown>[] = [];
		const sock = await opener((req, s) => {
			seen.push(req);
			s.write(
				`${JSON.stringify({ result: "rate-limited", retryAfterS: 90, id: req.id })}\n`,
			);
		});
		const c = createPairClient(sock, 5000);
		expect(
			await c.setPassword({
				secret: "x",
				source: "192.168.1.5",
				code: "K7QM-2XRD-9HWT-5BCF",
			}),
		).toEqual({ result: "rate-limited", retryAfterS: 90 });
		expect(seen[0]).toMatchObject({
			op: "set-password",
			code: "K7QM-2XRD-9HWT-5BCF",
		});
		c.close();
	});
});
